/**
 * Carries the calling agent from a tool execution into the protocol callbacks.
 *
 * The MCP connection is shared, but an elicitation belongs to whoever started
 * the call. AsyncLocalStorage keeps that association without threading an agent
 * argument through every protocol layer.
 */
import { AsyncLocalStorage } from 'node:async_hooks'

const storage = new AsyncLocalStorage()

/** Run work with `agent` visible to elicitation handlers. */
export function runWithAgent (agent, fn) {
  if (agent === undefined) return fn()
  return storage.run({ agent }, fn)
}

/** The agent owning the current call, if any. */
export function currentAgent () {
  return storage.getStore()?.agent
}
