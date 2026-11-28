import { StreamableHTTPClientTransport } from '@modelcontextprotocol/client'
import { McpConnection } from '../src/mcp-connection.js'
const headers = {}
if (process.env.CONTEXT7_API_KEY) headers.CONTEXT7_API_KEY = process.env.CONTEXT7_API_KEY
const conn = new McpConnection({
  serverName: 'context7',
  transport: new StreamableHTTPClientTransport(new URL('https://mcp.context7.com/mcp'), { requestInit: { headers } }),
  log: m => console.error('log:', m),
})
await conn.connect()
console.log('era:', conn.era, 'version:', conn.version)
console.log('capabilities:', JSON.stringify(conn.capabilities).slice(0, 500))
console.log('instructions:', (conn.instructions ?? '').slice(0, 200))
const tools = await conn.listTools()
console.log('tools:', tools.map(t => t.name).join(', '))
if (conn.extension('io.modelcontextprotocol/skills') !== undefined) {
  const skills = await conn.listSkills().catch(e => { console.error('skills/list failed:', e.message); return [] })
  console.log('skills:', JSON.stringify(skills).slice(0, 400))
} else {
  console.log('no skills extension')
}
await conn.close()
