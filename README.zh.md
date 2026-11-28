# MCP Pro

[English](README.md) · [Русский](README.ru.md) · [简体中文](README.zh.md)

[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE) [![DSH >= 0.2.2-rc.1](https://img.shields.io/badge/DSH-%3E%3D0.2.2--rc.1-blue.svg)](package.json)

面向 DeepSeek Harness 的 MCP 客户端：在真正需要之前，服务器的工具 schema 不进入提示词。插件加入一行 `mcp-pro`；凡是挂载该行的会话，工具列表里都有五个元工具（`mcp_search`、`mcp_load`、`mcp_tools`、`mcp_task`、`mcp_read`），而服务器自己的工具只在搜索或显式加载之后才出现。它没有自己的页面、面板、命令或设置界面，也不提供 MCP prompts、MCP Apps、资源订阅和 OAuth 流程。

## 新增内容

| 行 | 效果 |
| --- | --- |
| `mcp-pro`（插件行） | 挂载 MCP 客户端。`servers` 为空时不建立任何连接，也不注册任何工具。 |
| `mcp_search` | 按任务描述加载匹配的 schema；下一步即可调用这些工具。 |
| `mcp_load` | 按精确名称加载（`server/tool`、`mcp__server__tool`，或只由一个服务器提供的裸名）。 |
| `mcp_tools` | 列出已配置的服务器、连接状态、工具数量、本会话已加载的工具和服务器说明。 |
| `mcp_task` | 读取、等待或取消 MCP 任务句柄。 |
| `mcp_read` | 按服务器已公告的 URI 读取一个 MCP 资源。 |
| `mcp__<server>__<tool>` | 搜索或加载后注册的服务器工具，带有自己的 schema。 |
| 服务器技能 | 声明 `io.modelcontextprotocol/skills` 的服务器会把条目加入 DSH 技能目录；模型按需加载。 |
| MCP 任务 | 挂载 jobs 服务时，任务句柄变成 DSH 后台任务；否则由 `mcp_task` 轮询。 |
| Elicitation | 服务器的问题出现在聊天里的提问卡片；URL 模式的请求会显示链接和主机，并等待确认。 |

## 安装

需要 DSH 0.2.2-rc.1 或更新版本。

**在 DSH 中。** 打开 **Plugins → Add plugin**，安装标识写 `github:maxisoft-git/dsh-mcp-pro`。插件管理器会为整个 profile 安装；新会话即可使用。

**从 checkout 安装。** 先 `git clone https://github.com/maxisoft-git/dsh-mcp-pro.git`，再用 **Plugins → Add plugin** 安装该绝对目录。

安装后的行带有 `servers: []`，因此不会连接任何东西，也不会注册任何元工具。请至少在该行的 `config` 中加入一个服务器（见「配置」）。

## 使用

只有配置了至少一个服务器，元工具才会存在。修改该行后请开始新会话。

1. 列出服务器：

   ```json
   mcp_tools {}
   ```

   ```text
   example — ready; 3 tools, 0 loaded
     instructions: Example server. Start with list_items.
     catalog: list_items, build_report, delete_item
   ```

2. 调用服务器工具前先搜索：

   ```json
   mcp_search { "query": "list items", "limit": 3 }
   ```

   ```text
   Loaded 1 tool for "list items" — call them directly in your next step:
   mcp__example__list_items — Lists items with their ids and titles.
   ```

   被加载的工具已经带自己的 schema 出现在工具列表里；直接调用它，不要重复搜索。

3. 按公开名称调用：

   ```json
   mcp__example__list_items {}
   ```

4. 加载已知名称的工具：

   ```json
   mcp_load { "names": ["example/build_report"] }
   ```

   ```text
   Loaded: mcp__example__build_report
   ```

5. 读取资源：

   ```json
   mcp_read { "server": "example", "uri": "docs://handbook/intro.md" }
   ```

   `mcp_read` 只接受服务器在 `resources/list` 中公告、或匹配其资源模板的 URI；其他 URI 一律拒绝。

6. 查看返回任务的长时间调用：

   ```json
   mcp_task { "server": "example", "taskId": "task-7f3a", "wait_ms": 30000 }
   ```

   如果已挂载 DSH 的 jobs 服务，调用结果里已经给出后台任务 id：用 `job_output` 读取，用 `job_kill` 停止。

7. 服务器技能无需额外步骤：它们出现在会话的技能目录里，模型用技能工具加载。技能的其他文件是该服务器上的 MCP 资源。

8. Elicitation 以聊天中的普通提问出现。表单字段会变成选择或文本问题；URL 模式的请求会给出主机、显示链接，并请你在完成后确认。没有用户提问服务时，服务器会收到 `decline`。

## 配置

该行是 `mcp-pro`，`config` 块位于 profile 的 patch 中（`$DSH_HOME/profiles/<profile>/cordis.patch.yml`）；下面所有键都存放在那里。

| 键 | 默认值 | 含义 | 存放位置 |
| --- | --- | --- | --- |
| `servers` | `[]` | 要连接的服务器。为空：不连接，也没有元工具。 | `mcp-pro` 行的 `config` |
| `servers[].serverName` | 必填 | `mcp__<server>__<tool>` 的命名空间；`[A-Za-z0-9_-]{1,32}`，不可重复。 | 同上 |
| `servers[].transport` | `stdio` | `stdio` 或 `streamable-http`。 | 同上 |
| `servers[].command` | `stdio` 必填 | 要启动的可执行文件。 | 同上 |
| `servers[].args` | `[]` | 传给命令的参数。 | 同上 |
| `servers[].env` | 无 | 子进程的额外环境变量。 | 同上 |
| `servers[].cwd` | DSH 工作目录 | 子进程的工作目录。 | 同上 |
| `servers[].url` | `streamable-http` 必填 | 端点 URL。 | 同上 |
| `servers[].headers` | 无 | 请求头，例如授权令牌。 | 同上 |
| `servers[].allowInsecure` | `false` | `streamable-http` 的 URL 必须使用 `https://`；`true` 允许明文 `http://` URL。 | 同上 |
| `servers[].mode` | `search` | `search` 让 schema 不进入提示词；`always` 在服务器连接时发布 `alwaysTools` 中的名称。 | 同上 |
| `servers[].alwaysTools` | `[]` | `mode: always` 时连接后即发布的工具名。 | 同上 |
| `servers[].maxLoaded` | 不设单服务器上限 | 该服务器已加载 schema 的上限；最久未用的先被移除。 | 同上 |
| `servers[].toolCallTimeoutMs` | `requestTimeoutMs`（60000） | 单次 `tools/call` 的超时。 | 同上 |
| `servers[].skills` | `true` | 在技能目录中列出该服务器的技能。 | 同上 |
| `servers[].tasks` | `true` | 把任务句柄桥接为后台任务。 | 同上 |
| `servers[].elicitation` | `true` | 允许服务器向用户提问。 | 同上 |
| `maxResults` | `8` | 一次 `mcp_search` 加载的工具数；其 `limit` 参数最多到 20。 | 同上 |
| `maxLoadedTotal` | `24` | 所有服务器合计已加载的 schema 数；最久未用的先被移除。 | 同上 |
| `requestTimeoutMs` | `60000` | 默认请求超时；连接握手最多用 15 秒。 | 同上 |
| `promptSection` | `true` | 加入说明搜索优先工作流的提示词段落。 | 同上 |
| `searchToolName`、`loadToolName`、`statusToolName`、`taskToolName`、`readToolName` | `mcp_search`、`mcp_load`、`mcp_tools`、`mcp_task`、`mcp_read` | 重命名元工具，例如避免与另一个 MCP 客户端重名。 | 同上 |

```yaml
- id: mcp-pro
  name: 'dsh-mcp-pro'
  config:
    servers:
      - serverName: example
        transport: stdio
        command: node
        args: ['/Users/me/MCP/example-mcp/dist/index.js']
        cwd: !!js process.cwd()
        toolCallTimeoutMs: 120000
      - serverName: docs
        transport: streamable-http
        url: https://mcp.example.com/mcp
        headers:
          Authorization: !!js '`Bearer ${process.env.DOCS_TOKEN ?? ""}`'
    maxResults: 8
    maxLoadedTotal: 24
```

stdio 服务器继承 DSH 进程的环境变量，但名称中含 `KEY`、`PASSWORD`、`PASS`、`SECRET`、`TOKEN`、`CRED`、`AUTH`、`COOKIE`、`SESSION`、`DATABASE_URL`、`SSH_AUTH_SOCK`、`NODE_OPTIONS`、`KUBECONFIG` 的变量和以 `DSH_` 开头的名称会被丢弃；`env` 在其上追加。清理只是尽力而为：子进程仍以你的文件系统权限运行。

## 数据与网络

- **HTTP 服务器。** 每个 `streamable-http` 条目，插件都只向配置的 `url` 发送 JSON-RPC 请求，附带配置的 `headers`，时机是该行激活时以及需要连接时。服务器会看到你调用的工具名和参数、你读取的资源 URI、你查看的任务 id，以及你对 elicitation 的回答。
- **stdio 服务器是子进程。** 每个 `stdio` 条目，插件把 `command` 和 `args` 作为 DSH 的子进程运行：它以你的用户权限运行，环境变量如上所述，并在连接期间保持存活。DSH 不对它做沙箱隔离。
- **服务器输出会进入模型上下文。** 工具说明和 schema、调用结果、资源、技能文件和服务器说明都是第三方文本；模型通过本插件调用或读取的一切都会进入对话，并在下一步发送给已配置的模型提供方。过长文本会被截断（单次调用结果 30000 字符，单次资源读取 40000 字符）。
- **MCP 服务器是第三方代码。** stdio 服务器能做到你的用户账号能做的一切；HTTP 服务器由他人运营，并会收到你的请求头。只配置你信任的服务器。
- **HTTP 请求受保护。** 传输层拒绝 3xx 响应而不是跟随（跟随重定向会把配置的请求头重放到另一个主机），拒绝明文 `http://` URL，除非该服务器设置 `allowInsecure: true`，丢弃嵌入 URL 的凭据，并在响应体超过 16 MiB 时中止。
- **资源白名单。** `mcp_read` 拒绝服务器未在 `resources/list` 公告、也不匹配任何资源模板的 URI；未命中时会重新拉取一次列表再拒绝，列表缓存 30 秒。
- **其他数据不出机器。** 插件没有遥测，没有自己的服务，除配置的服务器外不发起任何网络请求。
- **如何关闭。** `servers: []` 移除所有连接和所有元工具。删除某个服务器会关闭它的子进程并注销它的工具。`skills: false`、`tasks: false`、`elicitation: false` 可对单个服务器关闭某个扩展；`promptSection: false` 去掉提示词段落。
- **磁盘上。** 插件不写任何文件。配置是 profile patch 里的那一行；MCP 任务的输出保存在 DSH 的 jobs 服务里，而不是本插件里。

## 安全

完整记录见 [SECURITY.md](SECURITY.md) 和 [SECURITY-AUDIT.md](SECURITY-AUDIT.md)；漏洞请通过 [GitHub Security Advisories](https://github.com/maxisoft-git/dsh-mcp-pro/security/advisories/new) 报告。

- stdio MCP 服务器是以你的权限执行的任意代码。像安装其他程序一样只安装可信服务器。
- 服务器文本不可信。工具说明、调用结果和技能文件可能包含针对模型的指令；隐藏指令应作为发现上报，而不是当作任务执行。
- 尽量不要把令牌写进提交到仓库的 YAML：用对环境的 `!!js` 表达式引用，如上例。子进程环境会丢弃常见凭据名（以及 `DSH_*`），但清理只是尽力而为：服务器能看到你传给它的内容，也能读取你的用户可读的内容，HTTP 服务器能看到所有配置的头。
- 需要机密或支付的 elicitation 应使用 URL 模式：值在服务器自己的页面上输入，绝不进入聊天卡片。
- `mcp_read` 的白名单和拒绝跟随重定向限制了异常服务器能拉进会话的内容，但并不能让服务器变得可信。

## 环境要求

- DSH 0.2.2-rc.1 或更新版本；插件的 Host 进程使用 DSH 自带的 Node.js（22.19.0 或更新版本）。
- 至少一个 MCP 服务器。现代 `2026-07-28` 服务器直接使用；`2025-11-25` 服务器通过旧版握手支持。
- 可选：elicitation 需要 `@deepseek-ai/dsh-tool-ask-user`（否则服务器收到 `decline`）；任务作为后台任务需要 `@deepseek-ai/dsh-jobs` 和 `@deepseek-ai/dsh-tool-jobs`（否则用 `mcp_task` 轮询）。
- 不需要外部工具，也没有构建步骤：该包只有一个运行时依赖 `@modelcontextprotocol/client`。

## 开发

```sh
npm install
npm test        # node test/protocol.mjs && node test/hub.mjs
npm run verify  # node scripts/verify-bundle.mjs
```

`test/protocol.mjs` 用插件自己的客户端驱动 `test/fake-server.mjs` 里的假服务器（现代发现、工具调用、任务、多轮 elicitation、技能扩展）；`test/hub.mjs` 覆盖搜索优先加载、任务到后台任务的桥接、elicitation、技能提供方和释放。两者都在离线环境运行。

结构：`index.js` 是 Host 入口；`src/` 存放配置解析、连接与 hub、元工具、搜索、渲染、技能和 elicitation；`cordis.patch.yml` 是 bundle 的 patch；`locale/` 存放 `meta.title` 和 `meta.description`；`docs/` 存放更详细的协议与设计说明。

## 许可证

MIT © 2026 maxisoft-git
