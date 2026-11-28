/**
 * Skills over MCP as a harness skill provider.
 *
 * A server that declares `io.modelcontextprotocol/skills` publishes skills
 * through `skills/list`, `skills/get` and ordinary `resources/read`. The plugin
 * maps that into `ctx.skills`, so the existing skill catalog and loader show
 * server-shipped instructions exactly like local ones — loaded on demand, never
 * in every request.
 */
import { runWithAgent } from './agent-context.js'

const SKILL_NAME = /^[a-z0-9]+(-[a-z0-9]+)*$/
const MAX_DESCRIPTION = 500

/** Read the flat `key: value` subset of YAML frontmatter used by SKILL.md. */
function parseFrontmatter (text) {
  const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?/.exec(text)
  if (match === null) return { meta: {}, body: text }
  const meta = {}
  for (const line of match[1].split(/\r?\n/)) {
    const pair = /^([A-Za-z0-9_-]+)\s*:\s*(.*)$/.exec(line.trim())
    if (pair === null) continue
    meta[pair[1]] = pair[2].replace(/^['"]|['"]$/g, '').trim()
  }
  return { meta, body: text.slice(match[0].length) }
}

/** Build the provider object for one server. */
function providerFor (hub, runtime) {
  const serverName = runtime.serverName
  const providerName = `mcp:${serverName}`
  return {
    name: providerName,
    async list () {
      let connection
      try {
        connection = await hub.ensure(runtime).then(ready => ready.connection)
      } catch {
        return { candidates: [], complete: false }
      }
      if (connection.extension('io.modelcontextprotocol/skills') === undefined) {
        return { candidates: [], complete: true }
      }
      let skills
      try {
        skills = await connection.listSkills()
      } catch (error) {
        hub.ctx.logger?.warn?.(`mcp-pro(${serverName}): skills/list failed: ${String(error?.message ?? error)}`)
        return { candidates: [], complete: false }
      }
      const candidates = []
      for (const skill of skills) {
        const frontmatter = skill?.frontmatter ?? {}
        const name = String(frontmatter.name ?? '')
        if (!SKILL_NAME.test(name) || typeof skill?.uri !== 'string') continue
        const description = String(frontmatter.description ?? '').replace(/\s+/g, ' ').trim()
        candidates.push({
          name,
          description: (description === '' ? `Skill shipped by the ${serverName} MCP server` : description).slice(0, MAX_DESCRIPTION),
          invocation: { modelInvocable: true, userInvocable: false },
          source: 'custom',
          provider: providerName,
          rank: 100,
          locator: { uri: skill.uri },
          resourceBase: {
            kind: 'opaque',
            description: `Files of this skill are MCP resources on server "${serverName}"; read them with ${hub.config?.readToolName ?? 'mcp_read'}(server="${serverName}", uri=…)`,
          },
        })
      }
      return candidates
    },
    async get (candidate) {
      const connection = await hub.ensure(runtime).then(ready => ready.connection)
      const result = await connection.readResource(candidate.locator.uri)
      const contents = Array.isArray(result?.contents) ? result.contents : []
      const document = contents.find(item => typeof item?.text === 'string')
      if (document === undefined) {
        throw new Error(`mcp-pro(${serverName}): skill ${candidate.name} has no text SKILL.md`)
      }
      const { meta, body } = parseFrontmatter(document.text)
      return {
        name: candidate.name,
        description: candidate.description,
        ...meta.whenToUse === undefined && meta['when-to-use'] === undefined ? {} : { whenToUse: meta.whenToUse ?? meta['when-to-use'] },
        invocation: candidate.invocation,
        source: candidate.source,
        provider: providerName,
        content: body.trim(),
      }
    },
  }
}

/**
 * Register one provider per configured server that can serve skills.
 * Servers without the extension simply contribute an empty complete catalog.
 */
export function registerSkillProviders (ctx, hub, config) {
  const skills = typeof ctx.get === 'function' ? ctx.get('skills') : undefined
  if (skills === undefined) {
    if (config.servers.length > 0) {
      ctx.logger?.warn?.('mcp-pro: ctx.skills is unavailable, MCP skills will not be listed')
    }
    return []
  }
  const disposers = []
  const controls = new Map()
  for (const runtime of hub.servers.values()) {
    if (runtime.config.skills === false) continue
    try {
      const dispose = skills.registerProvider(control => {
        controls.set(runtime.serverName, control)
        return providerFor(hub, runtime)
      })
      disposers.push(dispose)
    } catch (error) {
      ctx.logger?.warn?.(`mcp-pro(${runtime.serverName}): skill provider registration failed: ${String(error?.message ?? error)}`)
    }
  }
  const stopReady = hub.onReady(runtime => {
    controls.get(runtime.serverName)?.invalidate()
  })
  return [...disposers, stopReady]
}
