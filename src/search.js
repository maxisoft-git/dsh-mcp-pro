/**
 * Tool-catalog search.
 *
 * The whole point of the plugin is that a large server's schemas stay out of
 * the request until the model asks for them, so search quality decides how
 * often the model has to guess. Scoring is deliberately simple and explainable:
 * an exact tool-name hit wins, name tokens weigh more than description tokens,
 * and a match on every query token outranks a stronger partial one.
 */

/** Split text into lower-case search tokens, breaking camelCase and snake_case. */
export function tokenize (text) {
  return String(text ?? '')
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .toLowerCase()
    .split(/[^\p{L}\p{N}]+/u)
    .filter(token => token.length > 0)
}

/** Score one tool against the query tokens; 0 means no match. */
export function scoreTool (tool, queryTokens) {
  if (queryTokens.length === 0) return 1
  const nameTokens = new Set(tokenize(tool.name))
  const nameText = String(tool.name ?? '').toLowerCase()
  const description = String(tool.description ?? '').toLowerCase()
  let score = 0
  let matched = 0
  for (const token of queryTokens) {
    let hit = false
    if (nameText === token) {
      score += 100
      hit = true
    } else if (nameTokens.has(token)) {
      score += 20
      hit = true
    } else if (nameText.includes(token)) {
      score += 12
      hit = true
    }
    if (description.includes(token)) {
      score += 3
      hit = true
    }
    if (hit) matched += 1
  }
  if (matched === 0) return 0
  if (matched === queryTokens.length) score += 15
  return score
}

/** Rank tools from one server; stable by name for equal scores. */
export function rankTools (tools, query, limit) {
  const queryTokens = tokenize(query)
  return tools
    .map(tool => ({ tool, score: scoreTool(tool, queryTokens) }))
    .filter(entry => entry.score > 0)
    .sort((left, right) => right.score - left.score || left.tool.name.localeCompare(right.tool.name))
    .slice(0, limit)
}

/** One short line for a search result. */
export function describeTool (serverName, tool, maxLength = 220) {
  const description = String(tool.description ?? '').replace(/\s+/g, ' ').trim()
  const clipped = description.length > maxLength ? `${description.slice(0, maxLength - 1)}…` : description
  const hint = tool.execution?.taskSupport === 'required' ? ' [long-running: returns a task]' : ''
  return `${tool.publicName ?? `${serverName}/${tool.name}`} — ${clipped || '(no description)'}${hint}`
}
