# 更新日志（中文摘要）

DSH MCP Server Pro 每个版本的中文摘要，最新在前。

- 这是**摘要**，不是全文翻译：实现细节、实测数字、设计取舍和完整条目以英文的 [CHANGELOG.md](./CHANGELOG.md) 为准，英文版是权威记录。
- 两份文件的**版本标题必须完全一致**（集合与顺序），由 `tools/check-docs.mjs` 强制检查——发布时漏写中文条目会让检查失败，中文读者不会悄悄落后一个版本。
- 版本号遵循 SemVer；项目仍是 pre-1.0，所以 minor 是功能，patch 是修复或文档。

## 0.70.4

- **OAuth 生命周期 JSONL 审计**：将经过字段白名单筛选、不含 Token 明文的 OAuth 生命周期事件追加到 `$DSH_HOME/dsh-mcp-server-pro/oauth-audit.jsonl`；活动文件达到 10 MiB 时轮转，并拒绝符号链接及非普通文件目标。审计写入失败只记录诊断，不影响 OAuth 请求。
- **修复 inbox 唤醒期间的 Trace 记录**：处理 DSH 下一轮 inbox 消息唤醒 Agent 时外部 MCP 工具调用/结果的轮次归属；审批和控制通知不会被误判为新对话，Agent 正在运行时延后写入 Trace。新增并发调用、失败调用、重复生命周期边界及后台 Job 唤醒等回归用例。
- **新增 MCP 回归调试台**：提供仅监听本机回环地址的 OAuth 调试网页，包含受限只读循环、需确认的手动调用、后台 Job 回调测试，以及结束后的会话 Trace/状态/队列检查。当前不覆盖 SSE/资源推送；inbox 事件路径仍需在真实 DSH 环境完成监督式测试，不能视为端到端已验证。

## 0.70.3

- **后台 Shell 任务纳入人工审批保护**：后台 Shell 变更操作继续受插件审批策略约束，避免任务脱离发起调用后绕过审批。
- **审批策略语义与来源审计**：恢复 inherit 策略的正确行为，明确插件 MCP 文件/Shell 审批与 DSH Agent 工具审批的边界，并记录审批请求来源。
- **OAuth Refresh 重试幂等**：改进重复刷新请求在重试及并发场景下的处理，并增强审计信息，不记录 Token 明文。
- **回归测试与审计文档**：新增 deny 策略立即拒绝的测试，证明其不会等待人工审批超时；同时明确标注尚未经过 Host 实测的能力。

## 0.70.2

- **补齐挂载模式下的 Agent 工具入口**：修复 DSH Web Server 挂载场景中的 Agent 工具发现与调用，使 MCP 客户端能够列出并直接调用已注册工具。
- **增强 Trace 批次与落盘可靠性**：保留多次工具调用组成的批次；关闭的 Trace 批次在成功写入前不会丢弃，失败时继续重试，并补充会话与 Trace 生命周期回归测试。
- **未验证的 inbox 行为继续保持关闭**：没有启用或宣称 inbox 队列批量关闭流程已通过端到端验证。
- **品牌图标与文档更新**：加入 M + Server SVG 品牌图标并用于 DSH 侧栏；重整英文 README，使其与中文概览结构一致，同时保留独立的英文详细技术文档。
- **诊断提示调整**：关闭 DSH 进程恢复后重复出现的中断轮次警告，并记录关机与 Trace flush 的实测行为。

## 0.70.1

- **兼容新版 DSH Workspace API**：适配 DSH 0.4.x 的 Workspace 结构，通过默认 Environment 获取目录，并在新版没有 Workspace.status() 方法时检查目录状态；同时保留旧版 API 兼容，并补充创建、幂等注册、列表及目录缺失的回归测试。
- **修复 Trace 生命周期恢复问题**：加强外部工具调用与轮次记录，避免中断的批量调用及排队中的后续轮次留下孤立步骤。
- **更新兼容范围**：将 DSH peer dependency 支持范围扩展至 0.4.x。

## 0.70.0

- **新增 MCP Events 与会话级 GPT 消息投递**：支持 `dsh.message.created` Webhook 事件及订阅管理；DSH 界面中以 `to-gpt ` 开头的消息写入会话级持久化 outbox，客户端根据事件提供的资源 URI 读取，不暴露其他会话历史。
- **加固 OAuth 持久化与撤销机制**：Access Token、Refresh Token 和撤销状态跨 DSH 重启持久化；增加 Refresh Token 轮换与重放检测、按授权 Grant 撤销、撤销屏障和授权隔离。
- **MCP 与依赖维护**：补齐工具行为提示，调整依赖覆盖并修复 MCP、Zod、Vitest、Hono、Vite 的已知传递依赖安全问题；加强 Windows 测试隔离及事件投递清理。
- **双语文档同步**：统一 bundle 包标识，更新无头执行模式、OAuth Token 持久化和 MCP Events / GPT outbox 说明。

## 0.63.4

- **修正 npm Trusted Publisher 仓库身份匹配**：将 `package.json` 的 repository URL 与 GitHub Trusted Publisher 配置中的 `HuoLingGen/dsh-mcp-server-pro` 完全对齐，并同步 README 中 pnpm `allowBuilds` 的来源键。本版本仅修正发布元数据与文档，不改变运行时行为。

## 0.63.3

- **修复嵌入式客户端的 OAuth 授权跳转**：用户批准后，授权端点返回禁止缓存的 HTTP 200 成功页面，通过 `window.location.replace` 跳转到客户端回调地址；同时提供手动继续链接作为备用。回调地址经过安全序列化，内联脚本使用独立 CSP nonce。
- **OAuth Token 重启持久化**：Access Token 与 Refresh Token 状态保存到本地，并在 Bearer Token 验证前恢复；重启 DSH 不再导致已签发 Token 失效。OAuth 身份发生变化时清理旧 Token。
- **回归测试**：更新中间跳转页面测试，并增加重启后 Token 恢复及 Refresh Token 轮换测试。

## 0.63.2

- **统一插件显示名称并迁移 desktop profile 的 bundle 标识**：聊天侧边栏和设置页统一显示为 DSH MCP Server Pro；将 desktop profile 中原有配置覆盖项从已废弃的 dsh-mcp-server-pro-server 标识迁移到 dsh-mcp-server-pro，保留原端点设置与工具权限策略。
## 0.63.1

- **MCP 管理入口迁移到主聊天界面左侧菜单**：新增 `sidebar.panellist` 菜单项及配套的 `main` 面板，替代原先独立的设置页入口。主聊天面板与插件管理页面中的配置单元共用同一 Store 和配置界面。

## 0.63.0

- **新增可选 OAuth 2.1 授权服务器**：提供 MCP 资源元数据、授权服务器发现、动态客户端注册、授权码 + PKCE S256、使用现有 DSH 令牌的管理员授权确认、绑定 resource 的不透明 Bearer Token，并持久化客户端注册信息。默认关闭；启用后原有静态 Bearer Token 仍可用。不引入网关、隧道、数据库或外部身份提供商依赖。
- **修复 Windows 测试与文件系统兼容性**：移除 POSIX 临时路径、`/dev/null` 假设和不适用的权限位断言；目录符号链接在 Windows 优先使用 junction，仅在系统权限确实不允许创建链接时跳过该能力测试。
- **包名与插件标识统一更名为 `dsh-mcp-server-pro-server`**：npm 包名、Cordis bundle id、设置命名空间、MCP server identity 和 stdio 命令均使用新名称。为升级兼容，GitHub 仓库地址、`$DSH_HOME/dsh-mcp-server-pro` token/owned 数据目录、`DSH_AS_MCP_*` 环境变量、status 路由、Bearer realm 和 request-id 前缀保持不变。
- **兼容 DSH 0.3**：适配 Agent 工具注册表与批量执行 API，保留结构化工具错误，隔离不可用的 Agent 注册表，并在不触发模型轮次的前提下记录外部工具执行轨迹。


## 早期历史摘要（0.2.0-0.61.1）

- **早期项目历史（0.2.0-0.61.1）：** 涵盖 MCP 会话管理、文件与命令执行、工具能力、用量统计、会话编排及客户端兼容性等方面的持续演进。为保持更新日志简洁，早期版本不再逐项展开。
