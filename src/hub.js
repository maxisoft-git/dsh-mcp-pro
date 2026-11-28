/**
 * Connection and catalog hub.
 *
 * One hub owns every configured server: it connects them, keeps their tool
 * catalog in memory, registers a tool schema only after the model searched for
 * it, bridges task handles into harness background jobs, and answers
 * elicitations through the user-question seam.
 */
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio'
import { StreamableHTTPClientTransport, UriTemplate } from '@modelcontextprotocol/client'
import { McpConnection, publicToolName, scrubEnv } from './mcp-connection.js'
import { rankTools, tokenize } from './search.js'
import { renderCallResult, renderTask } from './render.js'
import { handleElicitation } from './elicitation.js'
import { runWithAgent } from './agent-context.js'

const TOOL_PREFIX = 'mcp__'
const MIN_POLL_MS = 250
const MAX_POLL_MS = 5000
const MAX_POLLS = 2000
/** Bytes of an HTTP response body accepted before the stream is aborted. */
const MAX_HTTP_BODY_BYTES = 16 * 1024 * 1024
/** Bytes of child stderr forwarded to the debug log, then dropped. */
const MAX_STDERR_BYTES = 2048
/** How long one server's advertised resource list is trusted, in milliseconds. */
const RESOURCE_CACHE_MS = 30000

/** A model-facing tool definition for one MCP tool. */
function toolDefinition (entry) {
  const { server, tool } = entry
  const description = String(tool.description ?? '').trim()
  return {
    name: entry.publicName,
    description: description === ''
      ? `MCP tool "${tool.name}" from server "${server.serverName}".`
      : `${description}\n\n[MCP server: ${server.serverName}]`,
    parameters: tool.inputSchema ?? { type: 'object', properties: {} },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: { text: { type: 'string' } },
        required: ['text'],
      },
      render: (_args, value) => [{ type: 'text', text: String(value?.text ?? '') }],
    },
    execute: async (args, exec) => entry.hub.executeTool(entry, args ?? {}, exec),
  }
}

/** One configured server plus everything learned about it. */
class ServerRuntime {
  constructor (hub, config) {
    this.hub = hub
    this.config = config
    this.connection = undefined
    this.connectPromise = undefined
    this.status = 'idle'
    this.error = undefined
    this.tools = []
    this.loaded = new Map()
    this.external = new Set()
    this.skillsProviderRegistered = false
    this.resourceCache = undefined
    this.resourcePromise = undefined
  }

  get serverName () {
    return this.config.serverName
  }
}

/** Read the URL a `fetch` implementation was called with. */
function fetchUrl (input) {
  return input instanceof URL ? new URL(input.href) : new URL(String(input))
}

/**
 * Copy a response whose body is counted while it streams. A server that keeps
 * writing past `MAX_HTTP_BODY_BYTES` aborts the read instead of filling the
 * request; a `text/event-stream` body is that same stream, so it is bounded
 * too. A response without a body is returned untouched.
 */
function capResponseBody (serverName, response) {
  if (response.body === null || response.status === 204 || response.status === 205 || response.status === 304) return response
  let seen = 0
  const counter = new TransformStream({
    transform (chunk, controller) {
      seen += chunk?.byteLength ?? 0
      if (seen > MAX_HTTP_BODY_BYTES) {
        controller.error(new Error(`mcp-pro(${serverName}): response exceeded the ${MAX_HTTP_BODY_BYTES} byte limit`))
        return
      }
      controller.enqueue(chunk)
    },
  })
  return new Response(response.body.pipeThrough(counter), {
    status: response.status,
    statusText: response.statusText,
    headers: response.headers,
  })
}

/**
 * The `fetch` used for one HTTP server: redirects are refused rather than
 * followed (a followed redirect replays the configured headers, `Authorization`
 * included, to whatever host the response names), a cleartext URL is refused
 * unless the row sets `allowInsecure`, credentials in the URL are dropped, and
 * the response body is capped.
 */
function guardedFetch (serverName, allowInsecure) {
  return async function fetchFor (input, init = {}) {
    const target = fetchUrl(input)
    if (target.protocol !== 'https:' && target.protocol !== 'http:') {
      throw new Error(`mcp-pro(${serverName}): refusing URL scheme "${target.protocol}"`)
    }
    if (target.protocol !== 'https:' && allowInsecure !== true) {
      throw new Error(`mcp-pro(${serverName}): refusing cleartext ${target.protocol} URL; set allowInsecure: true on this server to allow it`)
    }
    target.username = ''
    target.password = ''
    let response
    try {
      response = await fetch(target, { ...init, redirect: 'error' })
    } catch (error) {
      // `redirect: 'error'` and the network layer both reject here; surface the
      // reason rather than a bare "fetch failed", and never echo the URL (it may
      // carry a query-string token).
      const cause = error?.cause?.message ?? error?.message ?? String(error)
      throw new Error(`mcp-pro(${serverName}): request failed: ${cause}`, { cause: error })
    }
    return capResponseBody(serverName, response)
  }
}

export class McpHub {
  constructor (ctx, config) {
    this.ctx = ctx
    this.config = config
    this.servers = new Map(config.servers.map(server => [server.serverName, new ServerRuntime(this, server)]))
    this.loadedTotal = new Map()
    this.readyListeners = new Set()
    this.tools = undefined
    this.disposed = false
  }

  /** Connect every server in the background; failures stay visible in `mcp_tools`. */
  async start () {
    await Promise.allSettled([...this.servers.values()].map(server => this.ensure(server)))
    for (const runtime of this.servers.values()) {
      if (runtime.status === 'error') {
        this.ctx.logger?.warn?.(`mcp-pro(${runtime.serverName}): ${runtime.error ?? 'connection failed'}`)
      }
    }
  }

  /** Resolve a ready server runtime, connecting or reconnecting when needed. */
  async ensure (runtime) {
    if (this.disposed) throw new Error('mcp-pro: hub disposed')
    if (runtime.status === 'ready' && runtime.connection?.connected === true) return runtime
    if (runtime.connectPromise !== undefined) return runtime.connectPromise
    runtime.status = 'connecting'
    runtime.error = undefined
    runtime.connectPromise = (async () => {
      try {
        if (runtime.connection !== undefined) {
          await runtime.connection.close().catch(() => {})
          runtime.connection = undefined
        }
        const transport = this.#createTransport(runtime.config)
        const connection = new McpConnection({
          serverName: runtime.serverName,
          transport,
          requestTimeoutMs: runtime.config.toolCallTimeoutMs ?? this.config.requestTimeoutMs,
          onElicitation: params => {
            if (runtime.config.elicitation === false) return Promise.resolve({ action: 'decline' })
            return handleElicitation(this.ctx, runtime.serverName, params)
          },
          log: message => this.ctx.logger?.warn?.(`mcp-pro: ${message}`),
          onClosed: () => {
            runtime.status = 'idle'
            for (const publicName of [...runtime.loaded.keys()]) this.unloadTool(runtime, publicName)
          },
        })
        await connection.connect()
        const tools = await connection.listTools()
        for (const tool of tools) {
          tool.publicName = publicToolName(runtime.serverName, tool.name)
        }
        runtime.connection = connection
        runtime.tools = tools
        runtime.status = 'ready'
        for (const listener of this.readyListeners) {
          try {
            listener(runtime)
          } catch (error) {
            this.ctx.logger?.warn?.(`mcp-pro: ready listener failed: ${String(error?.message ?? error)}`)
          }
        }
        this.#registerAlwaysTools(runtime)
        if (runtime.connection.instructions !== undefined && runtime.config.mode === 'always') {
          this.#appendInstructions(runtime)
        }
        return runtime
      } catch (error) {
        runtime.status = 'error'
        runtime.error = String(error?.message ?? error)
        throw error
      } finally {
        runtime.connectPromise = undefined
      }
    })()
    return runtime.connectPromise
  }

  /** Observe servers reaching the ready state (used to refresh the skill catalog). */
  onReady (listener) {
    this.readyListeners.add(listener)
    return () => { this.readyListeners.delete(listener) }
  }

  /** Instructions are surfaced through the search results, not the prompt, unless always-on. */
  #appendInstructions (runtime) {
    // Reserved for a future system-prompt section; the text is available to tools.
    runtime.instructions = runtime.connection?.instructions
  }

  #createTransport (config) {
    if (config.transport === 'stdio') {
      const transport = new StdioClientTransport({
        command: config.command,
        args: config.args,
        cwd: config.cwd,
        env: { ...scrubEnv(process.env), ...config.env },
        stderr: 'pipe',
      })
      this.#drainStderr(config.serverName, transport)
      return transport
    }
    const url = new URL(config.url)
    // Credentials in the address would be replayed on every request; they
    // belong in the configured headers.
    url.username = ''
    url.password = ''
    return new StreamableHTTPClientTransport(url, {
      requestInit: { headers: config.headers },
      fetch: guardedFetch(config.serverName, config.allowInsecure),
    })
  }

  /**
   * Read a spawned server's stderr. Nobody else drains the pipe, so a server
   * writing more than a pipe buffer would block forever; only the first bytes
   * are forwarded, and a failing logger never breaks the connection.
   */
  #drainStderr (serverName, transport) {
    const stream = transport.stderr
    if (stream === null || stream === undefined || typeof stream.on !== 'function') return
    let forwarded = 0
    stream.on('error', () => {})
    stream.on('data', chunk => {
      if (forwarded >= MAX_STDERR_BYTES) return
      const text = typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8')
      const part = text.slice(0, MAX_STDERR_BYTES - forwarded)
      forwarded += part.length
      try {
        this.ctx.logger?.debug?.('mcp-stderr', `${serverName}: ${part.trimEnd()}`)
      } catch {
        // Diagnostics must never take the connection down.
      }
    })
  }

  /** Load the tools a server should always publish (small, hot tools). */
  #registerAlwaysTools (runtime) {
    if (runtime.config.mode !== 'always' || runtime.config.alwaysTools.length === 0) return
    const wanted = new Set(runtime.config.alwaysTools)
    for (const tool of runtime.tools) {
      if (!wanted.has(tool.name) && !wanted.has(tool.publicName)) continue
      try {
        this.loadTool(runtime, tool)
      } catch (error) {
        this.ctx.logger?.warn?.(`mcp-pro(${runtime.serverName}): cannot load ${tool.name}: ${String(error?.message ?? error)}`)
      }
    }
  }

  /**
   * Register one tool's schema and account it against the caps. A name already
   * registered by another client (for example the shipped MCP client mounted on
   * the same server) is reported as available instead of failing the search.
   */
  loadTool (runtime, tool) {
    const existing = runtime.loaded.get(tool.publicName)
    if (existing !== undefined) {
      existing.lastUsed = Date.now()
      return existing
    }
    if (runtime.external.has(tool.publicName)) {
      return { publicName: tool.publicName, external: true }
    }
    const entry = {
      hub: this,
      server: runtime,
      tool,
      publicName: tool.publicName,
      lastUsed: Date.now(),
      active: 0,
      disposer: undefined,
    }
    if (this.tools === undefined) throw new Error('mcp-pro: tool registry is not available yet')
    let dispose
    try {
      dispose = this.tools.register(toolDefinition(entry))
    } catch (error) {
      const text = String(error?.message ?? error)
      if (/already|duplicate|exists|conflict/i.test(text)) {
        runtime.external.add(tool.publicName)
        this.ctx.logger?.info?.(`mcp-pro(${runtime.serverName}): ${tool.publicName} is already registered by another client`)
        return { publicName: tool.publicName, external: true }
      }
      throw error
    }
    entry.disposer = dispose
    runtime.loaded.set(tool.publicName, entry)
    this.loadedTotal.set(tool.publicName, entry)
    this.#evict(runtime)
    return entry
  }

  /** Drop the least recently used tools above the configured caps. */
  #evict (runtime) {
    const perServer = runtime.config.maxLoaded ?? Number.POSITIVE_INFINITY
    const evictFrom = entries => {
      const victims = entries
        .filter(entry => entry.active === 0)
        .sort((left, right) => left.lastUsed - right.lastUsed)
      return victims
    }
    while (runtime.loaded.size > perServer) {
      const [victim] = evictFrom([...runtime.loaded.values()])
      if (victim === undefined) break
      this.unloadTool(runtime, victim.publicName)
    }
    while (this.loadedTotal.size > this.config.maxLoadedTotal) {
      const [victim] = evictFrom([...this.loadedTotal.values()])
      if (victim === undefined) break
      this.unloadTool(victim.server, victim.publicName)
    }
  }

  /** Remove one registered tool schema. */
  unloadTool (runtime, publicName) {
    const entry = runtime.loaded.get(publicName)
    if (entry === undefined) return
    try {
      entry.disposer?.()
    } catch (error) {
      this.ctx.logger?.warn?.(`mcp-pro: unload ${publicName} failed: ${String(error?.message ?? error)}`)
    }
    runtime.loaded.delete(publicName)
    this.loadedTotal.delete(publicName)
  }

  /** Resolve a public name (`mcp__server__tool`) to its runtime entry. */
  resolvePublicName (publicName) {
    for (const runtime of this.servers.values()) {
      const entry = runtime.loaded.get(publicName)
      if (entry !== undefined) return entry
      const prefix = `${TOOL_PREFIX}${runtime.serverName}__`
      if (publicName.startsWith(prefix)) {
        const rawName = publicName.slice(prefix.length)
        const tool = runtime.tools.find(candidate => candidate.name === rawName || candidate.publicName === publicName)
        if (tool !== undefined) return { runtime, tool }
      }
    }
    return undefined
  }

  /** Load a tool by `server/tool` or by public name; returns the public name. */
  async loadToolByName (name) {
    const trimmed = String(name ?? '').trim()
    if (trimmed === '') throw new Error('mcp-pro: empty tool name')
    const slash = trimmed.indexOf('/')
    if (slash > 0) {
      const serverName = trimmed.slice(0, slash)
      const rawName = trimmed.slice(slash + 1)
      const runtime = this.servers.get(serverName)
      if (runtime === undefined) throw new Error(`mcp-pro: unknown server "${serverName}"`)
      await this.ensure(runtime)
      const tool = runtime.tools.find(candidate => candidate.name === rawName || candidate.publicName === trimmed)
      if (tool === undefined) throw new Error(`mcp-pro: server "${serverName}" has no tool "${rawName}"`)
      return this.loadTool(runtime, tool).publicName
    }
    const resolved = this.resolvePublicName(trimmed)
    if (resolved !== undefined) {
      await this.ensure(resolved.runtime)
      return this.loadTool(resolved.runtime, resolved.tool)
    }
    // A bare raw name is accepted when exactly one server publishes it.
    const matches = []
    for (const runtime of this.servers.values()) {
      await this.ensure(runtime).catch(() => {})
      for (const tool of runtime.tools) {
        if (tool.name === trimmed) matches.push({ runtime, tool })
      }
    }
    if (matches.length === 1) return this.loadTool(matches[0].runtime, matches[0].tool).publicName
    if (matches.length > 1) throw new Error(`mcp-pro: "${trimmed}" exists on several servers; use server/tool`)
    throw new Error(`mcp-pro: no tool "${trimmed}"`)
  }

  /** Search every connected catalog and load the best matches. */
  async search (query, options = {}) {
    const limit = options.limit ?? this.config.maxResults
    const only = options.server
    const loaded = []
    const skipped = []
    for (const runtime of this.servers.values()) {
      if (only !== undefined && runtime.serverName !== only) continue
      try {
        await this.ensure(runtime)
      } catch (error) {
        skipped.push(`${runtime.serverName}: ${String(error?.message ?? error)}`)
        continue
      }
      const ranked = rankTools(runtime.tools, query, limit)
      for (const { tool } of ranked) {
        if (loaded.length >= limit) break
        try {
          const entry = this.loadTool(runtime, tool)
          loaded.push({ runtime, tool, external: entry.external === true })
        } catch (error) {
          skipped.push(`${runtime.serverName}/${tool.name}: ${String(error?.message ?? error)}`)
        }
      }
      if (loaded.length >= limit) break
    }
    return { loaded, skipped }
  }

  /** Execute one registered tool for the model. */
  async executeTool (entry, args, exec) {
    entry.active += 1
    entry.lastUsed = Date.now()
    const runtime = entry.server
    try {
      const connection = await this.ensure(runtime).then(rt => rt.connection)
      const outcome = await runWithAgent(exec?.agent, () => connection.callTool(entry.tool.name, args, {
        timeout: runtime.config.toolCallTimeoutMs ?? this.config.requestTimeoutMs,
      }))
      if (outcome.kind === 'task') {
        return this.#handleTask(runtime, entry.tool.name, outcome.task, exec)
      }
      const rendered = renderCallResult(outcome.result)
      if (rendered.isError) throw new Error(rendered.text)
      return { text: rendered.text }
    } finally {
      entry.active -= 1
      entry.lastUsed = Date.now()
    }
  }

  /** Bridge a task handle into a background job, or explain the fallback. */
  #handleTask (runtime, toolName, task, exec) {
    if (runtime.config.tasks !== false && typeof this.ctx.get === 'function') {
      const jobs = this.ctx.get('jobs')
      if (jobs !== undefined && typeof jobs.start === 'function') {
        try {
          const jobId = jobs.start({
            kind: 'mcp',
            label: `${runtime.serverName}: ${toolName}`,
            ...exec?.agent?.id === undefined ? {} : { owner: exec.agent.id },
            ...exec?.callId === undefined ? {} : { toolCall: { callId: exec.callId, rootCallId: exec.rootCallId ?? exec.callId } },
            outputLimitBytes: 20000,
            run: job => this.#pollTaskJob(job, runtime, task, exec?.agent),
          })
          return {
            text: [
              `Task accepted by ${runtime.serverName}: ${task.taskId} (${task.status}).`,
              `It runs as background job ${jobId}; use job_output to read progress or job_kill to cancel.`,
            ].join('\n'),
          }
        } catch (error) {
          this.ctx.logger?.warn?.(`mcp-pro(${runtime.serverName}): job bridge failed: ${String(error?.message ?? error)}`)
        }
      }
    }
    return {
      text: [
        `Task accepted by ${runtime.serverName}: ${task.taskId} (${task.status}).`,
        `Background jobs are unavailable in this composition; call ${this.config.taskToolName} with server="${runtime.serverName}" and taskId="${task.taskId}" to poll it.`,
      ].join('\n'),
    }
  }

  /** Poll one MCP task and mirror it into the job's output ring. */
  #pollTaskJob (job, runtime, initialTask, agent) {
    let task = initialTask
    let cancelled = false
    let timer
    let polls = 0
    const done = new Promise(resolve => {
      const finish = outcome => {
        clearTimeout(timer)
        resolve(outcome)
      }
      const tick = async () => {
        if (cancelled) {
          finish({ status: 'killed', detail: 'cancelled' })
          return
        }
        polls += 1
        if (polls > MAX_POLLS) {
          finish({ status: 'failed', detail: 'poll limit reached' })
          return
        }
        try {
          const connection = await this.ensure(runtime).then(rt => rt.connection)
          if (task.status !== 'completed' && task.status !== 'failed' && task.status !== 'cancelled') {
            task = await connection.getTask(task.taskId)
          }
          const state = `${task.status}${task.statusMessage === undefined ? '' : `: ${task.statusMessage}`}`
          job.updateProgress(state)
          if (task.status === 'completed') {
            const text = renderCallResult(task.result).text
            job.append(`${text}\n`)
            finish({ status: 'completed', result: text })
            return
          }
          if (task.status === 'failed') {
            const detail = task.error?.message ?? 'task failed'
            job.append(`task failed: ${detail}\n`, { channel: 'stderr' })
            finish({ status: 'failed', detail })
            return
          }
          if (task.status === 'cancelled') {
            finish({ status: 'killed', detail: 'cancelled by server' })
            return
          }
          if (task.status === 'input_required') {
            const responses = await this.collectTaskInput(runtime, task, agent)
            task = await connection.updateTask(task.taskId, responses)
          }
          const delay = Math.min(Math.max(task.pollIntervalMs ?? 1000, MIN_POLL_MS), MAX_POLL_MS)
          timer = setTimeout(() => { void tick() }, delay)
        } catch (error) {
          finish({ status: 'failed', detail: String(error?.message ?? error) })
        }
      }
      void tick()
    })
    return {
      cancel: () => {
        cancelled = true
        clearTimeout(timer)
        void this.ensure(runtime).then(rt => rt.connection.cancelTask(task.taskId)).catch(() => {})
      },
      done,
    }
  }

  /** Collect `input_required` answers for a running task. */
  async collectTaskInput (runtime, task, agent) {
    const responses = {}
    for (const [key, request] of Object.entries(task.inputRequests ?? {})) {
      const answer = await runWithAgent(agent, () => handleElicitation(this.ctx, runtime.serverName, request?.params ?? {}))
      responses[key] = answer
    }
    return responses
  }

  /** Inspect or wait for one task outside the job bridge. */
  async waitTask (runtime, taskId, options = {}) {
    const deadline = Date.now() + (options.waitMs ?? 0)
    for (let attempt = 0; attempt < 1000; attempt += 1) {
      const connection = await this.ensure(runtime).then(rt => rt.connection)
      let task = await connection.getTask(taskId)
      if (task.status === 'input_required') {
        const responses = await runWithAgent(options.agent, () => this.collectTaskInput(runtime, task, options.agent))
        task = await connection.updateTask(taskId, responses)
      }
      if (task.status !== 'working' && task.status !== 'input_required') return task
      if (Date.now() >= deadline) return task
      const delay = Math.min(Math.max(task.pollIntervalMs ?? 1000, MIN_POLL_MS), MAX_POLL_MS)
      await new Promise(resolve => setTimeout(resolve, Math.min(delay, Math.max(deadline - Date.now(), 0))))
    }
    throw new Error('mcp-pro: task wait limit reached')
  }

  /**
   * Resources and resource templates one server advertises, cached briefly.
   * A miss refetches (see `readResource`); concurrent callers share one
   * listing, so a burst of reads cannot become a burst of requests.
   */
  async #advertisedResources (runtime, refresh = false) {
    const cached = runtime.resourceCache
    if (refresh !== true && cached !== undefined && Date.now() - cached.at < RESOURCE_CACHE_MS) return cached
    if (runtime.resourcePromise !== undefined) return runtime.resourcePromise
    runtime.resourcePromise = (async () => {
      const uris = new Set()
      const templates = []
      const failures = []
      try {
        const connection = await this.ensure(runtime).then(ready => ready.connection)
        const [resources, listTemplates] = await Promise.allSettled([
          connection.listResources(),
          connection.listResourceTemplates(),
        ])
        if (resources.status === 'fulfilled') {
          for (const resource of resources.value) {
            if (typeof resource?.uri === 'string') uris.add(resource.uri)
          }
        } else {
          failures.push(`resources/list: ${String(resources.reason?.message ?? resources.reason)}`)
        }
        if (listTemplates.status === 'fulfilled') {
          for (const template of listTemplates.value) {
            if (typeof template?.uriTemplate === 'string') templates.push(template.uriTemplate)
          }
        } else {
          failures.push(`resources/templates/list: ${String(listTemplates.reason?.message ?? listTemplates.reason)}`)
        }
      } catch (error) {
        failures.push(String(error?.message ?? error))
      }
      runtime.resourceCache = {
        at: Date.now(),
        uris,
        templates,
        error: failures.length === 0 ? undefined : failures.join('; '),
      }
      runtime.resourcePromise = undefined
      return runtime.resourceCache
    })()
    return runtime.resourcePromise
  }

  /** True when the server advertised this URI exactly or through a template. */
  #advertises (catalog, uri) {
    if (catalog.uris.has(uri)) return true
    for (const template of catalog.templates) {
      try {
        if (new UriTemplate(template).match(uri) !== null) return true
      } catch {
        // A malformed template advertises nothing.
      }
    }
    return false
  }

  /**
   * Read a resource the server advertises. `resources/read` itself is not
   * limited to advertised URIs, and a server may well serve its own filesystem,
   * so an unadvertised URI is refused instead of forwarded: the model must not
   * be able to turn a server's read handler into an arbitrary one.
   */
  async readResource (runtime, uri) {
    let catalog = await this.#advertisedResources(runtime)
    if (!this.#advertises(catalog, uri)) {
      catalog = await this.#advertisedResources(runtime, true)
      if (!this.#advertises(catalog, uri)) {
        const reason = catalog.error === undefined ? '' : ` (${catalog.error})`
        throw new Error(`mcp-pro(${runtime.serverName}): the server did not advertise resource "${uri}"${reason}; read only a URI from its resource list or resource templates`)
      }
    }
    const connection = await this.ensure(runtime).then(rt => rt.connection)
    return connection.readResource(uri)
  }

  /** Close connections and unregister every tool this hub published. */
  async dispose () {
    if (this.disposed) return
    this.disposed = true
    for (const runtime of this.servers.values()) {
      for (const publicName of [...runtime.loaded.keys()]) this.unloadTool(runtime, publicName)
      await runtime.connection?.close().catch(() => {})
    }
  }
}
