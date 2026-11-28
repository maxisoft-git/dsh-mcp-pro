/**
 * Minimal MCP client used by dsh-mcp-pro.
 *
 * Why not the SDK client: its response funnel refuses any result whose
 * `resultType` is not `complete` or `input_required` — a `task` result is
 * dropped together with its handle, which makes the Tasks extension impossible
 * to implement through it. The SDK transports still do the hard part (stdio
 * framing, Streamable HTTP, headers, redirects), so this module drives them
 * directly and owns the small amount of protocol logic the plugin needs:
 *
 *   - modern-era connect: `server/discover` + per-request `_meta` envelope;
 *   - legacy fallback: `initialize` + `notifications/initialized`;
 *   - multi-round-trip requests (`input_required` → retry with responses);
 *   - task results returned to the caller instead of rejected;
 *   - the Skills extension methods (`skills/list`, `skills/get`);
 *   - server-initiated elicitation on legacy connections.
 */

import { createHash } from 'node:crypto'
import { currentAgent, runWithAgent } from './agent-context.js'

const MODERN_VERSION = '2026-07-28'
const LEGACY_VERSION = '2025-11-25'
const MAX_MRTR_ROUNDS = 10
const CLIENT_INFO = { name: 'dsh-mcp-pro', version: '0.1.0' }

/** Ambient names that must never reach a spawned server. */
const SECRET_ENV = /KEY|PASSWORD|PASS|SECRET|TOKEN|CRED|AUTH|COOKIE|SESSION|DATABASE_URL|SSH_AUTH_SOCK|NODE_OPTIONS|KUBECONFIG/i

/** A JSON-RPC error returned by the server. */
export class McpError extends Error {
  constructor (method, code, message, data) {
    super(`${method}: ${message} (${code})`)
    this.name = 'McpError'
    this.method = method
    this.code = code
    this.data = data
  }
}

/** The server wanted input we could not collect, or the exchange broke. */
export class McpInputError extends Error {
  constructor (message) {
    super(message)
    this.name = 'McpInputError'
  }
}

/**
 * Drop ambient credentials before spawning a stdio server. Scrubbing is
 * best-effort: the child still runs with the user's filesystem rights and can
 * read anything the user can.
 */
export function scrubEnv (base) {
  const env = {}
  for (const [key, value] of Object.entries(base ?? process.env)) {
    if (value === undefined) continue
    if (SECRET_ENV.test(key)) continue
    if (key.startsWith('DSH_')) continue
    env[key] = value
  }
  return env
}

/** Stable public tool name: `mcp__<server>__<raw>`, hashed when too long. */
export function publicToolName (serverName, rawName) {
  const joined = `mcp__${serverName}__${rawName}`
  if (joined.length <= 64) return joined
  const hash = createHash('sha256').update(`${serverName}\0${rawName}`).digest('hex').slice(0, 12)
  return `${joined.slice(0, 51)}_${hash}`
}

/**
 * One MCP connection: owns the transport, the JSON-RPC pending map and the
 * protocol era. Nothing here knows about DeepSeek Harness.
 */
export class McpConnection {
  /**
   * @param {object} options
   * @param {string} options.serverName - namespace used in diagnostics.
   * @param {import('@modelcontextprotocol/client').Transport} options.transport - started lazily.
   * @param {(request: {message: string, requestedSchema?: object, mode?: string, url?: string}) => Promise<{action: string, content?: object}>} [options.onElicitation]
   * @param {(error: unknown) => void} [options.log]
   * @param {number} [options.requestTimeoutMs]
   */
  constructor (options) {
    this.serverName = options.serverName
    this.transport = options.transport
    this.onElicitation = options.onElicitation
    this.onClosed = options.onClosed
    this.log = options.log ?? (() => {})
    this.requestTimeoutMs = options.requestTimeoutMs ?? 60000
    this.pending = new Map()
    this.sequence = 0
    this.era = 'unknown'
    this.version = undefined
    this.capabilities = {}
    this.instructions = undefined
    this.connected = false
    this.closed = false
    this.connectPromise = undefined
  }

  /** Connect once; later calls share the same promise. */
  async connect () {
    if (this.connected) return this
    if (this.connectPromise === undefined) {
      this.connectPromise = this.#connect().catch(error => {
        this.connectPromise = undefined
        throw error
      })
    }
    return this.connectPromise
  }

  async #connect () {
    const transport = this.transport
    transport.onmessage = message => { void this.#onMessage(message) }
    transport.onerror = error => { this.log(`${this.serverName} transport error: ${error?.message ?? error}`) }
    transport.onclose = () => {
      this.connected = false
      this.closed = true
      try {
        this.onClosed?.()
      } catch (error) {
        this.log(`${this.serverName} onClosed handler failed: ${error?.message ?? error}`)
      }
      for (const [, pending] of this.pending) {
        pending.reject(new McpError('transport', 'CLOSED', `${this.serverName} connection closed`))
      }
      this.pending.clear()
    }
    await transport.start()
    try {
      await this.#negotiateModern()
    } catch (error) {
      if (error instanceof McpError && error.code === 'UNSUPPORTED_VERSION') {
        await this.#negotiateModern(error.data?.supportedVersions)
      } else {
        await this.#negotiateLegacy(error)
      }
    }
    this.connected = true
    return this
  }

  /** Modern era: `server/discover` carries the whole capability negotiation. */
  async #negotiateModern (versions) {
    const candidate = Array.isArray(versions) && versions.includes(MODERN_VERSION)
      ? MODERN_VERSION
      : MODERN_VERSION
    const result = await this.#send('server/discover', {}, { modern: candidate, timeout: Math.min(this.requestTimeoutMs, 15000) })
    const supported = Array.isArray(result?.supportedVersions) ? result.supportedVersions : []
    if (supported.length > 0 && !supported.includes(candidate)) {
      const unsupported = new McpError('server/discover', 'UNSUPPORTED_VERSION', 'unsupported protocol version', { supportedVersions: supported })
      throw unsupported
    }
    this.era = 'modern'
    this.version = candidate
    this.capabilities = result?.capabilities ?? {}
    this.instructions = typeof result?.instructions === 'string' ? result.instructions : undefined
    this.serverInfo = result?._meta?.['io.modelcontextprotocol/serverInfo']
  }

  /** Legacy era: the 2025 initialize handshake, used by most servers today. */
  async #negotiateLegacy (cause) {
    let result
    try {
      result = await this.#send('initialize', {
        protocolVersion: LEGACY_VERSION,
        capabilities: this.#clientCapabilities(),
        clientInfo: CLIENT_INFO,
      }, { modern: undefined, timeout: Math.min(this.requestTimeoutMs, 15000) })
    } catch (error) {
      const suffix = cause instanceof McpError ? ` (discover: ${cause.message})` : ''
      throw new Error(`${this.serverName}: connect failed${suffix}: ${error?.message ?? error}`, { cause: error })
    }
    this.era = 'legacy'
    this.version = result?.protocolVersion ?? LEGACY_VERSION
    this.capabilities = result?.capabilities ?? {}
    this.instructions = typeof result?.instructions === 'string' ? result.instructions : undefined
    this.serverInfo = result?.serverInfo
    await this.#send('notifications/initialized', undefined, { notification: true })
  }

  #clientCapabilities () {
    return {
      elicitation: { form: {}, url: {} },
      resources: {},
      extensions: {
        'io.modelcontextprotocol/tasks': {},
        'io.modelcontextprotocol/skills': {},
      },
    }
  }

  /** Advertised extension names, from either era's capability shape. */
  extension (name) {
    const extensions = this.capabilities?.extensions
    return extensions?.[name]
  }

  async #onMessage (message) {
    if (message === null || typeof message !== 'object') return
    if (message.id !== undefined && (message.result !== undefined || message.error !== undefined) && message.method === undefined) {
      const pending = this.pending.get(message.id)
      if (pending === undefined) return
      this.pending.delete(message.id)
      pending.clear?.()
      if (message.error !== undefined) {
        pending.reject(new McpError(pending.method, message.error.code, message.error.message, message.error.data))
        return
      }
      void this.#settle(pending, message.result)
      return
    }
    if (message.method !== undefined && message.id !== undefined) {
      await this.#onServerRequest(message)
      return
    }
    if (message.method !== undefined) {
      await this.#onNotification(message)
    }
  }

  /** Complete a pending request, running the multi-round-trip loop when asked. */
  async #settle (pending, result) {
    const resultType = result?.resultType ?? 'complete'
    if (resultType === 'complete' || resultType === 'task') {
      pending.resolve(result)
      return
    }
    if (resultType === 'input_required') {
      try {
        pending.resolve(await this.#fulfil(pending, result, 0))
      } catch (error) {
        pending.reject(error)
      }
      return
    }
    pending.reject(new McpError(pending.method, 'UNSUPPORTED_RESULT_TYPE', `unsupported result type ${String(resultType)}`, { resultType }))
  }

  async #fulfil (pending, result, round) {
    if (round >= MAX_MRTR_ROUNDS) throw new McpInputError('multi-round-trip limit reached')
    const inputResponses = {}
    const requests = result?.inputRequests ?? {}
    for (const [key, request] of Object.entries(requests)) {
      inputResponses[key] = await runWithAgent(pending.agent, () => this.#answerInputRequest(request))
    }
    const retried = await this.#send(pending.method, {
      ...pending.params,
      inputResponses,
      ...result.requestState === undefined ? {} : { requestState: result.requestState },
    }, { modern: pending.modern, timeout: pending.timeout })
    return retried
  }

  /** One embedded request from an `input_required` result. */
  async #answerInputRequest (request) {
    const method = request?.method
    if (method === 'elicitation/create') {
      if (this.onElicitation === undefined) return { action: 'decline' }
      return this.onElicitation(request.params ?? {})
    }
    if (method === 'roots/list') return { roots: [] }
    return { action: 'decline' }
  }

  /** Legacy servers may still send a request frame; answer what we support. */
  async #onServerRequest (message) {
    const { id, method, params } = message
    const reply = result => { void this.transport.send({ jsonrpc: '2.0', id, result }) }
    const fail = (code, text) => { void this.transport.send({ jsonrpc: '2.0', id, error: { code, message: text } }) }
    switch (method) {
      case 'elicitation/create': {
        if (this.onElicitation === undefined) {
          reply({ action: 'decline' })
          return
        }
        try {
          reply(await runWithAgent(this.lastAgent, () => this.onElicitation(params ?? {})))
        } catch (error) {
          fail(-32603, String(error?.message ?? error))
        }
        return
      }
      case 'roots/list':
        reply({ roots: [] })
        return
      case 'ping':
        reply({})
        return
      default:
        fail(-32601, `method not supported: ${method}`)
    }
  }

  async #onNotification (message) {
    if (message.method === 'notifications/tools/list_changed') {
      this.toolsChanged = true
    }
  }

  /** Send one request and resolve with its result. */
  async #send (method, params, options = {}) {
    if (options.notification === true) {
      await this.transport.send({ jsonrpc: '2.0', method, ...params === undefined ? {} : { params } })
      return undefined
    }
    const id = ++this.sequence
    const modern = options.modern
    const envelope = modern === undefined ? params : {
      ...params,
      _meta: {
        'io.modelcontextprotocol/protocolVersion': modern,
        'io.modelcontextprotocol/clientInfo': CLIENT_INFO,
        'io.modelcontextprotocol/clientCapabilities': this.#clientCapabilities(),
        ...params?._meta,
      },
    }
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id)
        reject(new McpError(method, 'TIMEOUT', `request timed out after ${this.requestTimeoutMs} ms`))
      }, options.timeout ?? this.requestTimeoutMs)
      timer.unref?.()
      const agent = currentAgent()
      if (agent !== undefined) this.lastAgent = agent
      this.pending.set(id, { resolve, reject, timer, method, params, modern, agent, timeout: options.timeout ?? this.requestTimeoutMs, clear: () => clearTimeout(timer) })
      this.transport.send({ jsonrpc: '2.0', id, method, ...envelope === undefined ? {} : { params: envelope } }).catch(error => {
        const pending = this.pending.get(id)
        if (pending === undefined) return
        this.pending.delete(id)
        clearTimeout(timer)
        reject(error)
      })
    })
  }

  /** Public request helper: modern envelope once connected, legacy before. */
  async request (method, params, options = {}) {
    await this.connect()
    try {
      return await this.#send(method, params, {
        modern: this.era === 'modern' ? this.version : undefined,
        timeout: options.timeout ?? this.requestTimeoutMs,
      })
    } catch (error) {
      // A dead transport surfaces as a closed connection; let the caller retry.
      throw error
    }
  }

  /** Tools the server advertises. */
  async listTools () {
    const tools = []
    let cursor
    for (let page = 0; page < 64; page += 1) {
      const result = await this.request('tools/list', cursor === undefined ? {} : { cursor })
      for (const tool of result?.tools ?? []) tools.push(tool)
      if (typeof result?.nextCursor !== 'string') break
      cursor = result.nextCursor
    }
    return tools
  }

  /** Resources the server advertises. */
  async listResources () {
    const resources = []
    let cursor
    for (let page = 0; page < 64; page += 1) {
      const result = await this.request('resources/list', cursor === undefined ? {} : { cursor })
      for (const resource of result?.resources ?? []) resources.push(resource)
      if (typeof result?.nextCursor !== 'string') break
      cursor = result.nextCursor
    }
    return resources
  }

  /** Resource templates the server advertises; `uriTemplate` is an RFC 6570 pattern. */
  async listResourceTemplates () {
    const templates = []
    let cursor
    for (let page = 0; page < 64; page += 1) {
      const result = await this.request('resources/templates/list', cursor === undefined ? {} : { cursor })
      for (const template of result?.resourceTemplates ?? []) templates.push(template)
      if (typeof result?.nextCursor !== 'string') break
      cursor = result.nextCursor
    }
    return templates
  }

  /**
   * Call a tool. Task and input-required results are honoured rather than
   * rejected: `{ kind: 'task' }` comes back for the job bridge.
   */
  async callTool (name, args, options = {}) {
    const result = await this.request('tools/call', {
      name,
      ...args === undefined ? {} : { arguments: args },
    }, { timeout: options.timeout ?? this.requestTimeoutMs })
    if (result?.resultType === 'task' || (typeof result?.taskId === 'string' && result?.content === undefined)) {
      return { kind: 'task', task: result }
    }
    return { kind: 'complete', result }
  }

  /** Read one resource. */
  async readResource (uri) {
    return this.request('resources/read', { uri })
  }

  /** Skills extension: discover and fetch one skill entry. */
  async listSkills () {
    const skills = []
    let cursor
    for (let page = 0; page < 64; page += 1) {
      const result = await this.request('skills/list', cursor === undefined ? {} : { cursor })
      for (const skill of result?.skills ?? []) skills.push(skill)
      if (typeof result?.nextCursor !== 'string') break
      cursor = result.nextCursor
    }
    return skills
  }

  async getSkill (uri) {
    const result = await this.request('skills/get', { uri })
    return result?.skill
  }

  /** Task extension operations. */
  async getTask (taskId) {
    return this.request('tasks/get', { taskId })
  }

  async updateTask (taskId, inputResponses) {
    return this.request('tasks/update', { taskId, inputResponses })
  }

  async cancelTask (taskId) {
    return this.request('tasks/cancel', { taskId })
  }

  async close () {
    if (this.closed) return
    this.closed = true
    for (const [, pending] of this.pending) pending.reject(new McpError('close', 'CLOSED', 'connection closed'))
    this.pending.clear()
    try {
      await this.transport.close()
    } catch (error) {
      this.log(`${this.serverName} close failed: ${error?.message ?? error}`)
    }
  }
}
