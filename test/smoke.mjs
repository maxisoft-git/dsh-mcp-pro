#!/usr/bin/env node
/**
 * Protocol smoke test against test/fake-server.mjs.
 *
 * It uses the same SDK, capabilities and client options the plugin will use, so
 * a green run proves the assumptions the plugin is built on: modern-era
 * discovery, tool listing with execution metadata, plain calls, task handles,
 * multi-round-trip elicitation and the two extension methods.
 */
import { Client } from '@modelcontextprotocol/client'
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'
import { z } from 'zod'

const here = dirname(fileURLToPath(import.meta.url))
const server = join(here, 'fake-server.mjs')

const questions = []
const client = new Client(
  { name: 'dsh-mcp-pro-smoke', version: '0.0.1' },
  {
    capabilities: {
      elicitation: { form: {}, url: {} },
      extensions: {
        'io.modelcontextprotocol/tasks': {},
        'io.modelcontextprotocol/skills': {},
      },
    },
    versionNegotiation: { mode: 'auto' },
  },
)

client.setRequestHandler('elicitation/create', async request => {
  questions.push(request.params)
  return { action: 'accept', content: { confirm: true, amount: 42 } }
})

const transport = new StdioClientTransport({
  command: process.execPath,
  args: [server],
  stderr: 'pipe',
})

await client.connect(transport)
console.log('connected')

const caps = client.getServerCapabilities()
console.log('server capabilities:', JSON.stringify(caps))

const { tools } = await client.listTools()
console.log('tools:', tools.map(t => `${t.name}${t.execution?.taskSupport ? `[${t.execution.taskSupport}]` : ''}`).join(', '))

const echo = await client.callTool({ name: 'echo', arguments: { text: 'hello' } })
console.log('echo:', JSON.stringify(echo).slice(0, 200))

// tools/call through the public callTool() rejects a task result and drops the
// handle, so the plugin has to use the raw request path for task-capable tools.
try {
  await client.callTool({ name: 'slow_task', arguments: { rows: 7 } })
  console.log('slow_task via callTool: unexpectedly succeeded')
} catch (error) {
  console.log('slow_task via callTool rejected:', error?.data?.resultType, error?.code)
}
const slow = await client.request(
  { method: 'tools/call', params: { name: 'slow_task', arguments: { rows: 7 } } },
  z.object({ resultType: z.string(), taskId: z.string().optional(), content: z.array(z.any()).optional() }).loose(),
)
console.log('slow_task raw:', JSON.stringify(slow).slice(0, 300))

const elicitation = await client.callTool({ name: 'elicit_confirmation', arguments: {} })
console.log('elicitation call:', JSON.stringify(elicitation).slice(0, 300))
console.log('elicitation questions seen:', JSON.stringify(questions))

const skills = await client.request(
  { method: 'skills/list', params: {} },
  z.object({ skills: z.array(z.any()) }).loose(),
)
console.log('skills/list:', JSON.stringify(skills).slice(0, 300))

const skill = await client.request(
  { method: 'skills/get', params: { uri: 'skill://fake-workflow/SKILL.md' } },
  z.object({ skill: z.any() }).loose(),
)
console.log('skills/get uri:', skill.skill?.uri)

const read = await client.request(
  { method: 'resources/read', params: { uri: 'skill://fake-workflow/SKILL.md' } },
  z.object({ contents: z.array(z.any()) }).loose(),
)
console.log('resources/read text length:', read.contents?.[0]?.text?.length)

const taskId = slow.taskId ?? slow.structuredContent?.taskId
if (taskId !== undefined) {
  const task = await client.request(
    { method: 'tasks/get', params: { taskId } },
    z.object({ taskId: z.string(), status: z.string() }).loose(),
  )
  console.log('tasks/get:', JSON.stringify(task).slice(0, 240))
} else {
  console.log('no taskId on the slow_task result')
}

await client.close()
console.log('done')
