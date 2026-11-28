/**
 * Elicitation: an MCP server asking the human something mid-call.
 *
 * The question goes through the harness user-question seam, so it appears in
 * whatever answer surface the deployment mounted (the Web chat card, a terminal
 * prompt). Two shapes are supported:
 *
 *   - form mode: the requested JSON Schema becomes one or more select/text
 *     questions, and the answers are converted back into the declared types;
 *   - URL mode: the plugin shows the link, states the host, and waits for the
 *     human to confirm. Secrets and payment data only ever travel through that
 *     out-of-band page, never through this conversation.
 */
import { currentAgent } from './agent-context.js'

const MAX_DETAIL = 1200

/** Human-readable label for one schema property. */
function labelOf (key, schema) {
  const title = typeof schema?.title === 'string' && schema.title !== '' ? schema.title : key
  return String(title)
}

/** Options for an enum schema, tolerating titled and untitled variants. */
function enumOptions (schema) {
  if (Array.isArray(schema?.enum)) {
    return schema.enum.map(value => ({
      label: String(value),
      description: typeof schema.enumNames?.[schema.enum.indexOf(value)] === 'string' ? schema.enumNames[schema.enum.indexOf(value)] : undefined,
    }))
  }
  if (Array.isArray(schema?.oneOf)) {
    return schema.oneOf.map(item => ({ label: String(item?.const ?? item?.title ?? ''), description: item?.description }))
  }
  return undefined
}

/** Build the question list for one requested schema. */
export function questionsFromSchema (message, schema) {
  const properties = schema?.properties
  if (properties === null || typeof properties !== 'object') {
    return [{
      id: 'answer',
      question: String(message ?? 'The service needs your input'),
      options: [{ label: 'Continue' }, { label: 'Cancel' }],
    }]
  }
  const required = new Set(Array.isArray(schema.required) ? schema.required : [])
  const questions = []
  for (const [key, property] of Object.entries(properties)) {
    const requiredNote = required.has(key) ? ' (required)' : ''
    const base = {
      id: key,
      question: `${labelOf(key, property)}${requiredNote}`,
      detail: typeof property?.description === 'string' ? property.description.slice(0, MAX_DETAIL) : undefined,
      header: String(message ?? 'MCP').slice(0, 120),
    }
    const options = enumOptions(property)
    if (options !== undefined) {
      questions.push({ ...base, options, multiSelect: property?.type === 'array' })
      continue
    }
    if (property?.type === 'boolean') {
      questions.push({ ...base, options: [{ label: 'Yes' }, { label: 'No' }] })
      continue
    }
    questions.push({ ...base, options: [] })
  }
  if (questions.length === 0) {
    questions.push({
      id: 'answer',
      question: String(message ?? 'The service needs your confirmation'),
      options: [{ label: 'Continue' }, { label: 'Cancel' }],
    })
  }
  return questions
}

/** Convert the human's answers back into the declared schema types. */
export function contentFromAnswers (schema, answer) {
  const properties = schema?.properties ?? {}
  const byId = new Map((answer?.answers ?? []).map(item => [item.id, item]))
  const content = {}
  for (const [key, property] of Object.entries(properties)) {
    const item = byId.get(key)
    const selected = Array.isArray(item?.selected) ? item.selected : []
    const custom = typeof item?.custom === 'string' ? item.custom : undefined
    const raw = custom ?? selected[0]
    if (raw === undefined) continue
    if (property?.type === 'boolean') {
      content[key] = selected[0] === 'Yes' || selected[0] === 'true' || custom === 'true'
      continue
    }
    if (property?.type === 'number' || property?.type === 'integer') {
      const value = Number(raw)
      if (!Number.isNaN(value)) content[key] = property.type === 'integer' ? Math.trunc(value) : value
      continue
    }
    if (property?.type === 'array') {
      const options = enumOptions(property) ?? enumOptions(property?.items)
      if (options !== undefined) {
        content[key] = selected.map(label => {
          const match = options.find(option => option.label === label)
          return match?.label ?? label
        })
      } else {
        content[key] = selected.length > 0 ? selected : custom === undefined ? [] : [custom]
      }
      continue
    }
    content[key] = raw
  }
  return content
}

/** Ask one structured question through the harness seam. */
async function ask (ctx, questions, signal) {
  const service = typeof ctx.get === 'function' ? ctx.get('userQuestions') : undefined
  if (service === undefined) {
    throw new Error('no user-question service: mount @deepseek-ai/dsh-tool-ask-user in this composition')
  }
  const agent = currentAgent()
  return service.ask({
    questions,
    ...agent === undefined ? {} : { agent },
    ...signal === undefined ? {} : { signal },
  })
}

/** Answer a URL-mode elicitation: show the link, let the human confirm. */
async function handleUrl (ctx, serverName, params, signal) {
  const url = String(params.url ?? '')
  let host = url
  try {
    host = new URL(url).host
  } catch {
    // Leave the raw string when it is not a parsable URL.
  }
  const answer = await ask(ctx, [{
    id: 'url',
    header: `MCP · ${serverName}`,
    question: `The service needs you to continue at ${host}. Open the link, finish there, then confirm here.`,
    detail: `${String(params.message ?? '')}\n\n${url}`.slice(0, MAX_DETAIL * 2),
    options: [
      { label: 'Done — continue', description: 'I opened the link and finished the steps there' },
      { label: 'Cancel', description: 'Tell the service the input was declined' },
    ],
  }], signal)
  const selected = answer?.answers?.[0]?.selected ?? []
  return selected[0] === 'Done — continue' ? { action: 'accept' } : { action: 'decline' }
}

/**
 * Handle one elicitation request from a server.
 * @returns {Promise<{action: 'accept'|'decline'|'cancel', content?: object}>}
 */
export async function handleElicitation (ctx, serverName, params, signal) {
  if (params?.mode === 'url' || typeof params?.url === 'string') {
    try {
      return await handleUrl(ctx, serverName, params, signal)
    } catch (error) {
      ctx.logger?.warn?.(`mcp-pro(${serverName}): URL elicitation failed: ${String(error?.message ?? error)}`)
      return { action: 'decline' }
    }
  }
  const schema = params?.requestedSchema ?? undefined
  const questions = questionsFromSchema(params?.message, schema)
  let answer
  try {
    answer = await ask(ctx, questions, signal)
  } catch (error) {
    ctx.logger?.warn?.(`mcp-pro(${serverName}): elicitation unavailable: ${String(error?.message ?? error)}`)
    return { action: 'decline' }
  }
  const anyAnswer = (answer?.answers ?? []).some(item => (item.selected?.length ?? 0) > 0 || typeof item.custom === 'string')
  if (!anyAnswer) return { action: 'decline' }
  const content = schema === undefined ? {} : contentFromAnswers(schema, answer)
  return { action: 'accept', content }
}
