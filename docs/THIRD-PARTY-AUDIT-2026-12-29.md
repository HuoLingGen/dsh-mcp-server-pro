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

1. **审批覆盖面容易被误解**：`approval.guardMutations` 原先没有拦截后台命令启动工具 `shell_start`。该工具可以启动任意受 DSH shell 权限约束的命令，因此能绕开使用者对“写操作需要人工确认”的直觉预期。本轮已补上审批门，并添加回归测试；测试尚未能在当前环境执行。
2. **默认权限配置偏向兼容性而非最小权限**：默认 `session.scope=all`、`approval.guardMutations=false`，并开放 shell 与 Agent tools。对完全可信、仅本机使用的管理员场景可以接受；如果把 bearer token 交给远程服务或第三方客户端，权限面过宽。
3. **验证闭环不完整**：本轮 TypeScript 类型检查通过，但 Vitest 在启动配置阶段因环境 `spawn EPERM` 失败，未运行任何测试用例。因此本报告可以给出静态代码审计与类型检查结论，但不能声称全量回归通过。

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
- 建议：远程/共享 token 部署至少设 `session.scope=owned`、开启 `approval.guardMutations`，按需关闭 `tools.shell` 或缩小 `agentTools.allow`；如要改变默认值，必须先评估历史配置迁移与兼容性，不建议在本轮直接破坏默认行为。

### F-03：支持 URL 查询参数传递 bearer token

- 严重性：**中（部署相关）**
- 证据位置：`src/mcp/http.ts:310-316, 838`；`src/mcp/token.ts:174-185`；事件 owner 也从查询参数读取 token：`src/mcp/events.ts:846-852`。
- 影响：`?token=` 便于不能设置 Authorization header 的客户端连接，但 URL 可能进入代理访问日志、浏览器历史、监控追踪、复制链接记录等位置，增加凭据泄露面。
- 判断：这是明确的兼容性设计，不应误报为认证绕过；问题在于长期保留 URL 凭据入口的运维风险。
- 建议：保留兼容性但在文档中强烈优先使用 `Authorization: Bearer`；考虑提供配置开关禁用 query token，并在日志层确保 URL 查询串脱敏。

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

本轮已实施的改动：

1. `src/mcp/tools.ts`：将 `shell_start` 纳入 `approval.guardMutations` 审批门。
2. `tests/mcp-endpoint.test.ts`：新增后台 shell 启动审批回归测试。
3. `src/config.ts`、`src/client/locales.ts`、`cordis.patch.yml`、`docs/README-DETAILS.md`、`docs/README-DETAILS.zh.md`：同步更新配置说明和用户文档。

当前改动仍未提交，等待测试环境验证后再提交。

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
| `pnpm test` | 未运行用例；Vitest 配置加载阶段 `spawn EPERM` |
| `pnpm typecheck`（修改后） | 通过 |
| `git diff --check` | 通过 |
| 新增 shell_start 审批测试 | 已写入，未执行 |
| 全量构建 | 未执行 |
| Git 提交 | 尚未提交 |

**审计结论不是“全部安全”或“全部完成”。** 当前可以确认一项策略覆盖缺口已修复并通过类型检查；仍需在不受子进程限制的环境执行测试，随后才能决定是否提交。其余发现已按“已证实风险 / 部署风险 / 待验证风险”区分。

## 8. 对既有能力缺口文档的复核

仓库已有 `docs/CAPABILITY-GAPS.md`，其自身明确标注底层 Harness 证据来自 `0.1.5-rc.1` 与 `0.1.7-rc.2`。它适合作为历史设计决策和安全边界的依据，不应直接充当当前 DSH Host 的兼容矩阵。当前部署的服务能力必须以实时 `dsh_info` 探测为准；不同 Host/profile 可能缺少相同能力，但缺少原因不同（例如当前 profile 没有 `sessionController.search`，而历史 Desktop profile 曾因全文索引 `openAt: never` 禁用搜索）。

该历史文档中“应继续保持缺失”的高危表面仍有充分理由：通用 `typert` RPC、凭据读取/写入、任意审批策略修改、权限预设提升、设置写入、任意 Cordis 代码执行、原始 session persistence/agent composition、底层 subprocess、HTTP 路由注册、用户反馈记录写入。它们不应为了追求工具数量而暴露；如未来要增加能力，应继续采用具名、schema 校验、最小权限、可审计的专用工具，而不是开放通用 RPC。

后续需把该历史文档与当前 Harness 源码/版本矩阵重新对齐，尤其检查 0.70.x 新增工具与 Host 侧服务是否仍一一匹配。不要仅根据旧版本的路径/行号或旧服务名称下结论。
