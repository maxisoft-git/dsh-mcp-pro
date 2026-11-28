# Security audit — dsh-mcp-pro

**Version audited:** 0.1.0 · **Date:** 2026-11-28 · **Reviewed by:** the read-only
`security-audit` agent preset in DeepSeek Harness.

**Method:** static review of the Host code, config parsing, the transport layer and the SDK
code paths it drives, followed by `test/protocol.mjs` and `test/hub.mjs` and a throwaway
harness that exercised each fix. DSH itself and third-party MCP servers are out of scope.

## Data flow

With the shipped `servers: []` row the plugin connects to nothing and registers no meta tools at
all — rows are what create them. Once at least one row is configured:

- **stdio** rows spawn a local child (`node …/server.js`) with the environment minus
  `*KEY|PASSWORD|SECRET|TOKEN|PASS|CRED|AUTH|COOKIE|SESSION|DATABASE_URL|SSH_AUTH_SOCK|NODE_OPTIONS|KUBECONFIG*`
  and `DSH_*`, plus whatever the row's `env` names, and speak JSON-RPC over stdin/stdout.
- **streamable-http** rows POST/GET to the row's `url` with the row's headers (normally a bearer
  token); redirects are refused and `http:` is refused unless the row sets `allowInsecure: true`.
- Tool arguments and resource URIs come from the model. Server-controlled text (tool
  descriptions, instructions, results, skills, errors) enters the model context.

Disabled by clearing `servers`, removing a row, uninstalling the bundle, or per server with
`tools/skills/tasks/elicitation/promptSection: false`.

## Findings and fixes

| id | severity | problem | fix |
|---|---|---|---|
| M-1 | medium | The HTTP transport followed redirects with `requestInit.headers`, so a 30x to another host replayed headers that `fetch` does not strip (`X-Api-Key`, `CF-Access-Client-Secret`, …); plain `http:` was accepted. | A `fetch` wrapper refuses redirects, refuses non-`https:` unless the row sets `allowInsecure: true`, and strips `user:pass` from the URL. |
| M-2 | medium | `mcp_read` forwarded any model-supplied URI to `resources/read` — with a filesystem MCP server that is arbitrary local file read on model request. | The hub caches `resources/list` and `resources/templates/list` per server (RFC 6570 matching, refreshed on miss) and refuses a URI the server did not advertise; the tool description says so. |
| M-3 | low | `scrubEnv` dropped only `KEY/PASSWORD/SECRET/TOKEN` and `DSH_*`, letting `DB_PASS`, `SSH_AUTH_SOCK`, `NODE_OPTIONS`, `KUBECONFIG` and similar through. | The deny pattern is widened; the function documents that scrubbing is best-effort and a stdio server keeps the user's filesystem rights. |
| M-4 | low | `stderr: 'pipe'` with no consumer: a server logging more than ~80 KB blocked on `write(2)` and stopped answering. | The transport's stderr is drained into `debug('mcp-stderr', …)` with a bounded prefix, per server. |
| M-5 | low | No response-size cap on the HTTP transport. | A streaming counter aborts a body or SSE stream past 16 MiB with a clear error. |
| M-6 | low | Server-controlled text reaches the model unfiltered and that was undocumented. | Documented in `cordis.patch.yml`: MCP server output is untrusted text. |
| M-7 | info | The documented `!!js` + env example invites secrets into a trusted config row. | The row now carries a comment that it is trusted code. |

## Verified guarantees

- No shell: the SDK spawns `spawn(command, args, { shell: false })` from a config-only argv; the plugin never imports `node:child_process`.
- No model input reaches a command line, environment, cwd, URL or header — those come from the row.
- No dynamic code: no `eval`, `new Function`, `node:vm` or `require(input)`.
- No filesystem access at all: the only `node:` imports are `crypto` and `async_hooks`.
- Every output is bounded: tool text 30 000 chars, resource reads 40 000, instructions 240, skill descriptions 500, job output 20 000 bytes, MRTR rounds 10, loaded-schema cache LRU-evicted.
- Elicitation never auto-accepts: a missing answerer yields `decline`, unknown input requests are declined.
- Least privilege: only `tools` is injected; `systemPrompt`, `skills`, `jobs`, `userQuestions` are optional lookups.

## Residual risk

MCP servers are third-party code running with your rights (stdio) or receiving your data (http):
install only servers you trust, and treat everything they return as untrusted text. `mcp_read`
is strict about `resources/list`: a server that ships skills but does not advertise resources
will refuse `mcp_read` for its `SKILL.md` — the error names the failed listing. A redirect is a
hard error by design; correct the URL instead of relying on a redirect chain.
