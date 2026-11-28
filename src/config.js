/** Configuration parsing for dsh-mcp-pro. */

const SERVER_NAME = /^[A-Za-z0-9_-]{1,32}$/

/** Read a positive integer, or the fallback. */
function positive (value, fallback) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return fallback
  return Math.floor(value)
}

/** Normalise one server entry; throws on an unusable one. */
function readServer (raw, index) {
  if (raw === null || typeof raw !== 'object') {
    throw new Error(`mcp-pro: servers[${index}] must be an object`)
  }
  const serverName = String(raw.serverName ?? '')
  if (!SERVER_NAME.test(serverName)) {
    throw new Error(`mcp-pro: servers[${index}].serverName must match ${SERVER_NAME}`)
  }
  const transport = raw.transport ?? 'stdio'
  if (transport !== 'stdio' && transport !== 'streamable-http') {
    throw new Error(`mcp-pro: ${serverName}: transport must be stdio or streamable-http`)
  }
  const base = {
    serverName,
    transport,
    mode: raw.mode === 'always' ? 'always' : 'search',
    alwaysTools: Array.isArray(raw.alwaysTools) ? raw.alwaysTools.map(String) : [],
    maxLoaded: positive(raw.maxLoaded, undefined),
    toolCallTimeoutMs: positive(raw.toolCallTimeoutMs, undefined),
    skills: raw.skills !== false,
    tasks: raw.tasks !== false,
    elicitation: raw.elicitation !== false,
    // Streamable HTTP refuses a cleartext http:// URL unless the row opts in.
    allowInsecure: raw.allowInsecure === true,
  }
  if (transport === 'stdio') {
    if (typeof raw.command !== 'string' || raw.command === '') {
      throw new Error(`mcp-pro: ${serverName}: stdio server needs a command`)
    }
    return {
      ...base,
      command: raw.command,
      args: Array.isArray(raw.args) ? raw.args.map(String) : [],
      env: raw.env !== null && typeof raw.env === 'object' ? Object.fromEntries(Object.entries(raw.env).map(([key, value]) => [key, String(value)])) : undefined,
      cwd: typeof raw.cwd === 'string' ? raw.cwd : undefined,
    }
  }
  if (typeof raw.url !== 'string' || raw.url === '') {
    throw new Error(`mcp-pro: ${serverName}: streamable-http server needs a url`)
  }
  return {
    ...base,
    url: raw.url,
    headers: raw.headers !== null && typeof raw.headers === 'object' ? Object.fromEntries(Object.entries(raw.headers).map(([key, value]) => [key, String(value)])) : undefined,
  }
}

/** Normalise the whole row configuration. */
export function readConfig (raw) {
  const source = raw !== null && typeof raw === 'object' ? raw : {}
  const servers = Array.isArray(source.servers) ? source.servers.map(readServer) : []
  const seen = new Set()
  for (const server of servers) {
    if (seen.has(server.serverName)) throw new Error(`mcp-pro: duplicate serverName "${server.serverName}"`)
    seen.add(server.serverName)
  }
  return {
    servers,
    searchToolName: typeof source.searchToolName === 'string' ? source.searchToolName : 'mcp_search',
    loadToolName: typeof source.loadToolName === 'string' ? source.loadToolName : 'mcp_load',
    statusToolName: typeof source.statusToolName === 'string' ? source.statusToolName : 'mcp_tools',
    taskToolName: typeof source.taskToolName === 'string' ? source.taskToolName : 'mcp_task',
    readToolName: typeof source.readToolName === 'string' ? source.readToolName : 'mcp_read',
    maxResults: positive(source.maxResults, 8),
    maxLoadedTotal: positive(source.maxLoadedTotal, 24),
    connectTimeoutMs: positive(source.connectTimeoutMs, 15000),
    requestTimeoutMs: positive(source.requestTimeoutMs, 60000),
    promptSection: source.promptSection !== false,
  }
}
