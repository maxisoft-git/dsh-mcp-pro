#!/usr/bin/env node
/**
 * Integration test of the hub against the fake MCP server with mocked harness
 * services: catalog, search-first loading, plain calls, the task-to-job bridge,
 * elicitation through user questions, and the skill provider.
 */
import assert from 'node:assert/strict'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'
import { McpHub } from '../src/hub.js'
import { registerMetaTools } from '../src/meta-tools.js'
import { registerSkillProviders } from '../src/skills.js'
import { readConfig } from '../src/config.js'
import { runWithAgent } from '../src/agent-context.js'

const here = dirname(fileURLToPath(import.meta.url))
const server = join(here, 'fake-server.mjs')

const agent = { id: 'session-1' }
const definitions = new Map()
const asked = []
const providers = []
const jobsStarted = []

const tools = {
  register (definition) {
    definitions.set(definition.name, definition)
    return () => definitions.delete(definition.name)
  },
}

const jobs = {
  start (spec) {
    const id = `${spec.kind}-${jobsStarted.length + 1}`
    const outputs = []
    const handle = {
      id,
      progress: '',
      append (text) { outputs.push(text) },
      updateProgress (line) { handle.progress = line },
    }
    const hooks = spec.run(handle)
    const record = { id, spec, handle, outputs, done: hooks.done, cancel: hooks.cancel }
    jobsStarted.push(record)
    return id
  },
}

const userQuestions = {
  async ask (request) {
    asked.push(request)
    assert.equal(request.agent, agent, 'the calling agent must reach the answerer')
    return {
      answers: request.questions.map(question => question.options !== undefined && question.options.length >= 2
        ? { id: question.id, selected: [question.options[0].label] }
        : { id: question.id, selected: [], custom: '42' }),
    }
  },
}

const skills = {
  registerProvider (factory) {
    const control = { signal: new AbortController().signal, invalidate () {} }
    providers.push(factory(control))
    return () => {}
  },
}

const systemPrompt = { section: () => () => {} }

const logs = []
const ctx = {
  logger: { warn: message => logs.push(message), error: message => logs.push(message) },
  get (name) {
    if (name === 'jobs') return jobs
    if (name === 'userQuestions') return userQuestions
    if (name === 'skills') return skills
    if (name === 'systemPrompt') return systemPrompt
    return undefined
  },
  tools,
}

const config = readConfig({
  servers: [{
    serverName: 'fake',
    transport: 'stdio',
    command: process.execPath,
    args: [server],
    mode: 'search',
  }],
})
const hub = new McpHub(ctx, config)
registerMetaTools(ctx, hub, config)
registerSkillProviders(ctx, hub, config)

await hub.start()
const runtime = hub.servers.get('fake')
assert.equal(runtime.status, 'ready', `server should be ready, got ${runtime.status}: ${runtime.error}`)
assert.equal(runtime.tools.length, 5)
assert.equal(definitions.size, 5, 'only the meta tools are registered before any search')
assert.ok(definitions.has('mcp_search'))
console.log('catalog ready, meta tools registered:', [...definitions.keys()].join(', '))

const search = definitions.get('mcp_search')
const found = await search.execute({ query: 'export rows' })
console.log('search result:\n' + found.text)
assert.match(found.text, /mcp__fake__slow_task/)
assert.ok(definitions.has('mcp__fake__slow_task'), 'the searched tool schema is now registered')

const slow = definitions.get('mcp__fake__slow_task')
const taskResult = await runWithAgent(agent, () => slow.execute({ rows: 7 }, { agent, callId: 'call-1', rootCallId: 'call-1' }))
console.log('task tool result:\n' + taskResult.text)
assert.match(taskResult.text, /background job/)
assert.equal(jobsStarted.length, 1)
const job = jobsStarted[0]
const outcome = await job.done
console.log('job outcome:', JSON.stringify(outcome), 'progress:', job.handle.progress)
assert.equal(outcome.status, 'completed')
assert.match(outcome.result, /exported 7 rows/)
assert.match(job.outputs.join(''), /exported 7 rows/)

const echoFound = await search.execute({ query: 'echo text' })
assert.ok(definitions.has('mcp__fake__echo'))
const echo = definitions.get('mcp__fake__echo')
const echoed = await echo.execute({ text: 'hello' }, { agent })
assert.equal(echoed.text, 'hello')
console.log('echo result:', JSON.stringify(echoed))

const elicitFound = await search.execute({ query: 'confirm expensive operation' })
assert.ok(definitions.has('mcp__fake__elicit_confirmation'))
const elicit = definitions.get('mcp__fake__elicit_confirmation')
const elicited = await runWithAgent(agent, () => elicit.execute({}, { agent }))
console.log('elicitation result:', elicited.text)
assert.match(elicited.text, /confirmed \{"confirm":true,"amount":42\}/)
assert.equal(asked.length, 1, 'one user-question batch')
console.log('question batch:', JSON.stringify(asked[0].questions))

const status = await definitions.get('mcp_tools').execute({})
console.log('status:\n' + status.text)
assert.match(status.text, /fake — ready; 5 tools, \d+ loaded/)

assert.ok(providers.length === 1, 'one skill provider registered')
const candidates = await providers[0].list({})
console.log('skill candidates:', JSON.stringify(candidates.map(candidate => candidate.name)))
assert.equal(candidates.length, 1)
const loadedSkill = await providers[0].get(candidates[0], {})
console.log('skill content starts:', JSON.stringify(loadedSkill.content.slice(0, 30)))
assert.match(loadedSkill.content, /Fake workflow/)
assert.equal(loadedSkill.name, 'fake-workflow')

await hub.dispose()
assert.deepEqual([...definitions.keys()].filter(name => name.startsWith('mcp__')), [], 'disposal unregisters every server tool')

if (logs.length > 0) console.log('logs:\n' + logs.join('\n'))
console.log('\nOK')
