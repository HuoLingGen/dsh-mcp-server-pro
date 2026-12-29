# 第三方审计报告：dsh-mcp-server-pro

- 审计日期：2026-12-29
- 审计版本：`v0.70.2`
- 基线提交：`1c3fd2e`
- 工作目录：`L:\\2software\\9dev-tools\\dsh-aming-pro\\dsh-mcp-server-pro`
- 审计身份：独立第三方代码与运行环境审计
- 审计范围：MCP 工具注册、DSH 服务适配、认证/OAuth、会话所有权、审批、安全边界、文件/命令执行、事件推送、构建与测试

## 1. 总体结论

**结论：项目已经具备较完整的 MCP-to-DSH 适配能力，但尚不能仅凭当前证据认定为“全面可靠、可安全托管远程不受信任客户端”的成熟平台。**

当前版本不是简单的工具转发器：它具有服务能力探测、动态配置、会话生命周期管理、文件与 shell seam、Agent 工具 allow-list、OAuth 2.1/PKCE、人工审批队列、事件推送、工作树、任务调度、成本/Token 统计等多个层次。架构方向总体合理，特别是将 DSH sandbox/permission pipeline 作为执行边界、对 Agent 工具采用 allow-list、对 OAuth refresh token 做轮换与重放检测、对会话所有权采用 fail-closed 处理。

但项目有三个需要优先管理的风险：

1. **审批覆盖面容易被误解**：`approval.guardMutations` 原先没有拦截后台命令启动工具 `shell_start`。该工具可以启动任意受 DSH shell 权限约束的命令，因此能绕开使用者对“写操作需要人工确认”的直觉预期。已补上审批门；补充测试配置启用 shell 能力后，回归测试已通过。
2. **默认权限配置偏向兼容性而非最小权限**：默认 `session.scope=all`、`approval.guardMutations=false`，并开放 shell 与 Agent tools。对完全可信、仅本机使用的管理员场景可以接受；如果把 bearer token 交给远程服务或第三方客户端，权限面过宽。
3. **验证闭环已完成本地阶段**：最新一次 `pnpm typecheck`、全量 `pnpm test`、`pnpm build`、文档一致性检查和 `git diff --check` 均通过；仍缺真实 ChatGPT 多网页与部署实例日志验证，因此线上兼容性结论仍未闭环。

**风险评级（本轮判断）**：整体中等；在 bearer token 被共享给不完全可信客户端、且保持 `session.scope=all` 与 shell/Agent 工具开放的部署方式下，风险升为高。

## 2. 审计基线与验证事实

### 已验证

- Git 初始状态干净：`main` 与 `origin/main` 同步，HEAD 为 `1c3fd2e`，标签 `v0.70.2`。
- 仓库具备 `src/`、`tests/`、`docs/`、`scripts/` 等结构；本轮枚举到 30 个 TypeScript 源文件、51 个测试 TypeScript 文件。
- `pnpm typecheck` 成功，包含 Node/服务端与客户端两个 TypeScript 目标。
- `git diff --check` 成功。
- `pnpm test` 未能进入 Vitest 测试发现阶段：Vite 加载 `vitest.config.ts` 时，esbuild 启动子进程报 `Error: spawn EPERM`。这是当前执行环境的进程创建限制证据，不是测试断言失败，也不能据此判定源代码有错。
- 当前 DSH MCP profile 报告版本 `0.70.2`，53 项端点工具可用；但 `session_prompt` 因 profile 配置 `tools.sessionPrompt=false` 被关闭，`session_search`、`subagent_tree`、成本计量服务也不可用。该项属于当前部署能力，不等同于仓库默认实现缺陷。
- 新审计会话已创建并归组到该工作目录；会话标题为 `dsh-mcp-server-pro`。

### 未验证

- Vitest 全量/单测运行、端到端 MCP 客户端兼容性、真实 DSH 不同版本矩阵、OAuth 外部客户端全流程、远程网络部署安全、并发多实例压力、长时间事件推送与后台任务可靠性。
- 当前 profile 不能通过 `session_prompt` 让新会话自主完成多轮任务；本轮由外部审计者逐项调用只读/执行工具完成检查。

## 3. 主要发现

### F-01：后台 shell 启动不受人工变更审批门约束

- 严重性：**中**
- 类型：安全策略一致性 / 能力缺口
- 证据位置：`src/mcp/tools.ts`，`shell_run` 注册处调用 `confirmMutation`；原 `shell_start` 注册处没有调用。设置说明原先只列出 `file_write/file_edit/file_delete/file_move/shell_run`。
- 影响：开启 `approval.guardMutations` 的用户会看到同步 shell 命令和文件变更需要人工确认，但后台 shell 作业可以直接启动。后台命令具备同一 DSH shell sandbox 与权限范围，因此可以执行写入、删除、构建脚本等操作。此行为与“所有写操作由 MCP 客户端确认”的宽泛理解不一致。
- 本轮处理：已在 `shell_start` 执行前增加 `confirmMutation('shell_start', undefined)`；新增 `mcp-endpoint.test.ts` 回归用例，验证审批前不启动、批准后才启动；同步更新配置注释、中英文设置提示与详细 README。
- 验证状态：类型检查通过；新增测试因 Vitest 启动阶段 `spawn EPERM` 尚未执行。
- 后续建议：在具备正常子进程权限的环境运行该测试，并补充拒绝/超时两种路径。明确 `shell_kill` 是停止已有作业的控制动作，不等同于写文件；若产品希望所有破坏性动作均审批，再单独纳入策略。

### F-02：默认权限组合不是最小权限配置

- 严重性：**部署相关，高影响**
- 证据位置：`src/defaults.ts`：`DEFAULT_TOOLS.shell=true`、`agentTools=true`；`DEFAULT_SESSION.scope='all'`；`DEFAULT_APPROVAL.guardMutations=false`。
- 影响：持有 bearer token 的客户端，在对应工具组启用且 DSH 服务允许的情况下，可以触达该 DSH 实例的全部会话，并调用文件、shell 与 allow-list 内的 Agent 工具。它不是绕过 DSH sandbox 的漏洞，但 token 持有人所获得的权限面较大。
- 判断：默认值显然偏向“本机管理员便利与向后兼容”，不是面向不可信远程客户端的安全基线。
- 决策：保留当前本机管理员便利默认值，不因抽象的最小权限原则而关闭现有能力。远程/共享 token 部署可按具体威胁模型主动设 `session.scope=owned`、开启 `approval.guardMutations`，按需关闭 `tools.shell` 或缩小 `agentTools.allow`；这些是可选部署策略，不是要求所有用户接受的默认限制。

### F-03：支持 URL 查询参数传递 bearer token（保留的兼容能力）

- 严重性：**低到中（部署与日志配置相关，不是认证绕过）**
- 证据位置：`src/mcp/http.ts:310-316, 838`；`src/mcp/token.ts:174-185`；事件 owner 也从查询参数读取 token：`src/mcp/events.ts:846-852`。
- 影响：`?token=` 便于不能设置 Authorization header 的客户端连接，但 URL 可能进入代理访问日志、浏览器历史、监控追踪、复制链接记录等位置，增加凭据泄露面。
- 判断：这是明确的本机管理员便利与向后兼容设计，不是认证绕过。不得因为一般性的 URL 凭据风险而移除能力或默认关闭；尤其不能把“更严格”自动等同于“更正确”。
- 处理：继续同时支持 `Authorization: Bearer` 和 `?token=`，不新增默认禁用开关。能设置请求头的客户端可优先使用 header；必须使用 query 的客户端继续可用。部署者应控制反向代理访问日志、浏览器历史与 URL 分享范围，且服务端不得把完整查询串写入日志。

### F-04：会话所有权记录依赖本地持久文件，写入失败会降级为进程内所有权

- 严重性：**中低**
- 证据位置：`src/dsh/ownership.ts:41-50, 66-76`；`src/dsh/driver.ts:1245-1260`。
- 影响：所有权文件不可写时，`session_create` 不会失败，但 ownership 只在当前进程有效；重启后 `session.scope=owned` 会 fail-closed 地隐藏该端点先前创建的会话。安全性方向正确，但可用性/可恢复性会下降。
- 另一个待验证点：临时文件名固定为 `owned.json.tmp`，多实例并发写同一 DSH_HOME 时可能发生竞争。当前没有并发复现实证，列为待压测风险，不作为已确认缺陷。
- 建议：把持久化失败以可观测的健康状态或创建结果字段返回；并发压力测试后再决定是否改为唯一临时文件名与原子替换方案。

### F-05：当前部署的自主会话能力被配置关闭

- 严重性：**能力阻断（当前 profile）**
- 证据：当前 `dsh_info` 返回 `enabledToolGroups.sessionPrompt=false`，并明确指出 `session_prompt` 不可用；而仓库默认 `DEFAULT_TOOLS.sessionPrompt=true`。
- 影响：外部 MCP 客户端可以创建会话、列工具、直接执行工具，但无法通过该端点让 DSH agent 自己接收任务、推理、选择工具并返回最终答复。会话生命周期管理和 Agent 自主工作流之间出现断层。
- 判断：这是当前 profile 配置问题，不是仓库默认值缺陷。此轮审计会话因此只能用直接工具调用执行审计。
- 建议：核实关闭是否为有意的紧急开关；若无意，应在 DSH 设置中恢复 `tools.sessionPrompt=true` 并重启/验证。不能把“可创建会话”误称为“可驱动 agent 自主完成任务”。

### F-06：能力探测与当前 Host 能力存在明确差异

- 严重性：**低（已正确暴露，仍影响产品完整度）**
- 当前 Host 未提供：`session_search`（无 sessionController.search）、`subagent_tree`（无 subagent service）、成本估算（无 dsh-cost-meter）。`session_search` 即使服务存在，还依赖 session-query 索引配置。
- 正面评价：`dsh_info` 的 `toolAvailability` 会报告具体不可用原因，避免只展示工具名造成假能力承诺。
- 建议：将这些能力列为可选 Host 插件依赖/兼容矩阵，而不是强行在 MCP 层模拟。成本插件缺失时，继续明确区分 Token 统计和货币成本。

## 4. 架构与实现评价

### 做得较好的部分

- Agent 工具使用 allow-list 默认策略，避免未来 Harness 新增工具自动暴露；执行前再次检查，而不是只在列表层过滤。
- `session.scope=owned` 对缺失/损坏 ownership 记录采取 fail-closed，避免记录损坏反而开放全部会话。
- token 文件首次创建使用独占创建，避免并发启动互相覆盖；已有凭据不可读/为空时不静默换新 token。
- OAuth 独立于 API bearer token，采用 PKCE、短时授权码、token 持久化、refresh token 轮换与重放检测；CIMD 拉取做 DNS/IP 私网限制、响应体大小限制和超时。
- 文件读写路径走 DSH fs seam，变更支持原子写入、SHA-256 compare-and-swap；后台 shell 输出有缓冲上限。
- `dsh_info` 把“服务存在”和“工具可用”分开报告；这对版本差异大的 Harness 集成很重要。
- 事件推送采用资源 URI + 更新通知，且对高频通知合并，避免每个 token/frame 产生通知风暴。

### 需要持续审计的复杂区域

- OAuth 状态持久化、撤销屏障、并发 refresh-token mutation、CIMD DNS rebinding/代理环境。
- HTTP listener 与 DSH web server 双挂载、Host/Origin 处理、动态配置重协调和 dispose 生命周期。
- 事件订阅 owner 身份与 token rotation/revocation 的一致性。
- shell background job 的缓冲截断、spill 文件清理、进程树终止与 Host 重启行为。
- ownership 记录多实例并发、崩溃恢复及超过 1000 个 session 的 FIFO 截断行为。
- DSH 版本升级后服务结构、参数 schema、工具注册表 API 的兼容性。

## 5. 本轮自我迭代

已实施的改动：

1. `src/mcp/tools.ts`：将 `shell_start` 纳入 `approval.guardMutations` 审批门（已提交 `3f85bd7`）。
2. `tests/mcp-endpoint.test.ts`：新增后台 shell 启动审批回归测试，并修正测试桩未启用 shell capability 的配置问题。
3. `src/mcp/oauth.ts`、`src/index.ts`：新增 OAuth 生命周期审计事件；Refresh Token 10 秒幂等重试窗口，同时保留窗口外重放撤销。
4. `tests/oauth.test.ts`：覆盖并发刷新、重启恢复、窗口外重放、审计指纹与 Token 明文不落日志。
5. `docs/GPT连接指南.md`、中英文详细 README 与本报告：修正 OAuth 持久化说明并记录审计事件和多网页刷新策略。

OAuth 专项改动已通过当前本地全量验证，仍待提交；未执行远端 Push、发布或生产部署。

## 6. 下一阶段建议顺序

1. **先完成本轮回归**：在可创建子进程的正常 Windows 环境运行新增审批测试、`pnpm test`、`pnpm typecheck`、`pnpm build`；保存原始日志与提交前 diff。
2. **安全默认值审计**：建立“本机可信管理员 / 局域网 / 公网远程 / 第三方 MCP 客户端”四种部署画像，逐项验证 token、session scope、shell、Agent tools、OAuth、审批组合。
3. **OAuth 红队测试**：重点覆盖恶意 redirect URI、PKCE 错误、state/nonce 重放、refresh-token 并发重放、撤销与重启、CIMD 私网地址和代理解析。
4. **生命周期与事件测试**：Host 重启、Agent 崩溃、turn 消失、SSE 断连、订阅恢复、后台 job 残留、ownership 文件损坏。
5. **兼容矩阵**：至少覆盖 Harness 最低支持版本、当前稳定版本、最新版本；每项记录服务存在性、参数形状、行为差异。
6. **建立可复现的安全回归门禁**：每个已确认问题都必须有最小复现测试；不要只在 README 写“已修复”。

## 7. 本轮变更验证状态

| 检查 | 结果 |
|---|---|
| 初始 Git 状态 | 通过，干净 |
| `pnpm typecheck`（修改前） | 通过 |
| `pnpm test`（最新） | 通过：49 文件，901 passed，6 skipped（共 907 项） |
| `pnpm typecheck`（最新） | 通过 |
| `git diff --check` | 通过 |
| shell_start 审批回归 | 通过 |
| `pnpm build` | 通过：服务端与客户端 bundle 完成 |
| `node tools/check-docs.mjs` | 通过：源码静态工具定义与 35 配置键检查、中英文 README 对齐；该静态计数不代表运行时公开工具总数 |
| OAuth 专项变更 Git 提交 | `58b5aae`（refresh retry 幂等与审计） |
| 三态审批与动态工具清单修正提交 | `07f9237`（restore inherited approval policy and audit tool sources） |

## 10. 审批策略与插件自有 MCP 工具清单（追加）

### 10.1 默认审批策略

- `approval.policy` 的用户界面必须是三选项：`inherit`（默认）、`allow`（全通过）与 `deny`（全不通过）。`inherit` 是严格透传，不调用 `approval.setPolicy()`，也不在审批 waterfall 中截断；`allow` 使用 `setPolicy(agent, 'never')` 使 Harness 不再要求审批，若请求仍到达 waterfall 则返回 `allowed-once`；`deny` 使用 `setPolicy(agent, 'ask')`，再由插件优先级最高的 waterfall 处理器返回 `rejected`。旧配置中的 `inherit` 必须原样保留。
- `inherit` 不触碰会话层策略，审批事件继续交给 DSH 原始 waterfall；`allow` 在创建/fork 时将本插件会话设为 harness `never`，表示会话层不再要求审批（并非等到请求发生后逐项批准）；`deny` 在创建/fork 时将其设为 `ask`，并由插件优先级最高的 `approval/request` waterfall 对本插件拥有的会话直接返回 `rejected`。显式干预只作用于本插件创建/fork 的会话，不影响用户其他 DSH 会话。切换回 `inherit` 不会自动恢复此前已写入的会话层策略。
- `approval.guardMutations` 是另一项独立功能：控制本插件直接执行的文件/Shell MCP 工具是否必须经过 MCP 客户端人工确认。它不是 `approval.policy` 的第三种模式。

### 10.2 本插件生成并直接注册的 MCP 工具

以下名称是本插件在本次审计源码快照中通过 `server.registerTool()` 直接注册的工具，不是 DSH Host/Agent 原生工具。它只是本插件自身的静态注册清单快照，不是最终公开工具总数，也不构成固定上限。运行时 `tools/list` 还会受工具组开关与 Host capability 过滤；第三方插件可注册额外工具，MCP/Host 也可能在运行期间动态增加、移除或扩展清单。审计报告必须以运行时 `tools/list` / `dsh_tool_list` 的带时间戳快照记录实际公开结果，并区分工具来源。

| 工具组 | 插件生成的 MCP 工具 |
|---|---|
| Endpoint | `dsh_info` |
| Workspace | `workspace_create`, `workspace_list`, `workspace_delete`, `workspace_rename`, `session_move`, `session_reorder` |
| Session | `session_create`, `worktree_create`, `worktree_restore`, `session_list`, `session_search`, `session_status`, `session_fork`, `session_rename`, `session_set_model`, `session_prompt`, `session_messages`, `session_queue`, `session_tool_result`, `session_cancel`, `session_archive`, `session_unarchive`, `session_pin`, `session_unpin`, `session_command_list`, `session_command`, `session_goal` |
| Schedule | `schedule_create`, `schedule_list`, `schedule_view`, `schedule_edit` |
| Forge | `forge_changes`, `forge_local_diff`, `forge_branches` |
| Agent/Skills/Approval | `agent_list`, `subagent_tree`, `skill_list`, `skill_read`, `approval_list`, `approval_decide` |
| Usage | `session_usage` |
| Files | `file_read`, `file_read_image`, `file_write`, `file_list`, `file_edit`, `file_delete`, `file_move` |
| Shell | `shell_run`, `shell_start`, `shell_output`, `shell_kill`, `shell_list` |
| Direct Agent bridge | `dsh_tool_list`, `dsh_tool_call` |

### 10.3 审批队列中的插件工具标识

- `approval_list` 增加 `pluginGeneratedTools`，明确列出由本插件生成、且可被 `approval.guardMutations` 挂起的六个工具：`file_write`、`file_edit`、`file_delete`、`file_move`、`shell_run`、`shell_start`。
- 每条审批记录增加 `toolSource`。`plugin-mcp` 表示本插件生成并直接执行的 MCP 工具；`unknown` 表示旧调用方未提供来源。DSH Agent 的审批 waterfall 单独由 `approval.policy` 处理，不混入本插件直接执行的 MCP 工具队列。
- DSH Agent 的 `approval/request` waterfall 由 `approval.policy` 全通过/全不通过策略处理，不会伪装成 `approval_list` 中的本插件直接执行请求。

**审计结论不是“全部安全”或“全部完成”。** 本轮审批策略修正、工具来源报告与文档更新已通过完整类型检查、49 个测试文件（901 passed、6 skipped）、构建、文档一致性和 diff 检查，并已提交为 `07f9237`。真实 ChatGPT 多网页与用户实际部署实例日志仍未验证；其余发现按“已证实风险 / 部署风险 / 待验证风险”区分。

## 9. OAuth 多网页重新登录问题专项复核（追加：2026-12-29）

### 9.1 用户报告与时间线判断

- 用户报告：ChatGPT 网页端同时打开多个网页/会话连接同一 MCP 时，频繁要求重新登录；重新登录发生时，首个 Access Token 的一小时有效期尚未结束。
- 源码常量：`ACCESS_TOKEN_TTL_MS = 60 * 60_000`（1 小时），`REFRESH_TOKEN_TTL_MS = 30 * 24 * 60 * 60_000`（30 天）。因此，“Access Token 尚未到期”不能排除 Refresh Token 已提前被使用、重放检测或主动撤销导致授权族失效。

### 9.2 已证实的代码路径与复现

- `handleToken()` 使用 `withTokenMutation()` 串行处理 token mutation；但串行只保证状态修改不并发，并不让同一个旧 Refresh Token 的第二次提交幂等。
- 第一次刷新会删除旧 Refresh Token、记录旧 token 指纹、签发新的 Access/Refresh Token。第二次请求若携带同一个旧 token，会命中 `consumedRefreshTokens`，随后调用 `revokeGrantId()`。
- `revokeGrantId()` 会删除该 Grant 下所有活动 Access Token 与 Refresh Token，并持久化 revoked tombstone。因此，即使 Access Token 原本还有数十分钟有效期，也会立即失效。
- 回归测试曾实际复现：两个并发请求提交同一个 Refresh Token，响应为一个 HTTP 200、一个 HTTP 400；第二个请求会触发整个 Grant 撤销。这是代码级复现，不是 ChatGPT 线上日志证据。尚未取得 ChatGPT 浏览器真实请求轨迹，因此不能断言用户每次重新登录都由该路径引起。

### 9.3 本轮修正

- 增加 10 秒 Refresh Token 重试幂等窗口：同一旧 token 在窗口内再次提交，只有在对应替换 Access/Refresh Token 仍有效时，返回相同的替换 token pair，不重复轮换、不撤销 Grant。
- 窗口过后再次提交已消费 Refresh Token，仍触发原有 reuse detection 和 Grant family 撤销；未知/过期 token 仍返回 `invalid_grant`。因此只对极短时间内的重复请求做幂等，不把长期重放当作正常刷新。
- 幂等恢复字段写入现有 version 2 token store，保持兼容读取旧记录；`cleanup()` 在 10 秒窗口结束后清除重复响应缓存字段，保留旧 token 指纹用于长期重放检测。
- 新增结构化 OAuth 生命周期审计回调，并在 `src/index.ts` 接入服务日志。记录授权码兑换、Refresh Token 请求/签发/重试、拒绝、重放检测和 Grant 撤销；记录时间、request ID、client/resource、来源 IP、User-Agent、Token/Grant 的截断 SHA-256 指纹与过期时间。**不记录任何 Access Token、Refresh Token 或授权码明文。**
- 关键事件：`authorization_code_exchange`、`token_request`、`refresh_token_rotation`、`refresh_token_retry_reused`、`refresh_token_replay_detected`、`refresh_token_rejected`、`grant_revoked`。
- 已修正文档中 OAuth token 重启持久化描述不一致的问题：代码会持久化并恢复未过期 token；授权码与待完成授权事务仍在内存中。

### 9.4 验证证据

- `pnpm typecheck`：通过（Node/服务端与客户端 TypeScript 目标）。
- `pnpm exec vitest run tests/oauth.test.ts`：通过，25/25。
- `pnpm test`：通过，49 个测试文件通过；901 项通过、6 项按既有标记跳过，共 907 项。
- `pnpm build`：通过，服务端 `lib/index.js` 与客户端 `lib/client.js` 均完成构建。
- `node tools/check-docs.mjs`：通过，56 项工具、35 项配置键与中英文 README 一致性检查通过。
- `git diff --check`：通过。构建器输出第三方依赖声明文件提示（Cordis 相对 module declaration），未阻断构建。
- 覆盖内容：同一 Refresh Token 的并发双请求返回同一替换 token pair；审计事件包含签发与刷新指纹且不包含 Token 明文；重启后幂等窗口可恢复；超过 10 秒后重放仍撤销 Grant；legacy token migration 与持久化失败回归仍通过。
- 尚未完成：真实 ChatGPT 多网页运行观测，以及用户实际部署实例的 OAuth 日志采集。不能把测试通过写成 ChatGPT 线上问题已彻底解决。

### 9.5 仍需采集的线上证据

- 用户下一次遇到重新登录时，检查同一时间窗口是否出现 `refresh_token_replay_detected` 与 `grant_revoked`，并按 `grantFingerprint`、`presentedRefreshFingerprint`、`requestId` 关联前后事件。
- 如果没有 replay/revocation 事件，继续排查 token store 持久化失败、OAuth 配置/issuer/resource 变化、服务重启、客户端连接是否拿到不同 grant，以及 ChatGPT 端是否主动发起重新授权。
- 当前日志可证明服务端收到了哪些刷新请求以及签发了哪一组 token 指纹；它不能直接证明两个网页在 ChatGPT 内部共享了同一份 refresh-token 存储。该问题仍需通过多标签页实测与日志关联确认。

## 8. 对既有能力缺口文档的复核

仓库已有 `docs/CAPABILITY-GAPS.md`，其自身明确标注底层 Harness 证据来自 `0.1.5-rc.1` 与 `0.1.7-rc.2`。它适合作为历史设计决策和安全边界的依据，不应直接充当当前 DSH Host 的兼容矩阵。当前部署的服务能力必须以实时 `dsh_info` 探测为准；不同 Host/profile 可能缺少相同能力，但缺少原因不同（例如当前 profile 没有 `sessionController.search`，而历史 Desktop profile 曾因全文索引 `openAt: never` 禁用搜索）。

该历史文档中“应继续保持缺失”的高危表面仍有充分理由：通用 `typert` RPC、凭据读取/写入、任意审批策略修改、权限预设提升、设置写入、任意 Cordis 代码执行、原始 session persistence/agent composition、底层 subprocess、HTTP 路由注册、用户反馈记录写入。它们不应为了追求工具数量而暴露；如未来要增加能力，应继续采用具名、schema 校验、最小权限、可审计的专用工具，而不是开放通用 RPC。

后续需把该历史文档与当前 Harness 源码/版本矩阵重新对齐，尤其检查 0.70.x 新增工具与 Host 侧服务是否仍一一匹配。不要仅根据旧版本的路径/行号或旧服务名称下结论。
