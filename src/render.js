/**
 * Rendering MCP results for the model.
 *
 * Text is passed through; images and audio become short descriptions because
 * this plugin does not write attachments yet; resource links keep their URI so
 * the model can read them with the read tool.
 */

const MAX_TEXT = 30000

/** Shorten a long block, keeping both ends. */
function clip (text, limit = MAX_TEXT) {
  if (text.length <= limit) return text
  const head = Math.floor(limit * 0.7)
  const tail = limit - head
  return `${text.slice(0, head)}\n… [truncated: ${text.length - limit} more characters]\n${text.slice(-tail)}`
}

/** One content block as text. */
function renderBlock (block) {
  if (block === null || typeof block !== 'object') return String(block)
  switch (block.type) {
    case 'text':
      return String(block.text ?? '')
    case 'image':
      return `[image: ${block.mimeType ?? 'unknown type'}, ${Math.round(String(block.data ?? '').length * 0.75)} bytes]`
    case 'audio':
      return `[audio: ${block.mimeType ?? 'unknown type'}]`
    case 'resource_link':
      return `[resource: ${block.name ?? 'unnamed'} — ${block.uri ?? ''}]`
    case 'resource': {
      const resource = block.resource ?? {}
      if (typeof resource.text === 'string') return resource.text
      return `[embedded resource: ${resource.uri ?? 'unknown'}]`
    }
    default:
      return `[${block.type ?? 'unknown'} content]`
  }
}

/**
 * Turn a complete `tools/call` result into the tool's rendered text.
 * @returns {{text: string, isError: boolean}}
 */
export function renderCallResult (result) {
  const blocks = Array.isArray(result?.content) ? result.content : []
  const parts = blocks.map(renderBlock).filter(part => part !== '')
  if (result?.structuredContent !== undefined && parts.length === 0) {
    parts.push(JSON.stringify(result.structuredContent, null, 2))
  }
  if (parts.length === 0 && result?.structuredContent !== undefined) {
    parts.push(`[structured content] ${JSON.stringify(result.structuredContent, null, 2)}`)
  }
  let text = clip(parts.join('\n'))
  if (text === '') text = '(no content)'
  if (result?.isError === true) text = `MCP tool reported an error: ${text}`
  return { text, isError: result?.isError === true }
}

/** Render a task status snapshot for the model. */
export function renderTask (task) {
  const lines = [`task ${task?.taskId ?? '?'}: ${task?.status ?? 'unknown'}`]
  if (typeof task?.statusMessage === 'string' && task.statusMessage !== '') lines.push(task.statusMessage)
  if (task?.status === 'completed' && task.result !== undefined) {
    lines.push(renderCallResult(task.result).text)
  }
  if (task?.status === 'failed' && task.error !== undefined) {
    lines.push(`error: ${task.error?.message ?? JSON.stringify(task.error)}`)
  }
  return lines.join('\n')
}
