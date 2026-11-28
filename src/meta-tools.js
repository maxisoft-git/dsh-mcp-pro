/**
 * The five small model-facing tools that stand in for every MCP schema.
 *
 * They are the only MCP-related definitions present in a request until the
 * model searches, which is what keeps a 100-tool server from costing its whole
 * catalog on every step.
 */
import { describeTool } from './search.js'
import { renderTask } from './render.js'

/**
 * Every registered tool must declare its canonical output; the meta tools all
 * return one rendered text block.
 */
const TEXT_OUTPUT = {
  schema: {
    type: 'object',
    additionalProperties: false,
    properties: { text: { type: 'string' } },
    required: ['text'],
  },
  render: (_args, value) => [{ type: 'text', text: String(value?.text ?? '') }],
}

/** Normalise an optional string argument. */
function optionalString (value) {
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : undefined
}

/** Read `names` as an array or a comma/space separated string. */
function namesOf (value) {
  if (Array.isArray(value)) return value.map(String).map(name => name.trim()).filter(Boolean)
  if (typeof value === 'string') return value.split(/[,\s]+/).map(name => name.trim()).filter(Boolean)
  return []
}

/** One server line for the status tool. */
function serverLine (runtime, config) {
  const loaded = [...runtime.loaded.keys()]
  const pieces = [`${runtime.serverName} — ${runtime.status}`]
  if (runtime.error !== undefined) pieces.push(`error: ${runtime.error}`)
  pieces.push(`${runtime.tools.length} tools, ${loaded.length} loaded`)
  if (loaded.length > 0) pieces.push(loaded.join(', '))
  const instructions = runtime.connection?.instructions
  let line = pieces.join('; ')
  if (instructions !== undefined && runtime.config.mode !== 'always') {
    const text = String(instructions).replace(/\s+/g, ' ').trim()
    line += `\n  instructions: ${text.length > 240 ? `${text.slice(0, 239)}…` : text}`
  }
  if (runtime.tools.length > 0 && loaded.length < runtime.tools.length) {
    const names = runtime.tools.slice(0, 10).map(tool => tool.name)
    const more = runtime.tools.length > names.length ? `, +${runtime.tools.length - names.length} more` : ''
    line += `\n  catalog: ${names.join(', ')}${more}`
  }
  return line
}

/** Register the meta tools on one tools service. */
export function registerMetaTools (ctx, hub, config) {
  // The hub registers searched schemas later; give it the same service the
  // meta tools use so it never reaches for `ctx.tools` through an uninjected
  // context proxy.
  if (hub.tools === undefined) hub.tools = ctx.tools
  const definitions = [
    {
      name: config.searchToolName,
      description:
        'Find MCP tools by describing the task in a few words. Matching tool schemas become callable ' +
        'in your next step; this deployment does not list every MCP tool up front. ' +
        'Search once, then call the returned tools directly instead of searching again.',
      parameters: {
        type: 'object',
        additionalProperties: false,
        properties: {
          query: { type: 'string', description: 'What you need to do, e.g. "create site template" or "list issues"' },
          server: { type: 'string', description: 'Optional MCP server name to search only that server' },
          limit: { type: 'integer', description: `Maximum tools to load (default ${config.maxResults})` },
        },
        required: ['query'],
      },
      async execute (args) {
        const query = String(args?.query ?? '')
        if (query.trim() === '') return { text: 'mcp_search: query is required' }
        const limit = Number.isFinite(args?.limit) ? Math.max(1, Math.min(20, Math.trunc(args.limit))) : config.maxResults
        const { loaded, skipped } = await hub.search(query, { server: optionalString(args?.server), limit })
        if (loaded.length === 0) {
          const lines = [`No MCP tool matched "${query}".`]
          if (skipped.length > 0) lines.push(`Servers with problems: ${skipped.join('; ')}`)
          lines.push(`Try different words, or call ${config.loadToolName} with an exact tool name.`)
          return { text: lines.join('\n') }
        }
        const lines = [`Loaded ${loaded.length} tool${loaded.length === 1 ? '' : 's'} for "${query}" — call them directly in your next step:`]
        for (const { runtime, tool, external } of loaded) {
          lines.push(`${describeTool(runtime.serverName, tool, 260)}${external === true ? ' (already registered by another client)' : ''}`)
        }
        if (skipped.length > 0) lines.push(`Skipped: ${skipped.join('; ')}`)
        return { text: lines.join('\n') }
      },
    },
    {
      name: config.loadToolName,
      description:
        'Load MCP tool schemas by exact name (server/tool or mcp__server__tool). Use it when you already ' +
        'know the tool name; otherwise prefer the search tool.',
      parameters: {
        type: 'object',
        additionalProperties: false,
        properties: {
          names: {
            type: 'array',
            items: { type: 'string' },
            description: 'Tool names such as "instantcms/list_controllers" or "mcp__instantcms__list_controllers"',
          },
        },
        required: ['names'],
      },
      async execute (args) {
        const names = namesOf(args?.names)
        if (names.length === 0) return { text: `mcp_load: pass at least one tool name` }
        const loaded = []
        const failed = []
        for (const name of names) {
          try {
            loaded.push(await hub.loadToolByName(name))
          } catch (error) {
            failed.push(`${name}: ${String(error?.message ?? error)}`)
          }
        }
        const lines = []
        if (loaded.length > 0) lines.push(`Loaded: ${loaded.join(', ')}`)
        if (failed.length > 0) lines.push(`Failed: ${failed.join('; ')}`)
        return { text: lines.join('\n') }
      },
    },
    {
      name: config.statusToolName,
      description:
        'List the configured MCP servers, their connection state, tool counts and the tools currently loaded ' +
        'into this conversation.',
      parameters: {
        type: 'object',
        additionalProperties: false,
        properties: {
          server: { type: 'string', description: 'Optional server name to show alone' },
        },
      },
      async execute (args) {
        const only = optionalString(args?.server)
        const runtimes = [...hub.servers.values()].filter(runtime => only === undefined || runtime.serverName === only)
        if (runtimes.length === 0) return { text: only === undefined ? 'No MCP servers configured.' : `Unknown MCP server "${only}".` }
        return { text: runtimes.map(runtime => serverLine(runtime, config)).join('\n') }
      },
    },
    {
      name: config.taskToolName,
      description:
        'Inspect or wait for an MCP task started by a long-running tool. Use it when a tool returned a task id ' +
        'and background jobs are unavailable, or when you want to check progress explicitly.',
      parameters: {
        type: 'object',
        additionalProperties: false,
        properties: {
          server: { type: 'string', description: 'MCP server name that returned the task' },
          taskId: { type: 'string', description: 'Task id returned by the tool call' },
          wait_ms: { type: 'integer', description: 'Wait up to this many milliseconds for a terminal state (default 0: one check)' },
          cancel: { type: 'boolean', description: 'Ask the server to cancel the task' },
        },
        required: ['server', 'taskId'],
      },
      async execute (args, exec) {
        const serverName = optionalString(args?.server)
        const taskId = optionalString(args?.taskId)
        if (serverName === undefined || taskId === undefined) return { text: 'mcp_task: server and taskId are required' }
        const runtime = hub.servers.get(serverName)
        if (runtime === undefined) return { text: `mcp_task: unknown server "${serverName}"` }
        if (args?.cancel === true) {
          const connection = await hub.ensure(runtime).then(rt => rt.connection)
          const task = await connection.cancelTask(taskId)
          return { text: renderTask(task) }
        }
        const waitMs = Number.isFinite(args?.wait_ms) ? Math.max(0, Math.min(600000, Math.trunc(args.wait_ms))) : 0
        const task = await hub.waitTask(runtime, taskId, { waitMs, agent: exec?.agent })
        return { text: renderTask(task) }
      },
    },
    {
      name: config.readToolName,
      description:
        'Read one MCP resource by URI (a skill file, a document, a resource returned by a tool). ' +
        'Only a URI the server advertises in its resource list or matches with one of its resource ' +
        'templates can be read; any other URI is refused. Text is capped at 40000 characters per ' +
        'resource, and binary payloads are described rather than inlined.',
      parameters: {
        type: 'object',
        additionalProperties: false,
        properties: {
          server: { type: 'string', description: 'MCP server name' },
          uri: { type: 'string', description: 'An advertised resource URI, e.g. skill://name/SKILL.md' },
        },
        required: ['server', 'uri'],
      },
      async execute (args) {
        const serverName = optionalString(args?.server)
        const uri = optionalString(args?.uri)
        if (serverName === undefined || uri === undefined) return { text: 'mcp_read: server and uri are required' }
        const runtime = hub.servers.get(serverName)
        if (runtime === undefined) return { text: `mcp_read: unknown server "${serverName}"` }
        let result
        try {
          result = await hub.readResource(runtime, uri)
        } catch (error) {
          // A URI the server never advertised is refused by the hub.
          return { text: `mcp_read: ${String(error?.message ?? error)}` }
        }
        const contents = Array.isArray(result?.contents) ? result.contents : []
        if (contents.length === 0) return { text: `mcp_read: ${uri} returned no content` }
        const parts = contents.map(item => {
          if (typeof item?.text === 'string') {
            // A resource may be large (a hooks catalogue is 280 KB); keep the
            // model-facing read bounded and say what was cut.
            const limit = 40000
            return item.text.length > limit
              ? `${item.text.slice(0, limit)}\n… [truncated: ${item.text.length - limit} more characters]`
              : item.text
          }
          if (typeof item?.blob === 'string') return `[binary resource: ${item.mimeType ?? 'unknown type'}, ${Math.round(item.blob.length * 0.75)} bytes]`
          return `[resource: ${item?.uri ?? uri}]`
        })
        return { text: parts.join('\n\n') }
      },
    },
  ]

  for (const definition of definitions) ctx.tools.register({ ...definition, output: TEXT_OUTPUT })
}
