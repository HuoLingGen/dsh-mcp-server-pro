# GPT 消息旁路与 Steering 实验：架构评估

> 状态：架构研究阶段，尚未修改运行时代码。
> 实验分支：`feat/gpt-steering-message-experiment`
> 基线：`b122fc8`（本地 `main` 当前提交；该提交尚未推送）。

## 1. 目标与不可破坏的约束

目标是在 DSH 原生对话输入中识别 `to-gpt ` 前缀，将其后的纯文本尽快投递给当前选定的外部 MCP AI 客户端（包括当前 ChatGPT MCP 连接或其他 MCP 客户端），而不是交给本地 DSH Agent 推理。

必须保持以下不变量：

1. 任何既有 MCP 工具的 `inputSchema`、`outputSchema`、`CallToolResult.content`、`structuredContent`、`isError` 语义均不得因该功能而改变。
2. 不得把用户消息附加到文件读取、命令执行、`dsh_tool_call` 或其他现有工具的结果正文/结构中。
3. 不得通过提前 resolve、`Promise.race`、AbortSignal 或 MCP cancellation 来结束现有工具调用以换取消息投递。
4. 不得取消、暂停、重启或改变原本正在执行的本地任务；其执行和结果生命周期必须独立。
5. 不携带历史上下文，只投递用户新输入的文本及必要的投递元数据。
6. 目标端不可确认时不得猜测目标、广播给所有客户端或回退到本地 AI；必须明确显示未路由/待投递。

## 2. 对现有实现的代码审查发现

### 2.1 已有 MCP 推送基础设施

- `src/mcp/push.ts` 已有 `EndpointPushes`、事件总线、资源更新通知和旧版 Streamable HTTP SSE 扇出。
- `src/mcp/feeds.ts` 已有可订阅资源 feed，使用单调序号和有界缓存。
- `src/mcp/tools.ts` 已通过 `registerFeedResources` 注册资源，并声明资源订阅能力。
- `src/mcp/http.ts` 已处理 Streamable HTTP 连接、状态会话及 `notifications/resources/updated`。
- 现有推送模式是：通知只表示某 URI 已变化；客户端需要自行读取资源获得数据。通知本身不承载消息正文。

这提供了一个不修改现有工具返回的旁路候选通道：独立 inbox resource + `notifications/resources/updated`。

### 2.2 现有工具执行生命周期不能被复用为消息通道

`src/dsh/driver.ts` 的 `callAgentTool` 会创建 `AbortController`，把超时转换为 abort，并将执行委托给 DSH 工具管线。工具调用的取消/超时与底层工具执行存在真实关联。即使通过 `Promise.race` 让 MCP handler 先返回，也可能遗留无人管理的后台执行；若 abort，则可能直接取消底层工作。

因此，不得在 `dsh_tool_call` 或通用 `guard` 包装层做“提前返回消息”。工具请求的生命周期和底层任务的生命周期必须保持原样。

### 2.3 已有 DSH Agent 消息工具不是外部 MCP 客户端消息通道

当前 Agent 工具目录中可见 `session_add_text_message`、`wait_agent` 等工具，但它们作用于 DSH 自己的 Agent/Session。不能把它们误认为能向发起 MCP 请求的 ChatGPT 或其他外部模型注入 user 消息。

### 2.4 当前项目没有明显的原生聊天输入框拦截实现

`src/client` 目前是插件设置/状态面板相关代码；`src/index.ts` 注册 MCP、推送 feed 和服务，不是 DSH 主聊天 composer 的输入处理层。当前代码审查没有发现可直接拦截 DSH 主聊天输入框、解析 `to-gpt ` 并阻止本地 Agent 提交的稳定扩展点。

因此，前缀路由的 UI 入口是独立的宿主集成问题。不得用 DOM 注入或浏览器桥接冒充服务端能力。必须先确认 DSH 是否提供受支持的 composer submit hook / command hook；若没有，本仓库单独无法可靠完成“在原生输入框输入前缀并改变路由”。

## 3. MCP 协议能力边界

### 3.1 可做的事

- MCP 服务端可以通过资源更新通知告诉已订阅的客户端：一个独立 inbox resource 已发生变化。
- 客户端可以读取该资源；也可以由模型调用一个专用 inbox read 工具获取消息。
- 这些数据完全独立于其他工具的调用结果，因此不会改变原工具的返回契约。

### 3.2 不能保证的事

- `notifications/resources/updated` 不是一条新的模型 `user` 消息。
- MCP 服务端不能要求任意客户端把通知内容自动注入当前模型上下文。
- 收到通知不代表客户端会自动 `resources/read`；完成资源读取也不代表模型一定看见或理解内容。
- 如果模型正在执行一个不返回的长工具调用，客户端即使收到了通知，也可能直到当前调用完成才继续调度模型。
- 如果模型没有正在进行的工具调用，也没有主动调用 inbox read 工具，服务端不能强制它发起新一轮推理。

结论：在完全不修改 GPT/客户端行为的条件下，无法保证真正的模型级实时中断或任意时刻的 user-role 注入。能实现的是协议层尽快通知 + 独立 inbox + 模型下一次可用机会拉取。不同 MCP 客户端的效果必须实测，不能宣称统一实时。

## 4. 候选架构：独立旁路 Inbox（不碰原工具）

```text
DSH 原生输入（需要宿主受支持的输入 hook）
       │
       ├─ 普通文本 ───────────────> 原 DSH 本地 Agent 流程（不变）
       │
       └─ `to-gpt ` 前缀
               │
               ▼
        External Message Router
               │
               ▼
        Per-target Inbox Queue
               │
               ├─ 立即发布资源更新通知（best effort）
               │       └─ 客户端读取独立 inbox resource
               │
               └─ 模型主动调用专用 inbox read 工具（pull fallback）

原有 MCP 工具调用 ──> 原有 DSH 工具管线 ──> 原样返回（完全不参与 Inbox）
```

建议的消息记录（内部数据模型，不是塞进其他工具结果）：

```ts
type SteeringMessage = {
  id: string
  targetId: string
  sequence: number
  text: string
  priority: 'immediate'
  createdAt: string
  expiresAt: string
  state: 'queued' | 'notified' | 'fetched' | 'acked' | 'expired'
}
```

状态含义必须严谨：

- `queued`：DSH 接受并保存消息。
- `notified`：服务端尝试发送了资源更新通知；不代表客户端收到，更不代表模型看见。
- `fetched`：客户端执行了资源读取；不代表模型一定消费了内容。
- `acked`：客户端/模型通过明确的 ack 操作确认；若客户端不调用 ack，则不能推断已读。
- `expired`：超过保留期限且未确认；必须在 UI 显示，不能静默丢弃。

推荐 at-least-once 语义：读取不立即删除，使用 message id/sequence 去重；由独立 ack 操作确认。队列需要有界容量、TTL、最大消息长度、持久化策略和明确的满队列错误。

## 5. 双通道投递策略

### A. Push：独立资源通知

- 每个外部 MCP 目标有独立 inbox URI，例如 `dsh://inbox/{opaqueTargetId}`。
- `to-gpt` 到达后立即写队列，并调用现有 `EndpointPushes.resourceUpdatedNow(inboxUri)`。
- 资源读取只返回 inbox 消息，不返回任何原工具执行结果。
- 推送失败不丢消息；消息仍留在队列中。

### B. Pull：独立工具读取

- 新增专用工具（暂名 `dsh_inbox_read`），只读取目标 inbox 的待处理消息。
- 它的返回结构只描述用户消息，绝不复用 `dsh_tool_call` 或其他工具结果结构。
- 可另设 `dsh_inbox_ack` 确认消息，避免传输失败后读即删除造成丢失。
- 工具描述和 server instructions 可以告诉模型：看到 inbox 更新时读取该工具；但这只是提示，不是强制保证。

Push 是尽快通知客户端的尝试，Pull 是可供模型显式调用的取件方式。两者共享同一队列和 message id，避免双通道重复消费。

## 6. 必须先解决的目标身份问题

消息队列必须按外部 MCP 客户端/连接目标隔离，不能按 DSH 本地 `sessionId` 隔离。`dsh_tool_call.sessionId` 是本地 Agent Session，不是 ChatGPT 或 MCP 客户端身份。

现有实现有两类身份条件：

- 旧版有状态 Streamable HTTP 路径有 `Mcp-Session-Id`，可以作为连接级候选标识。
- 现代无状态请求路径共享 endpoint 级 push bus；现有 `EndpointPushes` 的 URI 更新会广播给订阅该 URI 的监听者。若多个客户端共享同一个 bearer token，当前实现没有充分证据表明可稳定区分具体模型客户端。

不能以“最近活跃的 MCP 连接”作为安全默认值；多个客户端并发时可能串投。OAuth access token 如果只做布尔验证，也不足以自动形成可用的目标路由身份。

可靠选项需要进一步验证：

1. 每个 MCP 客户端使用独立凭据/身份，服务端将身份映射到 inbox；
2. 或由客户端完成一次显式配对，获得不泄露给其他客户端的 opaque target id；
3. 若某种传输没有稳定连接身份，则该传输暂不支持定向即时投递，只能显示为目标身份不可用。

绝不把一条 `to-gpt` 消息广播给所有连接，除非用户明确选择广播。

## 7. 第一阶段实验范围

第一阶段不改现有工具实现，不改 `dsh_tool_call`，不改现有工具 schema，不实现 UI 输入拦截。先验证协议旁路是否能在真实客户端工作：

1. 增加一个内存 Inbox 服务和独立 inbox resource。
2. 用现有 `EndpointPushes` 发布该资源的 `notifications/resources/updated`。
3. 增加独立 `dsh_inbox_read` 工具；暂不自动 ack，先用 sequence/id 验证重复读取和去重。
4. 用至少两个 MCP 测试客户端验证订阅隔离和目标路由；另测当前 ChatGPT MCP 连接是否实际收到通知、是否自动读取资源、模型是否能看到消息。
5. 同时运行一个长时间 `dsh_tool_call`，在执行中写入 inbox 消息；断言该工具调用的结果、结束时间、执行状态和底层任务都不因消息投递而改变。
6. 验证不支持资源订阅的客户端仍可通过专用 pull 工具取件。

第一阶段的成功标准不是“通知发出去了”，而是分别记录：queued、notification attempted、client resource read、model-visible（仅在可证实时）、acknowledged。没有证据时不得把状态标为 delivered。

## 8. 第二阶段：DSH 输入端集成

只有第一阶段证明目标客户端确实能消费独立 inbox 后，才研究 DSH 主聊天输入 hook：

- 精确识别消息开头的 `to-gpt `；前缀之后的原文作为消息正文。
- 没有前缀时完全保持现有本地 AI 行为。
- 前缀存在但目标不可用时，明确提示失败/待配对，不得回退到本地 AI。
- 不携带会话历史；只传正文及目标/消息 ID。
- 需要宿主提供受支持的输入提交拦截/路由 API；没有则本仓库不应采用 DOM hack。

## 9. 验收测试与故障场景

- 原工具结果逐字/逐结构保持一致：无新增尾巴、无额外字段、无 `isError` 改变。
- 消息到达不触发 MCP cancellation，不触发 `AbortSignal`，不改变工具 timeout。
- 原任务仍能完成，最终结果可按原路径取得。
- 两个 MCP 客户端并发连接时，A 的消息绝不出现在 B 的 inbox。
- 通知丢失、客户端断线、重连、重复通知、重复读取、ack 丢失、服务重启、队列满、消息过期均有明确状态。
- 资源读取不会破坏/消费原工具数据，也不会自动删除未确认消息。
- 任何情况下都不把 `fetched` 误报为 GPT 已阅读或已响应。
- ChatGPT 与其他 MCP 客户端分别测试；一个客户端的成功不能推导其他客户端也支持。

## 10. 架构结论

首选路线是 **独立 Inbox + 资源更新通知 + 专用 Pull 工具**，而不是修改任何现有工具的返回。

但必须把产品承诺限定为“尽快通知并提供独立消息取件通道”，不能承诺“无客户端配合的模型实时中断”。如果当前 ChatGPT 客户端不消费资源更新通知，且不会主动调用 inbox 工具，那么在用户禁止浏览器桥接、禁止 GPT 端改造、又要求原工具返回完全不变的约束下，消息只能排队到模型下一次主动调用 inbox 工具的机会；不存在服务端可强制执行的第四条通道。

在确认 DSH 原生 composer hook、MCP 客户端目标身份和 ChatGPT 对资源通知的实际行为之前，不应进入会改变现有运行时路径的实现阶段。