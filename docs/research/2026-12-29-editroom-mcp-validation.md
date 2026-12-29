# 2026-12-29 DSH MCP / editroom 联通验证记录

## 范围

- 工作区：`L:\2software\9dev-tools\dsh-aming-pro\dsh-mcp-server-pro`
- DSH MCP Server Pro：`0.70.1`
- 验证会话：`session-ad97608b-530f-40de-b58b-1fb49cf97051`
- 本记录只覆盖 DSH MCP 工具暴露、editroom 只读调用、源码静态检查与构建；不代表整个项目全部功能均已验证。

## 结论

- 已确认 DSH Agent 原生工具注册表中存在 `mcp__editroom__*` 工具。
- 已确认 DSH-MCP-Server-Pro 的 `dsh_tool_list` 在本次新会话中暴露了 editroom 工具。
- 已通过 `dsh_tool_call` 实际调用 `mcp__editroom__get_project`，成功取得当前工程结构。
- 构建后再次调用 `mcp__editroom__get_project`，仍然成功。
- 因此，`mcp__<server>__<tool>` 被过滤层误分类的问题，在本次运行环境中已得到端到端验证。

## 实际调用证据

以下工具均通过 DSH-MCP-Server-Pro 的 `dsh_tool_call` 调用，而不是绕过该层直接访问 editroom：

| 工具 | 结果 |
| --- | --- |
| `mcp__editroom__get_project` | 成功；工程为 1920×1080、30 FPS、5 秒；含 V1/V2、A1/A2 和一个 PNG 片段 |
| `mcp__editroom__list_media` | 成功；返回媒体库中的两个 PNG 资源 |
| `mcp__editroom__history` | 成功；返回 `{ ok: true }` |
| `mcp__editroom__list_looks` | 成功；返回 8 个预设 look 名称 |
| `mcp__editroom__get_frame` | 成功；返回 640×360 PNG 帧图，时间约 3.77 秒 |

本轮只执行只读查询/渲染，没有对工程时间线进行编辑、删除或导出。

## 2026-12-29 后续隔离写测试可行性检查

- 重新调用当前会话的 `dsh_tool_list`，完整枚举了当前可见的 `mcp__editroom__*` 工具及参数 schema。
- 当前工具集中有 `add_clip`、`add_title`、`add_solid`、`import_media`、`set_sequence`、`delete_clips` 等会修改工程或媒体库的操作；但没有 `new_project`、`create_project`、`open_project`、`duplicate_project` 或 `save_as` 之类可建立/切换到隔离工程的工具。
- `save_project` 的描述明确为“保存 active project if it already has a file path”，不能用来为当前无路径的 Untitled 工程建立安全副本。
- 再次只读调用 `mcp__editroom__get_project`，确认当前活动工程仍为 `Untitled`，1920×1080、30 FPS、5 秒，V1 上有一个从 0 到 5 秒的 PNG 片段；本次没有改变其状态。
- 因此，当前没有经工具 schema 证明的安全隔离路径。为了不污染用户现有 Untitled 工程，也不误删/覆盖现有素材，本轮没有调用任何写操作，也没有尝试用 `add_clip`/`add_title` 后再 undo 充当隔离测试。
- 下一步解除阻塞的条件：editroom 提供可验证的新建/打开/另存为能力，或用户明确提供一个可丢弃的测试工程并确认可在其中写入。满足其一后，才执行最小写入、回读、保存/重开验证。

## 根因与源码修复

`src/dsh/driver.ts` 的 `isAgentToolAllowed()` 原先只通过 `name.startsWith('local@')` 识别插件工具。新版 DSH 将已挂载 MCP 工具命名为 `mcp__<server>__<tool>`，导致这些工具未进入插件工具权限分支，而被当作内置工具按 allowlist 过滤。

修复改为复用 `agentToolNameIdentity(name).source === 'plugin'` 进行分类，并增加两项回归测试：

- 允许 `mcp__editroom__get_project` 透传至 DSH Agent 工具作用域。
- `pluginDeny` 对 `mcp__` 工具仍然生效。

## 构建与安装目录

- `pnpm typecheck`：通过。
- `pnpm build`：通过，生成 `lib/index.js` 与 `lib/client.js`。
- 安装目录 `L:\AI\DeepSeek-Harness-Data\profiles\desktop\node_modules\@huolinggen\dsh-mcp-server-pro` 已确认是指向本工作区的 Junction。
- 构建后安装目录与工作区 `lib/index.js`、`lib/client.js` 的 SHA-256 分别一致。
- 构建输出仍有既存提示：中文 README overview marker `logo-light.png` 缺失；声明文件构建也提示 Cordis 的相对模块声明保留原样。两者没有导致本次构建失败。

## 未测试与限制

- **inbox 队列功能整体状态：未测试。** 按用户决定，不再深入研究，不对其正确性、竞态处理或日志生命周期作任何通过/失败判断。
- Vitest targeted tests 本轮没有执行。此前测试运行遇到受限环境的 `spawn EPERM`，扩大权限的申请已被用户拒绝；本记录尊重该决定，不通过其他执行通道绕过。
- `pnpm typecheck` 和 `pnpm build` 仅证明静态类型检查与构建成功，不能替代 Vitest 或完整运行时测试。
- 历史损坏会话 `session-8f4a8324-34f2-46cc-a10e-946c7453f2ef` 当前 `session_status` 仍返回 `logReadable=false`，且 `session_list` 未返回该 ID。工作区列表仍曾列出该 ID，但会话列表返回了另一个不同 ID `session-22dbdf27-d326-49b7-96bd-e9c4f7b445bb`；该 ID 的日志可读，但只含一条被中断的 plugin_manager 调用，与原损坏会话不是同一 ID。没有擅自改写注册表或将两个 ID 视为同一会话。修复后的日志文件结构不能单独证明旧会话已能在 DSH UI 中加载。

## 可复核命令

```powershell
pnpm typecheck
pnpm build
git diff --check
```

## 会话接续

当前 DSH 会话 ID 记录在项目根目录 `DSH_SESSION.md`：

`session-ad97608b-530f-40de-b58b-1fb49cf97051`
