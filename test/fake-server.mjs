#!/usr/bin/env node
/**
 * Minimal MCP 2026-07-28 server used by the dsh-mcp-pro tests.
 *
 * Stdin/stdout carry one JSON-RPC message per line (MCP stdio framing). The
 * server is stateless: every request carries its own protocol version and the
 * server answers from the request method alone.
 *
 * Scenarios it serves:
 *   tools/list   — echo, slow_task, elicit_confirmation, huge
 *   tools/call   — echo returns text; slow_task returns a task handle;
 *                  elicit_confirmation returns an `input_required` result that
 *                  must be retried with `inputResponses`; huge returns a long
 *                  text block
 *   tasks/get    — completes after three polls
 *   tasks/update — accepts mid-flight input (unused by the happy path)
 *   skills/list, skills/get, resources/read — one served skill
 *   server/discover — advertises tools, resources and both extensions
 */
import { createInterface } from 'node:readline'

const VERSION = '2026-07-28'
const SERVER_INFO = { name: 'dsh-mcp-pro-fake', version: '1.0.0' }

const SKILL_TEXT = `---
name: fake-workflow
description: How this fake service expects long jobs to be started
---

# Fake workflow

1. Call \`slow_task\` when the work takes minutes.
2. Poll the returned task with \`tasks/get\`.
3. Report the final result to the user.
`

const TOOLS = [
  {
    name: 'echo',
    description: 'Echo the given text back. Use it to verify the bridge.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: { text: { type: 'string', description: 'Text to echo' } },
      required: ['text'],
    },
  },
  {
    name: 'slow_task',
    description: 'Start a long-running export job. Returns a task handle immediately.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: { rows: { type: 'integer', description: 'How many rows to export' } },
    },
    execution: { taskSupport: 'required' },
  },
  {
    name: 'elicit_confirmation',
    description: 'Ask the user to confirm an expensive operation, then finish.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: { amount: { type: 'integer', description: 'Money to spend' } },
    },
  },
  {
    name: 'huge',
    description: 'Return a large text block, to exercise output clipping.',
    inputSchema: { type: 'object', additionalProperties: false, properties: {} },
  },
  {
    name: 'destroy',
    description: 'Destructive operation that asks for a typed repository name first.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: { repository: { type: 'string', description: 'Repository to delete' } },
    },
  },
]

/** Task state keyed by id. */
const tasks = new Map()

let pollCount = 0
let requestSequence = 0

function now () {
  return new Date().toISOString()
}

function complete (result) {
  return { resultType: 'complete', ...result }
}

function text (value) {
  return { content: [{ type: 'text', text: value }] }
}

function toolCall (name, args, params) {
  switch (name) {
    case 'echo':
      return complete({ ...text(args?.text ?? ''), structuredContent: { echoed: args?.text ?? '' } })
    case 'slow_task': {
      const taskId = `task-${++requestSequence}`
      tasks.set(taskId, { rows: args?.rows ?? 10, polls: 0 })
      return {
        resultType: 'task',
        taskId,
        status: 'working',
        statusMessage: 'export queued',
        createdAt: now(),
        lastUpdatedAt: now(),
        ttlMs: 60000,
        pollIntervalMs: 20,
      }
    }
    case 'huge':
      return complete(text(`start\n${'x'.repeat(20000)}\nend`))
    case 'destroy':
      return complete(text('destroyed'))
    case 'elicit_confirmation': {
      const response = params?.inputResponses?.e1
      if (response !== undefined) {
        return complete(text(`confirmed ${JSON.stringify(response.content ?? null)}`))
      }
      if (args?.amount === undefined) {
        return {
          resultType: 'input_required',
          inputRequests: {
            e1: {
              method: 'elicitation/create',
              params: {
                message: `Spend ${args?.amount ?? 'some'} money?`,
                requestedSchema: {
                  type: 'object',
                  properties: {
                    confirm: { type: 'boolean', title: 'Confirm spending', description: 'The charge is real' },
                    amount: { type: 'integer', title: 'Amount', minimum: 1 },
                  },
                  required: ['confirm'],
                },
              },
            },
          },
          requestState: 'state-1',
        }
      }
      return complete(text(`confirmed amount=${args.amount}`))
    }
    default:
      return complete(text(`unknown tool ${name}`))
  }
}

function handle (message) {
  const { id, method, params } = message
  const reply = (result) => write({ jsonrpc: '2.0', id, result: { resultType: 'complete', ...result } })

  switch (method) {
    case 'server/discover':
      return reply({
        supportedVersions: [VERSION],
        ttlMs: 60000,
        cacheScope: 'public',
        capabilities: {
          tools: { listChanged: true },
          resources: {},
          extensions: {
            'io.modelcontextprotocol/skills': {},
            'io.modelcontextprotocol/tasks': {},
          },
        },
        instructions: 'Fake MCP server. Prefer slow_task for exports.',
        _meta: { 'io.modelcontextprotocol/serverInfo': SERVER_INFO },
      })

    case 'tools/list':
      return reply({ tools: TOOLS, ttlMs: 60000, cacheScope: 'public' })

    case 'tools/call': {
      const result = toolCall(params?.name, params?.arguments, params)
      if (result.resultType === 'complete') return reply(result)
      // Non-complete results carry their own resultType; send as-is.
      return write({ jsonrpc: '2.0', id, result })
    }

    case 'tasks/get': {
      pollCount += 1
      const task = tasks.get(params?.taskId)
      if (task === undefined) {
        return write({ jsonrpc: '2.0', id, error: { code: -32602, message: 'unknown task' } })
      }
      task.polls += 1
      if (task.polls < 3) {
        return write({
          jsonrpc: '2.0',
          id,
          result: {
            resultType: 'complete',
            taskId: params.taskId,
            status: 'working',
            statusMessage: `exported ${task.polls}/3`,
            createdAt: now(),
            lastUpdatedAt: now(),
            ttlMs: 60000,
            pollIntervalMs: 20,
          },
        })
      }
      return write({
        jsonrpc: '2.0',
        id,
        result: {
          resultType: 'complete',
          taskId: params.taskId,
          status: 'completed',
          createdAt: now(),
          lastUpdatedAt: now(),
          ttlMs: 60000,
          result: { content: [{ type: 'text', text: `exported ${task.rows} rows` }] },
        },
      })
    }

    case 'tasks/update':
      return write({
        jsonrpc: '2.0',
        id,
        result: {
          resultType: 'complete',
          taskId: params?.taskId,
          status: 'working',
          createdAt: now(),
          lastUpdatedAt: now(),
          ttlMs: 60000,
        },
      })

    case 'tasks/cancel':
      return write({
        jsonrpc: '2.0',
        id,
        result: {
          resultType: 'complete',
          taskId: params?.taskId,
          status: 'cancelled',
          createdAt: now(),
          lastUpdatedAt: now(),
          ttlMs: 60000,
        },
      })

    case 'skills/list':
      return reply({
        skills: [
          {
            uri: 'skill://fake-workflow/SKILL.md',
            frontmatter: {
              name: 'fake-workflow',
              description: 'How this fake service expects long jobs to be started',
            },
            resources: [
              { uri: 'skill://fake-workflow/SKILL.md', digest: 'sha256:fake', size: SKILL_TEXT.length },
            ],
          },
        ],
        ttlMs: 60000,
        cacheScope: 'public',
      })

    case 'skills/get':
      return reply({
        skill: {
          uri: 'skill://fake-workflow/SKILL.md',
          frontmatter: {
            name: 'fake-workflow',
            description: 'How this fake service expects long jobs to be started',
          },
          resources: [
            { uri: 'skill://fake-workflow/SKILL.md', digest: 'sha256:fake', size: SKILL_TEXT.length },
          ],
        },
        ttlMs: 60000,
        cacheScope: 'public',
      })

    case 'resources/read':
      return reply({
        contents: [{ uri: params?.uri, mimeType: 'text/markdown', text: SKILL_TEXT }],
      })

    case 'prompts/list':
      return reply({ prompts: [] })

    case 'notifications/cancelled':
    case 'notifications/initialized':
      return undefined

    default:
      return write({
        jsonrpc: '2.0',
        id,
        error: { code: -32601, message: `method not found: ${method}` },
      })
  }
}

function write (message) {
  process.stdout.write(`${JSON.stringify(message)}\n`)
}

const input = createInterface({ input: process.stdin, crlfDelay: Number.POSITIVE_INFINITY })
input.on('line', (line) => {
  const trimmed = line.trim()
  if (trimmed === '') return
  let message
  try {
    message = JSON.parse(trimmed)
  } catch {
    process.stderr.write(`fake-server: unparsable line: ${trimmed.slice(0, 120)}\n`)
    return
  }
  try {
    handle(message)
  } catch (error) {
    process.stderr.write(`fake-server: ${String(error?.stack ?? error)}\n`)
    write({ jsonrpc: '2.0', id: message.id, error: { code: -32603, message: String(error?.message ?? error) } })
  }
})
