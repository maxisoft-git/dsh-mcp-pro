/**
 * dsh-mcp-pro — an MCP client for the 2026-07-28 protocol that treats the
 * server catalog as something to search, not something to paste into every
 * request.
 *
 * What it adds over the shipped `@deepseek-ai/dsh-mcp-client`:
 *
 *   - search-first tools: only `mcp_search`, `mcp_load`, `mcp_tools`,
 *     `mcp_task` and `mcp_read` are always present; a server's own schemas
 *     appear after a search and disappear again under the configured cap;
 *   - Skills over MCP: servers that declare `io.modelcontextprotocol/skills`
 *     contribute skill entries to `ctx.skills`, loaded on demand;
 *   - Tasks over MCP: a task handle becomes a harness background job, so
 *     `job_output` and `job_kill` work on long server-side work;
 *   - Elicitation: form and URL requests become harness user questions;
 *   - server instructions are kept with the catalog instead of costing prompt
 *     space on every step.
 */
import { readConfig } from './src/config.js'
import { McpHub } from './src/hub.js'
import { registerMetaTools } from './src/meta-tools.js'
import { registerSkillProviders } from './src/skills.js'

export const name = 'mcp-pro'

/** The prompt paragraph that tells the model how the catalog is exposed. */
function promptText (config) {
  const names = config.servers.map(server => `\`${server.serverName}\``).join(', ')
  return [
    '### MCP servers (search-first)',
    `This deployment connects MCP servers without publishing every tool schema: ${names}.`,
    `Before using an MCP capability, call \`${config.searchToolName}\` with a short description of the task; ` +
      'the matching tools become callable in your next step, so call them directly instead of searching again.',
    `\`${config.statusToolName}\` lists the servers and already loaded tools; \`${config.loadToolName}\` loads an exact ` +
      `tool name; \`${config.taskToolName}\` inspects a task handle; \`${config.readToolName}\` reads an MCP resource.`,
    'Long-running MCP tools may return a task: it runs as a background job when jobs are available.',
  ].join('\n')
}

/** Mount the plugin; every connection and tool registration is effect-scoped. */
export function apply (ctx, rawConfig) {
  const config = readConfig(rawConfig)
  if (config.servers.length === 0) {
    ctx.logger?.warn?.('mcp-pro: no servers configured; the meta tools will report an empty catalog')
  }
  const hub = new McpHub(ctx, config)

  ctx.effect(() => {
    void hub.start()
    return () => { void hub.dispose() }
  }, 'mcp-pro: server connections')

  if (config.servers.length > 0) {
    ctx.inject(['tools'], toolsCtx => {
      // The hub registers searched schemas later; hand it the same registry the
      // meta tools use so it never touches `ctx.tools` through an uninjected proxy.
      hub.tools = toolsCtx.tools
      registerMetaTools(toolsCtx, hub, config)
    })
  }

  const skillDisposers = registerSkillProviders(ctx, hub, config)
  if (skillDisposers.length > 0) {
    ctx.effect(() => () => {
      for (const dispose of skillDisposers) {
        try {
          dispose()
        } catch {
          // Disposal failures must not mask plugin teardown.
        }
      }
    }, 'mcp-pro: skill providers')
  }

  if (config.promptSection && config.servers.length > 0) {
    ctx.effect(() => {
      const systemPrompt = typeof ctx.get === 'function' ? ctx.get('systemPrompt') : undefined
      if (systemPrompt === undefined) return () => {}
      return systemPrompt.section({ name: 'mcp-pro', order: 26000, text: promptText(config) })
    }, 'mcp-pro: prompt section')
  }
}
