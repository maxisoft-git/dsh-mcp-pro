#!/usr/bin/env node
/**
 * End-to-end check of the plugin's own MCP client against the fake server:
 * modern discovery, tool listing, a plain call, a task handle with polling,
 * multi-round-trip elicitation, and the Skills extension.
 */
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'
import { McpConnection } from '../src/mcp-connection.js'

const here = dirname(fileURLToPath(import.meta.url))
const server = join(here, 'fake-server.mjs')

const prompts = []
const connection = new McpConnection({
  serverName: 'fake',
  transport: new StdioClientTransport({
    command: process.execPath,
    args: [server],
    stderr: 'pipe',
  }),
  onElicitation: async request => {
    prompts.push(request)
    return { action: 'accept', content: { confirm: true, amount: 42 } }
  },
  log: message => console.error('log:', message),
})

await connection.connect()
console.log('era:', connection.era, 'version:', connection.version)
console.log('capabilities:', JSON.stringify(connection.capabilities))
console.log('extensions:', JSON.stringify(connection.capabilities.extensions ?? {}))
console.log('instructions:', connection.instructions)

const tools = await connection.listTools()
console.log('tools:', tools.map(tool => `${tool.name}${tool.execution?.taskSupport ? `[${tool.execution.taskSupport}]` : ''}`).join(', '))

const echo = await connection.callTool('echo', { text: 'hello' })
console.log('echo:', JSON.stringify(echo))

const slow = await connection.callTool('slow_task', { rows: 7 })
console.log('slow_task:', JSON.stringify(slow).slice(0, 240))
if (slow.kind === 'task') {
  let task = slow.task
  for (let attempt = 0; attempt < 5 && task.status !== 'completed'; attempt += 1) {
    task = await connection.getTask(task.taskId)
  }
  console.log('task final:', JSON.stringify(task).slice(0, 240))
}

const elicited = await connection.callTool('elicit_confirmation', {})
console.log('elicitation result:', JSON.stringify(elicited).slice(0, 240))
console.log('prompts seen:', prompts.length, prompts[0]?.requestedSchema?.properties?.confirm?.type)

const skills = await connection.listSkills()
console.log('skills:', skills.map(skill => skill.uri).join(', '))
const skill = await connection.getSkill(skills[0].uri)
console.log('skill frontmatter:', JSON.stringify(skill.frontmatter))
const read = await connection.readResource(skills[0].resources[0].uri)
console.log('skill body starts:', String(read.contents?.[0]?.text ?? '').slice(0, 40))

await connection.close()
console.log('done')
