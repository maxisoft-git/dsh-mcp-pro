#!/usr/bin/env node
/**
 * Checks the InstantCMS server's modern (2026-07-28) mode: discovery, the
 * Skills extension it now ships, resources, and a couple of real tool calls.
 */
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio'
import { McpConnection } from '../src/mcp-connection.js'
import { time } from 'node:console'

// Local, opt-in check against the modern (2026-07-28) mode of the InstantCMS MCP server:
//   INSTANTCMS_MCP_ENTRY=/path/to/instantcms-mcp/dist/index.js node test/real-instantcms-modern.mjs
const entry = process.env.INSTANTCMS_MCP_ENTRY
if (!entry) {
  console.log('skip: set INSTANTCMS_MCP_ENTRY to the built instantcms-mcp entry point')
  process.exit(0)
}

const connection = new McpConnection({
  serverName: 'instantcms',
  transport: new StdioClientTransport({
    command: 'node',
    args: [entry, '--modern'],
    stderr: 'pipe',
  }),
  log: message => console.error('log:', message),
})

const started = Date.now()
await connection.connect()
console.log('era:', connection.era, 'version:', connection.version, 'connect ms:', Date.now() - started)
console.log('extensions:', JSON.stringify(connection.capabilities.extensions ?? {}))
console.log('instructions:', (connection.instructions ?? '').slice(0, 100))

const tools = await connection.listTools()
console.log('tools:', tools.length, '| first:', tools.slice(0, 3).map(tool => tool.name).join(', '))
const caps = tools.find(tool => tool.name === 'get_server_capabilities')
console.log('get_server_capabilities schema keys:', Object.keys(caps?.inputSchema ?? {}))

const skills = await connection.listSkills()
console.log('skills:', skills.map(skill => skill.uri).join(', '))
const skillUri = skills[0].uri
const skill = await connection.getSkill(skillUri)
console.log('skill frontmatter:', JSON.stringify(skill.frontmatter))
const body = await connection.readResource(skillUri)
console.log('SKILL.md bytes:', body.contents?.[0]?.text?.length)

const resources = await connection.request('resources/list', {})
console.log('resources:', resources.resources?.length, resources.resources?.slice(0, 2).map(r => r.uri).join(', '))
const hooks = await connection.readResource('instantcms://hooks/all')
console.log('hooks/all bytes:', hooks.contents?.[0]?.text?.length)

const result = await connection.callTool('get_server_capabilities', {})
console.log('get_server_capabilities result:', JSON.stringify(result).slice(0, 220))

const found = await connection.callTool('find_tool', { query: 'hook' })
console.log('find_tool result:', JSON.stringify(found).slice(0, 200))

await connection.close()
console.log('done')
