#!/usr/bin/env node
/**
 * Real-server check against the InstantCMS MCP server (101 tools, legacy
 * protocol). Proves the plugin speaks to a server that predates 2026-07-28 and
 * measures what search-first exposure saves in tool-schema JSON.
 */
import { McpHub } from '../src/hub.js'
import { readConfig } from '../src/config.js'
import { registerMetaTools } from '../src/meta-tools.js'

const definitions = new Map()
const ctx = {
  logger: { warn: message => console.error('warn:', message), error: message => console.error('error:', message) },
  get: () => undefined,
  tools: { register (definition) { definitions.set(definition.name, definition); return () => definitions.delete(definition.name) } },
}

// Local, opt-in check: point this at a built InstantCMS MCP server, e.g.
//   INSTANTCMS_MCP_ENTRY=/path/to/instantcms-mcp/dist/index.js node test/real-instantcms.mjs
const entry = process.env.INSTANTCMS_MCP_ENTRY
if (!entry) {
  console.log('skip: set INSTANTCMS_MCP_ENTRY to the built instantcms-mcp entry point')
  process.exit(0)
}

const config = readConfig({
  servers: [{
    serverName: 'instantcms',
    transport: 'stdio',
    command: 'node',
    args: [entry],
    mode: 'search',
    toolCallTimeoutMs: 120000,
  }],
})
const hub = new McpHub(ctx, config)
registerMetaTools(ctx, hub, config)
await hub.start()
const runtime = hub.servers.get('instantcms')
console.log('status:', runtime.status, runtime.error ?? '')
console.log('era:', runtime.connection?.era, 'version:', runtime.connection?.version)
console.log('tools:', runtime.tools.length)

const schemaBytes = JSON.stringify(runtime.tools.map(tool => ({
  name: tool.name,
  description: tool.description,
  inputSchema: tool.inputSchema,
  outputSchema: tool.outputSchema,
}))).length
console.log('all tool schemas, JSON bytes:', schemaBytes, '≈tokens:', Math.round(schemaBytes / 3.6))

const metaBytes = JSON.stringify([...definitions.values()].map(definition => ({
  name: definition.name,
  description: definition.description,
  parameters: definition.parameters,
}))).length
console.log('meta tools, JSON bytes:', metaBytes, '≈tokens:', Math.round(metaBytes / 3.6))

for (const query of ['создать шаблон сайта', 'list controllers', 'database query', 'hook']) {
  const found = await hub.search(query, { limit: 5 })
  console.log(`\nquery "${query}" ->`, found.loaded.map(({ runtime, tool }) => `${runtime.serverName}/${tool.name}`).join(', ') || '(none)')
  const text = found.loaded.map(({ tool }) => `${tool.name}: ${(tool.description ?? '').slice(0, 90)}`).join('\n')
  if (text !== '') console.log(text)
}
console.log('\nregistered after searches:', [...definitions.keys()].filter(name => name.startsWith('mcp__')).join(', '))
const loadedBytes = JSON.stringify([...definitions.values()].filter(d => d.name.startsWith('mcp__')).map(d => ({ name: d.name, description: d.description, parameters: d.parameters }))).length
console.log('loaded tool schemas, JSON bytes:', loadedBytes, '≈tokens:', Math.round(loadedBytes / 3.6))

// One real call through the bridge.
const search = definitions.get('mcp_search')
await search.execute({ query: 'list controllers' })
const entry = [...definitions.values()].find(d => d.name.includes('list_controllers'))
if (entry !== undefined) {
  const result = await entry.execute({}, { agent: { id: 'test' }, signal: new AbortController().signal })
  console.log('\nlist_controllers returned', String(result.text).length, 'chars; head:', String(result.text).slice(0, 200).replace(/\n/g, ' '))
}

await hub.dispose()
console.log('\nOK')
