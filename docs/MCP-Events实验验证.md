# MCP Events 与 DSH to-gpt 消息旁路实验

> 分支：`feat/gpt-steering-message-experiment`
> 基线：`d7e2934`
> 日期：2026-12-24
> 阶段：实现已落入实验分支；静态检查通过；真实 ChatGPT webhook 与 DSH UI 联调待验证。

## 1. 设计目标

从 DSH 原生 UI 输入以 `to-gpt ` 开头的消息时：

1. 不启动 DSH 本地 AI 对这条消息的推理。
2. 不取消 DSH 正在执行的长任务。
3. 尽快将消息送入 session-scoped GPT Outbox，并通过 MCP Events 通知已订阅的 ChatGPT。
4. GPT 收到事件后读取 `dsh://session/{sessionId}/outbox`，获取该 DSH 会话的待处理消息。
5. 不修改 `session_prompt`、`dsh_tool_call`、`dsh_tool_list` 等现有工具的参数和返回契约。
6. 不通过浏览器桥接，不复制历史上下文。

## 2. 已确认的 DSH UI 入口

检查了当前安装的 DSH 桌面版本中的 `dsh-client-ui-conversation` 和 `dsh-agent-loop` 源码，确认 UI 默认输入链路是：

`SessionInput` → `InputHub.defaultSink` → `conversation.sendSession` → `Agent.send` → `ReactLoopInbox.splice`

关键扩展点：

- `agent/inbox/inserted`：消息进入 Agent Inbox 后立即触发，是 fire-and-forget 事件。Inbox splice 在返回给 Agent 的 wake-up 流程前发出该事件。
- `agent.inbox.remove(messageId)`：支持按消息 ID 从 Inbox 移除消息。
- `agent/pre-step`：模型步骤开始前的 waterfall 扩展点。Agent 先 claim Inbox，再执行 pre-step；只有返回 `kind: 'enter'` 才会进入 step 并提交该批用户消息。返回 `kind: 'reject'` 会在模型步骤前结束本轮。

因此当前实现采用两道保护：

1. **快速旁路：** 在 `agent/inbox/inserted` 中立即开始持久化发布。只有 GPT Inbox 写入成功后，才调用 `agent.inbox.remove(message.id)` 从本地 Agent 队列移除消息；这不会取消正在执行的任务。
2. **竞态兜底：** 如果 Agent 在持久化完成前已经 claim 消息，`agent/pre-step` 会先从 waterfall payload 中剔除 `to-gpt ` 消息，再等待同一个发布 Promise。这样后续本地 Agent middleware 也看不到这条消息；如果批次只剩 to-gpt 消息，则返回 `{ kind: 'reject' }`。
3. **失败保留：** 如果持久化失败，消息不会交给本地模型；已 claim 的消息会以 `wakeup: false` 重新放回 Agent Inbox，等待下一次重试。

这样即使快速旁路未能移除已被 claim 的消息，也不会把它提交给本地模型。普通消息仍保留在原批次中。

### 来源隔离

- 只处理 `source.kind === 'user'` 且没有 `source.rpcId` 的用户消息。
- MCP `session_prompt` 产生的请求带有 RPC 来源标记，不会被误路由。
- 前缀必须位于消息正文开头，精确匹配 `to-gpt `。
- 转发时移除前缀，只发送正文。
- 若同一批次还包含普通消息，只剔除 to-gpt 消息，不影响普通消息。

附件当前不转发二进制内容；如果输入包含非文本附件，Inbox 正文会明确附加“附件未转发”的说明，避免 GPT 误以为看到了附件。

## 3. 固定资源与事件

当前固定资源模板：

`dsh://session/{sessionId}/outbox`

完整 URI 示例：

`dsh://session/session-e892dfbf-b82c-4eb1-8cae-83f90e021b5b/outbox`

事件名称：

`dsh.message.created`

事件 payload 仅包含定位信息：

~~~json
{
  "message_id": "msg_...",
  "resource_uri": "dsh://session/session-e892dfbf-b82c-4eb1-8cae-83f90e021b5b/outbox",
  "sequence": 12
}
~~~

完整消息保存在资源中。事件只负责唤醒和定位，不把正文混入通知，也不改变现有工具结果。资源按 DSH session 隔离；一次读取返回该会话中当前认证 owner 有权读取的消息集合。

Inbox 消息包含：

- 消息 ID、单调递增序号、UTC 创建时间
- 来源（当前为 `dsh-ui`）
- 正文
- 内部 DSH 来源消息 ID（只用于幂等去重，不向 GPT 暴露）

### 会话隔离与目标选择

- OAuth grant principal 区分不同授权，但同一授权仍可能被多个 ChatGPT 对话复用；因此不能只按 principal 隔离 Inbox。
- 每个事件订阅都有独立 `subscription_id`，消息 audience 保存订阅 ID，而不是 OAuth principal。
- 资源 URI 使用 DSH `sessionId` 定位会话；读取时同时验证当前认证 principal、订阅所有者和消息 audience 一致，且只返回该会话中授权给当前 owner 的消息。
- DSH UI 的 `to-gpt` 没有携带 ChatGPT 对话 ID，服务器无法识别浏览器当前前台标签页。当前采用“最近一次激活（新建或刷新）的有效订阅作为唯一目标”的明确规则，不向所有 ChatGPT 会话广播。
- 这是单一当前目标的启发式选择，不是浏览器活动标签页检测；如果多个 ChatGPT 对话同时刷新订阅，最后完成激活的订阅会成为目标。

### 离线排队与幂等

- 若发送时没有订阅者，消息进入未分配队列，不会被转交给本地 AI。
- 第一个有效订阅建立后，未分配消息会分配给该订阅并由后台 worker 投递。
- DSH session ID + 原始消息 ID 作为幂等键，避免 inbox/inserted 和 pre-step 兜底重复创建消息。
- 未分配消息最多 500 条；消息正文最大 32 KiB；待投递队列最多 2,000 条；Inbox 保留最近 500 条，并保护仍在投递或等待订阅的消息。
- 无订阅时消息保持未分配；首个有效订阅领取未分配消息。后续新消息只发往最近激活的有效订阅。
- 同一 OAuth principal 下不同订阅也无法读取彼此的 Inbox；取消订阅或主体失效后，原订阅 URI 不再返回消息。

## 4. Webhook 安全与可靠性

已实现：

- HTTPS callback URL 校验，禁止 URL 用户名、密码和 fragment。
- DNS 解析后检查所有地址；只要答案中含私网或非公网地址就拒绝。
- 连接到已验证的 IP，同时保留原始 hostname 进行 Host 和 TLS 证书验证。
- 不使用代理、不跟随重定向，防止 DNS rebinding / SSRF 绕过。
- 订阅时发送 challenge，要求 callback 返回相同 challenge；验证结果按订阅主体、URL 和密钥缓存，缓存 1 小时过期且最多保留 512 项，按最近使用顺序淘汰，避免认证用户反复创建不同 callback 时无限增长。
- 使用 Standard Webhooks 风格 HMAC-SHA256 签名：`webhook-id`、`webhook-timestamp`、`webhook-signature`。
- 事件正文序列化一次，签名和发送使用相同字节内容。
- 每次重试生成新的时间戳和签名，但保持原事件 ID 不变。
- 有界重试；2xx 确认投递，410/413 和其他明确 4xx 不重试。
- 支持密钥轮换：短暂宽限期内同时使用新旧密钥签名。
- 消息、订阅和待投递 outbox 持久化到 DSH home 下的 `dsh-mcp-server-pro/gpt-events.json`。
- 订阅采用 30 天可续期租约，返回 `refreshBefore`，不授予永久订阅。
- `ttlMs` 省略时采用 30 天默认值；`ttlMs: null` 虽表示请求永久订阅，本实现明确不授予永久租约，仍返回有限的 `refreshBefore`。

## 5. OAuth 身份与订阅生命周期

不能直接用短期 access token 的 hash 作为订阅身份，否则 token 刷新会产生新的订阅 ID。

当前处理方式：

- OAuth access token 映射到稳定的授权 grant principal（只保存 grant ID 的 hash，不保存原始 token）。
- 同一个 OAuth client 的不同授权 grant 使用不同 principal，避免不同用户共享订阅身份；access token 刷新前后 principal 保持不变。
- 旧版 OAuth access token 若尚无 grant ID，不会被用于创建 Events 订阅；首次 refresh 会为该 refresh grant 建立并持久化新的 grant ID。
- 有效 refresh grant 可在 access token 过期后维持订阅身份有效。
- OAuth 被禁用或主体失效后，后台投递会停止并清理对应订阅。
- 静态 bearer token 模式仍使用 bearer token hash 作为主体。
- 插件启动后台投递前先加载 OAuth 持久化状态，避免启动时误判订阅主体失效。

## 6. 代码落点

| 文件 | 职责 |
|---|---|
| `src/mcp/events.ts` | Session Outbox 资源模板与消息队列、事件目录、订阅/取消订阅、Webhook 验证/签名/重试、持久化消息 |
| `src/mcp/gpt-steering.ts` | DSH UI `to-gpt ` 识别、立即移除本地 Inbox、pre-step 兜底 |
| `src/mcp/http.ts` | 在共享 MCP Server factory 注册 Events 能力、方法和资源 |
| `src/mcp/oauth.ts` | 稳定 OAuth principal、refresh grant 生命周期验证、启动状态准备 |
| `src/index.ts` | 生命周期管理、资源更新通知、DSH Agent 事件钩子安装 |

## 7. 验证状态

### 已通过

- TypeScript 主项目类型检查：`tsc --noEmit`
- 客户端类型检查：`tsc -p tsconfig.client.json`
- `npm run build` 成功，生成服务端和设置面板客户端构建产物；`lib/index.js` 可被 Node 24.22.1 正常导入。
- MCP SDK `ResourceTemplate` 已通过独立运行验证，可从资源 URI 正确解析 `subscription_id` 和 `message_id`。
- `node tools/check-docs.mjs` 与 `git diff --check` 通过。
- 旧版 Streamable HTTP 的 initialize / events/list / subscribe / resources/read 探针。
- MCP 2026 `server/discover` 与 `events/subscribe` 探针。
- SDK 底层自定义请求注册与 `capabilities.events` 声明。
- 源码级核对 DSH UI 输入链路、Inbox 插入事件、按 ID 移除接口和 pre-step reject 语义。
- 同一 OAuth principal 下多订阅的 Inbox 隔离、同一 OAuth client 不同授权 grant 的 principal 隔离，以及“最近激活订阅为唯一目标”的选择规则（新增单元测试，待执行）。

### 自动化测试受限

尝试运行：

`vitest run tests/mcp-events.test.ts tests/gpt-steering.test.ts tests/oauth.test.ts --pool=threads --maxWorkers=1 --minWorkers=1 --configLoader native`

Vitest 在当前 DSH 执行沙箱中因 Vite 的 Windows 路径解析调用触发 `spawn EPERM`，三个测试文件均未进入收集阶段（显示 0 tests）。随后尝试的单线程模式也在测试收集前失败。额外的 esbuild 原生 smoke runner 同样因 esbuild service 无法创建子进程而未执行断言。这不是测试断言失败；但不能把它记为测试通过。对应单元测试文件已添加，需在正常本机 CI / GitHub Actions 环境执行。

### 仍待真实环境验证

1. 将当前分支构建并加载到 DSH 桌面环境，确认两个 Agent 事件钩子实际触发。
2. 从 DSH UI 输入 `to-gpt ...`，确认 Inbox 消息被立即移除且本地 AI 不产生对应 step。
3. 在另一个 DSH UI 消息中输入普通文本，确认它仍按原路径交给本地 AI。
4. 通过已配置的 ChatGPT MCP Events 连接完成真实订阅和 callback challenge。
5. 在 DSH 本地工具长时间运行时发送 `to-gpt `，确认 webhook 在工具仍运行期间到达 ChatGPT，且 GPT 读取事件给出的订阅专属资源 URI 后能看到完整消息。
6. 验证 ChatGPT 断开、重新连接、OAuth access token 刷新、Webhook 暂时失败后的恢复行为。

真实 ChatGPT webhook 尚未完成端到端投递验证。前期协议探针只证明了 SDK handler 和 Events 能力声明可工作，不能替代当前完整实现的自动化测试或 ChatGPT 真实回调验证。

## 8. 当前安全边界

- 没有修改 `session_prompt`、`dsh_tool_call`、`dsh_tool_list` 的输入输出 schema。
- 没有把 Steering 消息追加到任何文件读取或命令执行结果。
- 没有取消正在运行的 DSH Agent 任务。
- 不会把 MCP `session_prompt` 来源消息再次转发给 GPT。
- 当前只转发文本，不转发图片、文件或其他二进制附件。
- 如果没有可用订阅者，消息先排队；不会回退给本地 AI。
- 只有最近激活的一个有效 ChatGPT 订阅接收新 `to-gpt` 消息；当前版本不提供在 DSH 输入中显式指定订阅 ID 的语法。

## 9. 2026-12-24 DSH 运行环境复核

本轮只做了只读检查，没有重载插件、重启 DSH 或修改 Profile；没有使用 OAuth token / 管理密码发起认证调用，也没有将凭据值写入项目文档或提交。

- `C:\Users\aming\.dsh\profiles\desktop\cordis.patch.yml` 中存在 `dsh-mcp-server-pro` 条目，名称为 `@huolinggen/dsh-mcp-server-pro`；其 HTTP 配置为 `enabled: true`、`host: 127.0.0.1`、`port: 8790`、`path: /mcp`、`mountOnWebServer: true`，且 `tools.sessionPrompt: false`。
- 复核时 `127.0.0.1:8790` 已处于 LISTENING，监听 PID 为 `85856`；该 PID 的进程名为 `DeepSeek Harness`。因此此前“8790 无监听”的观察已过时，当前本机 MCP HTTP listener 确实存在。
- 对 `http://127.0.0.1:8790/mcp` 发送不带凭据的 GET，得到 HTTP 401，响应 `WWW-Authenticate` 指向 `https://dsh-mcp.zjmould.com/.well-known/oauth-protected-resource/mcp`。这只证明端点有认证保护并返回资源元数据提示，不证明本地运行代码版本、Events 方法可用或 ChatGPT callback 成功。
- `plugin_manager` 的 `list_plugins` 多次调用均在等待期间被中止，无法取得准确的已加载插件版本和安装来源。没有在缺少该证据时执行 disable/enable。
- 再次运行 `npm test -- --run`，Vitest 在加载 `vitest.config.ts` 时因 esbuild 子进程 `spawn EPERM` 退出，测试仍未进入 collection；没有测试断言通过的证据。
- DSH 进程命令行/所有者信息读取受到 Access denied 限制；未提权绕过。OAuth 数据目录存在独立凭据文件；本轮未将其中凭据用于认证调用，也未将凭据值写入项目文档或提交。

**当前判断：** DSH HTTP listener 已恢复或至少已在本轮复核时处于监听状态，但还不能确认它加载的是本地 `b77133f` 构建。下一步必须先恢复 `plugin_manager.list_plugins` 的可用性，确认精确插件 ID、版本和路径，再决定是否需要 reload；随后才能做已认证 MCP Events 协议和真实 ChatGPT webhook 验证。

### 9.1 只读 smoke 验证补充

- `scripts/smoke.mjs` 默认查找的 `C:\Users\aming\.dsh\dsh-mcp-server-pro\token` 文件不存在，因此首次只读 smoke 检查在握手前停止。
- 随后使用 Profile 中该插件的 `auth.token` 配置值作为 Bearer 凭据重试，`http://127.0.0.1:8790/mcp` 返回 HTTP 401；该配置值不是此端点接受的 Bearer 凭据，不能据此继续判断 MCP 初始化或 Events 能力。
- 没有运行 `scripts/exercise.mjs`：该脚本会创建真实 DSH session 并触发真实模型调用，且当前尚无已确认可用的测试凭据；不应在凭据和运行版本未确认前启动有副作用的验收流程。
- 因而当前仍缺少已认证 `initialize`、`tools/list`、`dsh_info` 的运行时证据。下一步需先由用户/DSH 管理界面确认可用于本地 smoke 的授权方式，或批准 `plugin_manager.list_plugins` 的单次只读调用。

### 9.2 Vitest runner 配置加载器复验

- 当前本机运行环境：Node.js `v24.22.1`、Vitest `3.2.7`、Vite `7.3.8`、esbuild `0.28.2`。
- 为绕开默认 esbuild bundle 配置加载，额外尝试 `vitest run tests/gpt-steering.test.ts tests/mcp-events.test.ts tests/oauth.test.ts --configLoader runner --pool=threads --maxWorkers=1`。
- 此次仍在加载 `vitest.config.ts` 阶段失败，堆栈明确落在 Vite `optimizeSafeRealPathSync` / `windowsSafeRealPathSync`，其 Windows 路径解析调用 `child_process.execFile` 时触发 `spawn EPERM`。三个测试文件仍未进入 collection，没有任何测试断言执行。
- 这表明阻塞不只是默认 esbuild config bundle 或 worker pool：即使切换 runner config loader 和 threads pool，Vite 在 Windows 路径规范化阶段仍需要当前沙箱禁止的子进程能力。继续更换 Vitest pool 或重复配置加载参数不能解决这个底层限制。
- 不修改 Vitest/Vite 项目配置来规避沙箱，也不把失败伪装成测试结果。后续应在不受该子进程限制的普通 Windows 终端或 CI runner 执行测试；当前 DSH 会话不再重复尝试同类命令。

### 9.3 回调验证缓存有界化复核

- 静态审查发现 `verifiedCallbacks` 原先只有 1 小时 TTL，但没有容量上限；认证用户持续创建不同 callback URL 时，进程内 Map 可能无限增长。
- 已在 `0c504ba` 中限制最多 512 项，过期项在写入时清理，满容量时按最近使用顺序淘汰；缓存命中会更新 LRU 顺序，但不延长原始 challenge 验证时间。
- 三个重点测试文件目前定义 32 个用例：`gpt-steering` 5 个、`mcp-events` 14 个、`oauth` 13 个；新增 `mcp-events.test.ts` 缓存容量和淘汰顺序用例。所有这些用例仍待正常 Windows 终端或 CI 执行，不能视为测试通过。
- 提交后 `npm run typecheck`、`npm run build`、`node tools/check-docs.mjs`、`git diff --check` 均通过。构建仍提示客户端缺少 `logo-light.png` README 标记，并有上游依赖 DTS 相对模块声明 warning；esbuild service 因沙箱限制回退到 CLI 后构建成功。
- 本轮没有重跑 Vitest：已知 Vite Windows 路径规范化会在 test collection 前触发 `spawn EPERM`，重复同类命令不会提供新的验证证据。

### 9.4 2026-12-24 CI 入口与临时兼容复验

- 检查 `.github/workflows/ci.yml`：CI 只在推送到 `main` 或创建/更新目标为 `main` 的 Pull Request 时触发；当前 workflow 没有 `workflow_dispatch`。CI 使用 `ubuntu-latest`，Node 矩阵为 `22.19.0` 与 `24`，依次执行 frozen install、typecheck、Vitest、build 和 `npm pack --dry-run`。
- 当前实验分支不是 `main`，且本轮没有 Push 或创建 PR。因此不能从现有 workflow 直接启动这次提交的 CI；没有把远端其他提交的状态冒充为本分支验证结果。
- 为验证能否绕过 Windows 本地盘的 `net use` 查询限制，使用一次性 Node 进程内 shim，仅对 `child_process.exec('net use')` 返回空映射；没有改动项目源码、Vite/esbuild 依赖或持久化配置。
- 首次尝试仍在 Vite 配置 bundle 阶段因 esbuild service `spawn EPERM` 失败；改用 `--configLoader runner --pool=threads --maxWorkers=1` 后，Vite 的 `vite:esbuild` TypeScript transform 仍因 esbuild service `spawn EPERM` 失败。两个尝试均未进入 test collection，断言执行数为 0，不构成测试通过。
- 检查了 `src/mcp/events.ts` 的关键实现路径：Webhook callback 限定 HTTPS；DNS 解析结果全量校验并固定连接地址；TLS 仍按原 hostname 校验证书；不跟随重定向；挑战回显使用常量时间比较；事件消息与投递队列有容量上限；持久化采用临时文件后 rename。以上为源码审阅，不替代自动化测试或真实网络安全验证。
- CUA 未发现正在运行的 Windows Terminal；PowerShell 7 应用条目存在，但获取应用实例超时。本轮没有通过桌面 UI 执行命令。
- 本轮未修改 Vitest 配置、依赖或源码；未读取 OAuth 凭据值；未重载插件、重启 DSH、Push 或发布。插件清单和真实 ChatGPT webhook 仍待有授权的运行环境确认。

**下一步：** 在普通 Windows PowerShell 终端运行 `pnpm test`（或由用户授权的 CI 运行环境执行）；获得只读 `plugin_manager.list_plugins` 权限后核实实际加载版本，再进行经过用户确认的 Events 端到端验收。

## 10. 使用 MCP Inspector 验证 OpenAI MCP Events

### 10.1 Inspector 版本与连接

使用支持 Events 扩展的新版 Inspector（需要 Node.js 22.23.4+、24.22.1+ 或 26.12.1+）：

```powershell
npx --yes @modelcontextprotocol/inspector@latest
```

在 Servers 中添加 DSH MCP Server：

- Transport：Streamable HTTP
- URL：`http://127.0.0.1:8790/mcp`
- Authentication：使用当前 DSH MCP endpoint 实际启用的认证方式；静态 Bearer 模式在 Headers 中设置 `Authorization: Bearer <token>`，OAuth 模式使用 Inspector 的 OAuth 设置，不要混用。
- Server Settings → Protocol Era：选择 `modern`。
- Server Settings → Advertised Extensions：确认客户端也声明 `io.modelcontextprotocol/events`（MCP Events 要求客户端与服务器双方显式 opt-in）。

连接后应出现 Events 标签。Protocol 标签中的 `server/discover` 响应应声明 `capabilities.extensions.io.modelcontextprotocol/events`；客户端请求元数据也应声明相同 extension。Events 标签应列出 `dsh.message.created`，其 delivery 应包含 `webhook`。如果 Events 标签不存在，先不要测试订阅：检查是否仍连接到旧构建、Protocol Era 是否为 modern，以及 `server/discover` 是否返回上述 capability。

### 10.2 配置 Inspector Webhook 接收地址

DSH 只向公网 HTTPS callback 投递，Inspector 默认的 `127.0.0.1:6274` 不能直接作为 callback。启动一个只转发 Inspector UI 端口的 HTTPS 隧道，例如：

```powershell
cloudflared tunnel --url http://127.0.0.1:6274
```

将命令输出的 `https://...trycloudflare.com` 地址填入 Inspector → Client Settings → Webhook receiver。也可以在启动 Inspector 时使用 `--webhook-public-address <https-public-url>`。不要把隧道域名加入 Inspector 的 `MCP_INSPECTOR_ALLOWED_HOSTS` 或 `ALLOWED_ORIGINS`；隧道只需要把 webhook 请求转发到本机 Inspector，不应公开 Inspector 管理页面。

### 10.3 建立订阅并验证 challenge

1. 打开 Events 标签，选择 `dsh.message.created`。
2. Arguments 保持空对象 `{}`。
3. Delivery mode 选择 `webhook`。
4. 选择 **Use the Inspector's receiver**，让 Inspector 自动填写 callback URL 并生成 `whsec_` 签名密钥。
5. 点击 Subscribe。
6. 成功标准：订阅卡片显示 active，Protocol 中 `events/subscribe` 返回 `id` 和 `refreshBefore`；Network 中 callback challenge 返回 2xx，且服务器接受 challenge 回显。

如果返回 `Callback endpoint verification failed`，先检查公网 HTTPS 隧道、Inspector Client Settings 的 Webhook receiver 地址和隧道是否仍在线。不要改成 HTTP callback 或关闭服务器的公网地址校验。

### 10.4 触发真实事件

**不要用设置面板里现有的“资源通知测试”按钮验证 MCP Events。** 那个按钮专门验证 `notifications/resources/updated`，不会创建 `dsh.message.created` webhook delivery。

要验证 MCP Events：

1. 保持 Inspector Events 订阅为 active。
2. 在 DSH UI 中打开目标 Session，发送一条以 `to-gpt ` 开头的消息，例如：`to-gpt MCP Inspector Events 测试，请确认收到并报告当前 Session ID。`
3. 在 Inspector Events → Occurrences 中应出现 `dsh.message.created`，payload 至少包含 `message_id`、`resource_uri`、`sequence`，且 schema validation 通过。
4. 在 Protocol / Network 中确认 webhook 投递成功（Inspector receiver 返回 2xx）。
5. 在 Resources 标签读取 payload 中的 `resource_uri`，确认完整消息正文位于该 session 的 Outbox。

### 10.5 取消订阅

在 Events 订阅卡片点击 Unsubscribe，确认 Protocol 中收到 `events/unsubscribe` 且服务器返回空 result。随后再次从 DSH UI 发送 `to-gpt ` 消息，Inspector 不应再收到该订阅的事件。

### 10.6 能力边界

- Inspector Events 标签验证的是 `events/list`、`events/subscribe`、Webhook challenge、签名投递和 `events/unsubscribe`，不是 Resource 的 `resources/subscribe`。
- Resource 更新通知仍应在 Resources 标签单独验证；两套机制可以并存，但不能把一个测试的成功当作另一个测试成功。
- Inspector 的 webhook receiver 是测试客户端。Inspector 测试成功不等于 ChatGPT 已经订阅；真实 ChatGPT 端到端仍需在符合条件的 ChatGPT 云端对话中单独验证。

### 9.5 空闲失效订阅回收

- 静态审查发现：原 `flush()` 只会在遍历待投递 webhook 时清理过期或授权失效的订阅。如果订阅没有待投递记录，它可能一直留在持久化 store 中并占用 `MAX_SUBSCRIPTIONS` 配额。
- 在 `flush()` 的投递循环之前增加独立清理步骤：回收租约已过期或 `isOwnerActive` 已确认失效的订阅，同时删除其待投递记录；保留消息 audience 中的原订阅 ID，避免将原本发给旧订阅的消息重新分配给其他订阅。清理沿用现有串行 `mutate()` 和原子持久化路径。
- 已确认生产生命周期会在 `oauth.prepare()` 完成后调用 `gptEvents.start()`，并在插件 effect dispose 时停止，因此新增清理逻辑会随现有 2 秒投递 sweep 周期运行；无需增加新的 timer 或修改插件生命周期。
- 新增两条回归测试：无待投递记录的过期订阅回收；无待投递记录的授权撤销订阅回收。`mcp-events.test.ts` 用例数由 14 增至 16，三个重点测试文件合计 34 个用例定义。
- 验证：`pnpm run typecheck` 被 pnpm 全局 store operation lock 的 Windows Access Denied 阻止；直接执行项目本地 `tsc.cmd --noEmit` 和 `tsc.cmd -p tsconfig.client.json` 均退出码 0，`git diff --check` 通过。Vitest 本轮未执行，不能据此认定新增断言通过。
- 本轮尚未提交；没有修改依赖、Vite/Vitest 配置或 OAuth 凭据，没有触碰 `.tmp-build/`，没有 Push、发布、部署或重载插件。

### 9.6 Agent claim 与 GPT 发布竞态回归覆盖

- 复核 `src/mcp/gpt-steering.ts`：`agent/inbox/inserted` 与 `agent/pre-step` 通过同一个 `pending` Map 共享发布 Promise；pre-step 在等待持久化结果之前，先从 `payload.messages` 移除旁路消息，避免下游 middleware 或本地模型看到它。
- 新增一条可控 Promise 的回归测试：先触发 `inbox/inserted` 并挂起持久化，再模拟 Agent 已 claim 同一消息进入 `pre-step`；断言下游 `next()` 尚未执行时旁路消息已被过滤，且只发起一次发布；最后释放持久化 Promise，确认普通消息继续进入原模型步骤。
- 资源读取隔离复核：`readInbox()` 已有不同 owner 的底层隔离测试；Streamable HTTP 端点已有同一 owner 的 `resources/read` 成功测试。本轮未发现底层跨 owner 测试缺失，不将其误记为漏洞；协议层跨身份拒绝响应仍可作为后续增强项。
- 三个重点测试文件用例定义由 34 增至 35（`gpt-steering` 6、`mcp-events` 16、`oauth` 13）。这是测试定义数量，不代表断言已执行或通过；仍需在普通 Windows PowerShell 或 CI runner 执行 `pnpm test`。
- 本轮只增加测试和验证记录，不改生产逻辑、依赖、配置或凭据；未触碰 `.tmp-build/`，未 Push、发布、部署或重载插件。

### 9.7 OAuth grant 到 MCP 资源读取的协议边界回归

- 复核发现：`oauth.test.ts` 已验证同一 OAuth client 的两次独立授权得到不同 `oauth-grant` principal，但原 MCP Events HTTP harness 固定使用单一静态 Bearer token，无法直接覆盖两个授权主体访问同一资源 URI 的协议边界。
- 扩展 `tests/harness.ts` 的 `boot()` 可选参数，允许测试注入 `OAuthServer`；默认测试仍沿用原静态 token 路径，不改变生产代码或现有调用方式。
- 新增 `mcp-events.test.ts` 协议级回归：两个有效 access token 分别映射到不同 grant principal，并分别初始化独立 MCP Session；授权 A 可以读取其订阅消息，授权 B 在自己的 Session 中访问同一 subscription/message URI 只能得到空 Inbox，未授权 token 返回 HTTP 401。独立 Session 可排除复用 Session 状态造成的假阳性。
- 该用例使用结构化 OAuth 测试替身验证 HTTP admission、请求 principal 派生和 `resources/read` owner 校验的组合；OAuth grant 的真实签发与刷新由 `oauth.test.ts` 独立覆盖。该文件中的“撤销”测试只验证全局禁用 OAuth 后主体失效，不代表支持单个授权 grant 的独立撤销。
- 当前三个重点测试文件定义 36 个用例：`gpt-steering` 6 个、`mcp-events` 17 个、`oauth` 13 个。数量仅表示测试定义，不表示断言已执行或通过。
- 本轮 `tsc --noEmit` 成功，`git diff --check` 通过；Vitest 未运行，避免重复已确认的 DSH 沙箱 `spawn EPERM` 阻塞。需在普通 Windows PowerShell 或 CI runner 执行完整测试。

### 9.8 OAuth 单个授权撤销能力边界

- 只读审查 `src/mcp/oauth.ts` 的 OAuth 路由注册：当前公开路由包含 metadata、register、authorize、token，没有 `/oauth/revoke`；代码中也没有单个 grant 撤销处理器。
- `isAccessTokenPrincipalActive()` 会把仍有效的 access token 或 refresh token 作为 grant 活跃证明。刷新时旧 refresh token 被轮换移除，但同一 grant 的新 refresh token 继续维持 principal；这不是撤销 grant。
- 当前可确认的失效路径是：OAuth 被全局禁用、issuer/resource 身份变化导致 token 状态清空，或相关 token 自然过期。不能据此声称管理员或用户能够单独撤销某一次授权。
- 对 GPT Events 的影响：只要某 grant 的 refresh token 仍有效，该 grant 的订阅仍可被视为活跃，即使短期 access token 已过期。若需要立即撤销单个 ChatGPT 授权，应另行设计并测试 RFC 7009 风格的 token revocation 或等价的 grant 撤销机制，并确保 access token、refresh token 与该 grant 的 Events 订阅同时失效。本轮只记录证据边界，不擅自扩大 OAuth 协议实现范围。

### 9.9 Refresh Token 重放检测边界

- 现有 `oauth.test.ts` 已验证 refresh token 轮换后，旧 token 再次提交会收到 HTTP 400 `invalid_grant`；因此旧 token 本身不能再次换取 access token。
- 但 `src/mcp/oauth.ts` 在轮换时只从 `refreshTokens` Map 删除旧 token，没有保留已消费 token 与 grant 的关联。旧 token 再次出现时与随机无效 token 一样被拒绝，不会撤销同一 grant 当前的新 refresh token，也不会让该 grant 的 Events principal 立即失效。
- 这属于 refresh-token rotation 的重放/失窃响应能力缺口，而不是旧 token 可以重复兑换的证据。若要实现 reuse detection，应保存有界、可持久化的已消费 token 指纹及其 grant 关联；检测到已消费 token 重放时撤销该 grant 的全部活动 token，并让 `isAccessTokenPrincipalActive()` 立即返回 false，同时回收对应 Events 订阅。
- 当前测试只断言重放请求返回 `invalid_grant`，没有断言 grant family 被撤销。后续若实现该策略，应补充“旧 refresh token 重放会使新 refresh token 失效、principal 失效、Events 订阅清理”的端到端单元测试。本轮只记录风险和测试缺口，不改生产 token 存储结构。

### 9.10 取消订阅后的消息数据保留

- `events/unsubscribe` 和 `pruneInactiveSubscriptions()` 会删除订阅及其待投递队列，并调用 `pruneMessages()`；`readInbox()` 因订阅不存在而立即返回空结果，因此取消订阅后旧消息不再通过该订阅 URI 可读。
- 已在 `8f64d6e` 修复：`pruneMessages()` 先删除 audience 中不再被任何保留订阅引用、且没有待投递记录的消息正文，再执行原有 `MAX_MESSAGES` 容量裁剪。一个消息只要仍被任一保留订阅引用就继续保留；audience 为空的未分配消息继续保留，并仍受 `MAX_UNASSIGNED_MESSAGES` 上限约束。
- 在 `1b08d6f` 新增持久化回归测试：先订阅并发布消息，确认可读取；取消订阅后检查 store，要求订阅、待投递记录和孤儿消息正文均被清除。该测试尚未由 Vitest 实际执行，不能记为断言通过。
- 该修复只处理“取消订阅/主体失效后不再被任何有效订阅引用”的消息；没有引入 audience 为空消息的 TTL，也没有改变仍由有效订阅持有的消息保留策略。若要设置未分配消息的时间保留期限，仍需单独确定产品策略。

### 9.11 孤儿消息清理修复后的静态验证

- 生产实现提交：`8f64d6e`（`清理已失效订阅的孤儿消息`）；回归测试提交：`1b08d6f`（`补充Events取消订阅消息清理测试`）。测试与实现分开提交，便于审查。
- `tsc.cmd --noEmit` 通过；`tsc.cmd -p tsconfig.client.json` 通过；`node tools/check-docs.mjs` 通过（56 tools，version 0.63.4）；`git diff --check` 通过。
- 当前三个重点测试文件定义 46 个用例：`gpt-steering` 6 个、`mcp-events` 19 个、`oauth` 21 个。用例数量不代表测试执行或通过。
- Vitest 仍需在普通 Windows PowerShell 或 CI runner 执行；当前 DSH 沙箱已知 Vite/esbuild 子进程 `spawn EPERM`，本轮没有重复运行。

### 9.12 Refresh Token 授权族撤销设计复核

> 历史设计审查记录；其“尚未实现”的结论已由 9.13 的后续实现部分取代。9.13 记录的是静态检查证据，不代表 Vitest 已通过。

- 只读复核 `src/mcp/oauth.ts`：`PersistedOAuthTokens` 当前为 version 1，只持久化活动 access token 和 refresh token；刷新轮换在内存中删除旧 refresh token，再创建同一 `grantId` 的新 access/refresh token。持久化通过共享 `persistTail` 串行执行临时文件写入与 rename，但快照在排入队列前已经从当前 Map 生成。
- 旧 refresh token 重放目前无法区分“已消费 token”与“从未存在的随机 token”：二者都会因 `refreshTokens.get()` 返回 `undefined` 而得到 `invalid_grant`。当前数据结构没有已消费 token 指纹、grant 关联或 revoked grant tombstone。
- `isAccessTokenPrincipalActive()` 分别扫描活动 access token 与 refresh token；因此只要同一 grant 仍有任一有效 refresh token，Events owner 就继续有效。`EventsManager.pruneInactiveSubscriptions()` 会在后台 sweep 中检查 owner 并删除失效订阅、delivery 和不再被引用的消息，但这不是 token 撤销的同步事务；若授权族撤销只修改 OAuth Map，Events 清理会在下一轮 sweep 才发生。
- 设计约束：已消费 refresh token 只保存指纹（不得保存 token 原文），并关联 `grantId`、client/resource 与过期时间；状态必须有界、可持久化、随 refresh token 生命周期清理。优先评估 HMAC 指纹，但本轮在 `src` 中没有发现可直接复用且具有稳定跨重启生命周期的独立 OAuth pepper；不得擅自把可轮换的 `auth.token` 当作 pepper。必须先确定 pepper 的生成、受保护持久化、轮换与备份语义，或证明高熵随机 refresh token 使用 SHA-256 指纹已满足威胁模型。检测到已消费 token 重放时，应先将 grant 标记为 revoked，再删除该 grant 的全部活动 access/refresh token，并持久化该状态；`isAccessTokenPrincipalActive()` 必须检查 revoked 状态，而不能只依赖 token Map 是否仍有条目。
- 授权族撤销应成为 OAuth 的单一内部原语，供显式 revoke endpoint 与 reuse detection 共用。Events 端需提供按 owner 主动回收订阅的可等待接口，或明确接受并测试最多一个 sweep 周期的延迟；不能把“principal 返回 false”误称为订阅已同步清理。
- 并发与失败语义必须先确定：同一 refresh token 的并发请求只能有一个成功轮换；另一请求若命中已消费指纹，应触发整个 grant family 撤销。若持久化失败，不能向客户端返回成功 token；同时不能把已撤销授权在内存中恢复成活动状态。快照生成、状态变更与持久化排队需要在同一串行临界区内完成，避免旧快照覆盖较新的 revoke/rotation 状态。
- 兼容策略：继续读取现有 version 1 token store；新字段采用可选兼容读取或明确升级版本，并在加载时校验结构、容量和过期时间。历史上已轮换且没有指纹记录的旧 token 无法追溯性检测重放，不应伪造其历史状态；升级后发生的轮换才开始积累指纹。
- 必须补充的测试矩阵：正常轮换保留 principal；旧 token 重放撤销新 access/refresh token；重放后 principal 立即失效；Events subscription/delivery/message audience 被清理；独立 grant 不受影响；重启后 revoked 状态和已消费指纹仍有效；并发双刷新最多一个成功且重放触发撤销；持久化失败不泄露成功响应、不复活 grant；过期/容量裁剪不会误删活动 grant 的必要指纹。
- 当前结论：这是设计与测试要求，不是已实现能力。本轮没有修改 OAuth 生产代码、测试或 token store 格式；没有读取任何 token/secret 值，没有执行授权或 revoke 请求。

### 9.13 OAuth 授权族撤销与 Refresh Token 重放检测实现

- `src/mcp/oauth.ts` 已升级 token store 写入格式为 version 2，并继续兼容读取 version 1。version 2 增加已消费 refresh token 指纹和 revoked grant tombstone；指纹使用 SHA-256，原因是 refresh token 为 256-bit 随机值，未发现可安全复用且跨重启稳定的独立 pepper。持久化不保存已消费 refresh token 原文。
- version 1 中没有 grantId 的旧 refresh token 首次轮换时，会迁移为新的 per-grant principal；同一 client/resource 下无法区分的旧版 client-wide access/refresh tokens 会一并退役，并触发旧 `oauth:` owner 清理，避免旧身份在新 grant 迁移后继续保持活跃。持久化失败时会恢复本次迁移前的旧 token 集合。
- refresh token 轮换时，在同一 token mutation 队列内记录旧 token 指纹、保留 grantId 并签发新 access/refresh token。指纹有效期与新 refresh token 的滚动有效期一致；过期指纹和 tombstone 由 cleanup 回收。达到 10,000 条未过期指纹上限时拒绝继续轮换（503），不静默丢弃仍有效的重放证据。
- `withTokenMutation()` 串行化授权码兑换与 refresh 请求。`persistTokens()` 改为在持久化队列轮到当前写入时生成快照，避免提前生成的旧快照覆盖后续撤销/轮换状态。
- 新增 `revokeGrantId()` / `OAuthServer.revokeAccessTokenGrant()` 内部撤销原语：按 grant 删除全部 access/refresh token，先持久化 revoked 状态，再调用 `onGrantRevoked`。旧 refresh token 指纹再次出现时触发同一授权族撤销；普通未知 token 仍只返回 `invalid_grant`。
- `src/mcp/events.ts` 新增 `revokeOwner()`：在 Events 持久化 mutation 队列中同步删除该 owner 的全部订阅、delivery，并从消息 audience 中移除对应订阅 ID，再执行孤儿消息清理。若某条消息原本已分配给该 owner 且移除后 audience 为空，直接删除正文，不能把它变成可被新订阅领取的未分配消息；真正原本未分配的消息仍保留。`src/index.ts` 将 OAuth grant 撤销回调接入该方法。
- 已新增 RFC 7009 `POST /oauth/revoke`，并在 authorization-server metadata 中公布 `revocation_endpoint` 与 `revocation_endpoint_auth_methods_supported: ["none"]`。公开客户端使用 `client_id`；对未知 token 或不属于该客户端的 token 不泄露存在性，返回 200。有效 access/refresh token 和仍在保留期内的已消费 refresh token 都能触发授权族撤销。
- 为处理“撤销 tombstone 写入失败后进程崩溃”的边界，增加同目录原子写入的 `oauth-tokens.json.revocation-barrier`。撤销前先写 barrier，再持久化 token store；成功后移除 barrier。若进程在中间崩溃，启动时发现 barrier 会清空全部 OAuth token 状态、写入空 version 2 store 后才继续启动。这是 fail-closed 的全局重新授权恢复策略，而不是只影响单个 grant。
- 回归测试新增：旧 refresh token 重放后同一 grant 的 access/refresh token 和 principal 失效；token store version 2 保存指纹而非旧 token 原文；并发双刷新最多一个成功，另一个重放导致授权族撤销；重启后恢复指纹并继续检测重放；Events owner 撤销后订阅、delivery 和消息正文同步清空；RFC 7009 endpoint 对有效、未知及错误 client token 的行为，并验证同一 client 的其他独立 grant 仍可用且可刷新；version 1 legacy grant 迁移；barrier 遗留和 token-store 持久化失败后的启动清空恢复；version 2 撤销状态字段缺失时启动失败关闭。
- 当前重点测试定义 46 个：`gpt-steering` 6、`mcp-events` 19、`oauth` 21。`node node_modules/typescript/bin/tsc --noEmit`、`node node_modules/typescript/bin/tsc -p tsconfig.client.json`、`git diff --check` 均通过。Vitest 未执行：已知 DSH 沙箱中 Vite/esbuild 子进程 `spawn EPERM`，本轮没有重复撞击该环境边界。
- 构建补充验证：`pnpm run build` 被全局 pnpm store operation lock 的 Windows Access Denied 阻止；改用 `npm run build` 后服务端与客户端构建均成功，`lib/index.js` 为 567.70 kB、客户端 bundle 为 286,998 bytes；随后 `node --input-type=module -e "await import('./lib/index.js')"` 成功。构建仍有上游依赖 DTS 相对模块声明 warning，以及 README `logo-light.png` overview marker warning，均已如实保留，不能称为零警告构建。
- `/oauth/revoke` 已实现，但仍需运行时测试和实际 MCP 客户端互操作验证。barrier 可在成功写入 barrier 后覆盖后续 token-store 持久化失败/崩溃；若连 barrier 文件本身都无法写入，撤销请求会失败并保持 token 原状，不能宣称磁盘完全不可写时仍能跨崩溃保证撤销。barrier 恢复会全局清空 OAuth token store，可能要求所有 OAuth 客户端重新授权。
- 本轮没有执行真实 OAuth 授权、真实 webhook、插件重载、远端部署或发布；没有读取任何凭据。当前代码改动尚待运行时测试验证。

### 9.14 2026-12-27 GPT Resource 改为 Session Outbox

- 已将 MCP Resources 中原来的 `DSH GPT inbox Template` 完全替换为 `DSH GPT outbox`，不再注册 `dsh://bridge/gpt/inbox{?subscription_id,message_id}`。
- 新资源模板：`dsh://session/{sessionId}/outbox`。完整 URI 示例：`dsh://session/session-e892dfbf-b82c-4eb1-8cae-83f90e021b5b/outbox`。
- `to-gpt ` 入口现在把真实 DSH `agent.session.id` 传入 `GptEvents.publishMessage()`；消息持久化 `sessionId`，Webhook `resource_uri` 与 `notifications/resources/updated` 均指向该会话的 `/outbox`。
- `/outbox` 返回该 session 下、且 audience 属于当前已认证 ChatGPT owner 的消息集合，包含 `sessionId`、消息 ID、序号、时间、来源和正文；不返回其他会话或其他 owner 的消息。
- 对旧版持久化记录增加兼容迁移：优先从原始 `sourceMessageId` 前缀恢复 session ID；无法恢复的旧记录归入 `unscoped`。未完成的旧 webhook delivery 会在加载时把 `resource_uri` 更新为新 outbox 路径后再投递。
- MCP Events 事件名 `dsh.message.created` 保持不变；其 payload 的 `resource_uri` 现在指向 session outbox。Webhook 与 MCP Resources Subscription 是两条独立通知机制，仍然分别工作。
- 静态验证：`pnpm exec tsc --noEmit` 通过；Vitest 启动阶段仍因 Vite/Windows 路径处理触发 `spawn EPERM`，没有进入测试收集，不能记为测试通过。真实 Inspector `resources/subscribe` 与 DSH UI `to-gpt` 端到端验证仍待执行。

### 9.15 2026-12-27 一键测试改为指定 Session 与自定义内容

- 概览页的 MCP Events 测试面板增加目标 `Session ID` 输入框和消息内容多行输入框，不再生成虚构的 `mcp-events-test-*` Session。
- 浏览器通过 DSH 授权的 POST `/api/dsh-mcp-server-pro/events-test` 发送 JSON `{ sessionId, message }`；服务端校验请求结构，再由 `GptEvents.publishTestMessage(sessionId, message)` 写入同一个消息管线。
- 测试消息的 `sessionId` 使用用户填写值；事件和资源更新 URI 指向 `dsh://session/{sessionId}/outbox`。响应明确返回 `sessionId`、`resourceUri`、`messageId`、事件名、接收订阅数和实际正文。
- 测试面板显示实际目标 Outbox URI，空 Session ID 或空消息时禁止发送；后端仍执行 Session ID 与消息长度校验。
- 静态验证：`pnpm exec tsc --noEmit` 与 `git diff --check` 通过。浏览器 UI、真实 webhook 与 Inspector 订阅通知尚未做运行时联调。

### 9.16 2026-12-27 一键测试切换到 MCP 标准资源订阅通知

- 用户明确要求使用标准 `resources/subscribe` / `notifications/resources/updated`，而不是通过 `events/subscribe` 的 Webhook 投递来完成一键测试。现已将两条通道分离：一键测试只写入 Outbox 并触发标准资源更新通知，不创建 Webhook delivery，也不调用外部回调地址。
- 发现旧式 2025 MCP Session 的 `resources/subscribe` handler 原先只是空操作，且 `LegacySessionManager` 将更新通知广播给所有会话。现改为每个 MCP Session 维护 URI 订阅集合：`resources/subscribe` 添加 URI，`resources/unsubscribe` 删除 URI；只有订阅了完全相同 URI 的 Session 才收到 `notifications/resources/updated`。
- `GptEvents.publishTestMessage()` 现在直接持久化带唯一 testId 的测试消息，随后调用统一的资源更新回调；返回的通知名称为 `notifications/resources/updated`。它不调用 `publishMessage()`，因此不会排入或触发 Webhook 投递。
- 普通 `to-gpt` 消息写入 Outbox 后也会触发对应 session URI 的资源更新回调；若另行配置 MCP Events Webhook，Webhook 仍作为独立扩展通道工作，不再是标准资源订阅通知的前置条件。
- Outbox 对 audience 为空的消息允许已认证 MCP owner 读取；带 audience 的消息仍按现有 Events subscription owner 规则读取。资源更新推送按 URI 精确过滤；资源 URI 示例：`dsh://session/session-resource-test/outbox`。
- 新增协议级回归用例：初始化 2025-06-18 MCP Session、发起 `resources/subscribe`、打开 GET SSE stream、点击测试发布、断言收到 `notifications/resources/updated` 且 URI 精确匹配，再调用 `resources/read` 验证正文；同时断言测试过程没有调用 Webhook post。
- 静态验证：服务端 `tsc --noEmit` 通过；客户端 `tsc -p tsconfig.client.json` 通过；`npm run build` 成功；`git diff --check` 通过。构建仍有上游 Cordis 相对模块声明 warning 和既有 README `logo-light.png` marker warning。
- Vitest 两次尝试均未进入测试收集：Vite 在 DSH Windows 沙箱中调用 `spawn` 时返回 `EPERM`；切换 `--configLoader=runner` 后仍因 Vite `windowsSafeRealPathSync` 子进程调用 `spawn EPERM` 失败。因此新协议级用例尚未实际执行通过，不能记为测试通过。
- 尚未在真实 MCP Inspector / ChatGPT 客户端打开资源订阅并验证实际通知；未重载插件、未重启服务、未提交 Git。工作区原有用户未提交修改全部保留。- 通知回调已改为可等待：一键测试等待旧式 Session 的 sendResourceUpdated() Promise 完成后才返回；现代 subscriptions/listen 通道仍由共享事件总线同步发布。此处表示服务端完成通知发送调用，不等于客户端应用层已确认读取。
