# 使用 GPT 连接 DSH-MCP-Server-Pro

本指南介绍如何把 **ChatGPT（GPT）连接到本机运行的 DSH-MCP-Server-Pro**，让 ChatGPT 负责理解需求、规划步骤和决定调用什么工具，让 DSH 负责在本机执行，并把结果返回给 ChatGPT。

> **先选连接方式**
>
> - **ChatGPT 桌面应用**：推荐本机直连，使用 `127.0.0.1`，不需要把 MCP 服务暴露到公网。
> - **ChatGPT 网页版**：网页端运行在远端，不能直接访问你电脑上的 `127.0.0.1`。需要使用 ChatGPT 提供的 Secure MCP Tunnel，或自行配置一个受 HTTPS 和认证保护的远程入口。

## 一、连接前准备

1. 安装并启动 DSH Desktop。
2. 在当前 DSH Profile 中安装并启用 **DSH-MCP-Server-Pro**。
3. 重启 DSH，使插件配置生效。
4. 打开插件设置面板，确认 HTTP 服务已启用，端口和路径分别为 `8790`、`/mcp`（如自行修改过，以面板显示为准）。
5. 确认需要开放给 GPT 的工具组已启用。建议先只开启验证所需的工具，确认连接正常后再逐步开放。

默认 MCP 地址：

```text
http://127.0.0.1:8790/mcp
```

### 获取访问令牌

每次 MCP 请求都必须携带 Bearer Token。令牌来源按以下顺序确定：

1. 插件设置中的 `auth.token`；
2. `$DSH_HOME/dsh-mcp-server-pro/token`；
3. 如果前两者都没有，插件首次运行时会生成令牌并保存到该文件。

优先在插件设置面板中使用**复制客户端配置**功能。它会生成包含当前端点和令牌的配置，不需要手工猜测或拼接令牌。

**令牌等同于本机操作凭证。** 持有令牌的客户端可能读取文件、执行命令和访问会话记录。不要把令牌贴到聊天消息、截图、公开仓库或他人可见的配置文件中。

## 二、方式 A：连接 ChatGPT 桌面应用（推荐）

ChatGPT 桌面应用支持通过 MCP 连接本机服务。它与 Codex CLI、Codex IDE 扩展共用 Codex 主机的 MCP 配置。

### 方法 1：在桌面应用中添加

1. 打开 ChatGPT 桌面应用。
2. 进入 **Settings（设置） → MCP servers**。
3. 选择 **Add server**。
4. 名称填写 `dsh`，传输方式选择 **Streamable HTTP**。
5. URL 填写：

   ```text
   http://127.0.0.1:8790/mcp
   ```

6. 按界面提供的认证选项配置 Bearer Token。
7. 保存后选择 **Restart**，重新加载 MCP 服务列表。
8. 在聊天输入框中输入 `/mcp`，检查是否出现 `dsh`。

### 方法 2：编辑 config.toml

如果桌面应用界面没有提供所需的认证字段，可以编辑 Codex 主机配置文件：

```text
%USERPROFILE%\.codex\config.toml
```

加入以下配置：

```toml
[mcp_servers.dsh]
url = "http://127.0.0.1:8790/mcp"
bearer_token_env_var = "DSH_MCP_SERVER_PRO_TOKEN"
```

推荐通过 Windows 用户环境变量提供令牌，不要把令牌明文写进 TOML 文件。先从插件设置面板复制当前令牌，再在 PowerShell 中执行：

```powershell
[Environment]::SetEnvironmentVariable(
  "DSH_MCP_SERVER_PRO_TOKEN",
  "在这里粘贴当前的令牌",
  "User"
)
```

完全退出并重新启动 ChatGPT 桌面应用，让它读取新环境变量。然后在聊天输入框中输入 `/mcp`，确认 `dsh` 已连接。

如果修改或轮换了令牌，也要同步更新环境变量并重启桌面应用。

## 三、方式 B：连接 ChatGPT 网页版

**注意：网页版不能直接连接 `http://127.0.0.1:8790/mcp`。** 这个地址只代表运行 DSH 的那台电脑。必须先让 ChatGPT 能通过安全的远程入口访问本机 MCP 服务。

### 方案 1：使用 Secure MCP Tunnel

如果你的 ChatGPT 账号或工作区提供 Secure MCP Tunnel，这是优先推荐的远程连接方式。它可以让 ChatGPT 访问私有网络或本机服务，而不必把 MCP 端口直接暴露到公网。

1. 确认 DSH-MCP-Server-Pro 正在运行，且本机地址 `http://127.0.0.1:8790/mcp` 可用。
2. 按照 ChatGPT 工作区提供的 Secure MCP Tunnel 流程，建立一个指向本机 MCP 服务的隧道。
3. 记下隧道提供的 `tunnel_id`，或确认该隧道已出现在 ChatGPT 可选列表中。
4. 打开 ChatGPT 网页版的 **Plugins**。
5. 选择 **＋ → Add custom MCP server**。
6. 填写名称，例如 `DSH Local Agent`。
7. 在 Connection 中选择 **Tunnel**，选择已创建的隧道，或填写 `tunnel_id`。
8. 按服务端认证方式配置认证。DSH 默认使用 Bearer Token；如果界面要求选择认证类型，应选择与 Bearer Token 相匹配的 API Key / Bearer 认证方式，并按界面要求填写令牌。
9. 阅读风险提示，确认后创建插件。
10. 检查 ChatGPT 发现的工具列表，安装该插件。
11. 新建对话，在输入框中输入 `@`，选择刚刚安装的 DSH 插件，再进行测试。

Secure MCP Tunnel 的创建和可用范围由 ChatGPT 产品及工作区权限决定。如果界面没有 Tunnel 选项，不要把本机地址直接填入 Server URL；请改用下面的 HTTPS 远程入口方案，或先确认账号/工作区是否开放了该能力。

### 方案 2：使用自己的 HTTPS 远程入口

也可以通过 Cloudflare Tunnel、反向代理或其他安全隧道，把本机 MCP 服务映射到一个 HTTPS 地址。远程入口必须转发到 DSH 的 MCP 路径，例如：

```text
https://你的受控域名.example/mcp
```

配置要求：

- 远程地址必须使用 HTTPS，路径必须包含 `/mcp`。
- 远程入口应转发到本机 `http://127.0.0.1:8790/mcp`，不要为了方便就把 DSH 监听地址改成 `0.0.0.0` 并直接暴露端口。
- 必须保留 Bearer Token 认证；不要配置成匿名可访问。
- 不要在公开代理日志、访问日志或 URL 查询参数中记录令牌。
- 只允许可信用户访问，并限制可用工具组和操作权限。

然后按上一节的步骤，在 ChatGPT **Plugins → ＋ → Add custom MCP server** 中选择普通 Server URL，填写完整 HTTPS MCP 地址，并配置与服务端一致的认证方式。

> **关于 OAuth：** 本插件支持 OAuth 2.1 Authorization Code + PKCE（S256），优先支持 CIMD，并保留 DCR 作为兼容回退。启用 OAuth 后，MCP 端点只接受 OAuth Access Token，原固定 API Key（Bearer）不再可用于 MCP 登录。OAuth 授权页面使用独立的 **OAuth 管理员密码**，与 API Key 完全分开。管理员密码留空时会自动生成 43 位随机密码，并保存到 `$DSH_HOME/dsh-mcp-server-pro/oauth-admin-password`；设置面板会显示“已设置”，并提供“复制密码”按钮。你也可以手动设置至少 12 个字符的密码。该密码只用于批准客户端，不是 MCP Bearer Token。资源服务器元数据中的 `scopes_supported: []` 是有意设计：本插件不使用 OAuth scopes，因此 ChatGPT 界面没有可选 scope 属于预期，不代表连接失败。Access Token 有效期为一小时；客户端声明并获准使用 `refresh_token` 时，服务端会签发 30 天刷新令牌并在刷新时轮换。Access Token、Refresh Token、已消费 Refresh Token 指纹和撤销状态持久化到 `$DSH_HOME/dsh-mcp-server-pro/oauth-tokens.json`；独立 OAuth 生命周期审计逐行写入 `$DSH_HOME/dsh-mcp-server-pro/oauth-audit.jsonl`，不会记录 Token/授权码/密码明文。DSH 正常重启后未过期令牌会恢复。两个网页同时提交同一个刚轮换的 Refresh Token 时，服务端在 10 秒幂等窗口内返回同一组新令牌，不撤销授权；超过窗口再次提交已消费令牌仍按重放处理并撤销该授权族。

## 四、首次连接测试

连接成功后，先让 GPT 做只读检查，不要一开始就执行文件写入或 Shell 命令。

### 第一步：检查服务信息

向 ChatGPT 发送：

```text
请通过 DSH MCP 连接检查服务状态。先调用 dsh_info，告诉我插件版本、当前启用的工具组、可用的 DSH 服务，以及 MCP 连接是否正常。暂时不要修改任何文件，也不要执行命令。
```

### 第二步：检查会话与 Agent 工具

```text
请列出当前 DSH 会话。选择一个我指定的会话后，调用 dsh_tool_list 查看该会话 Agent 实际可用的工具。只列出工具名称和用途，不要执行任何写操作。
```

`dsh_tool_list` 和 `dsh_tool_call` 都需要明确的 `sessionId`。先通过 `session_list` 找到会话，或在确认后通过 `session_create` 创建新会话，再对该会话查询工具。

### 第三步：验证一次低风险调用

选择一个只读工具，例如 `read`、`glob` 或 `grep`。要求 GPT 先通过 `dsh_tool_list` 确认工具名称和参数 Schema，再调用 `dsh_tool_call`。不要凭空猜测工具名或参数。

## 五、推荐的 GPT 工作约定

如果希望 GPT 负责全部分析和决策，而 DSH 只作为本地执行层，可以把以下内容放进 ChatGPT 的自定义指令，或在开始工作时发送给 GPT：

```text
你是唯一的决策与规划者，DSH-MCP-Server-Pro 是本地执行层。

1. 多步骤任务由你自己分析、拆解和规划，不要把决策重新交给本机 DSH 模型。
2. 开始操作前，先调用 dsh_info 了解当前服务能力；涉及 Agent 工具时，先调用 dsh_tool_list 获取当前会话真实可用的工具和参数 Schema。
3. 通过 dsh_tool_call 直接调用已经列出的工具。工具名、参数必须以实时 Schema 为准，不得猜测。
4. 先读取和检查，再修改；涉及删除、覆盖、提交、外部发布等有影响的操作，先说明影响并取得确认。
5. 每一步执行后检查真实返回结果。失败时分析原因，不得把未执行的操作描述成已完成。
6. 除非我明确要求，否则不要调用 session_prompt，不要触发 DSH 自己的模型推理。
7. 重要工作应先记录到本地文档，再开始执行；结束前验证文件、构建或运行结果。
```

这是一份推荐的工作约定，不是插件强制写入的系统提示。你可以根据自己的工作方式修改，尤其是是否允许 `session_prompt`。

## 六、常见问题

| 现象 | 检查方向 |
| --- | --- |
| ChatGPT 提示无法连接 | 确认 DSH 已启动、插件已启用、HTTP 服务已开启，端口和 `/mcp` 路径正确。 |
| 返回 401 / Unauthorized | 令牌不匹配或已轮换；重新从插件面板复制当前令牌并更新客户端配置。 |
| 网页版连接不上 localhost | 正常现象；网页版需要 Secure MCP Tunnel 或 HTTPS 远程入口。 |
| 已连接但看不到工具 | 检查插件工具组开关、Agent 工具总开关，以及当前 Profile 是否提供对应服务。 |
| 看得到工具但调用失败 | 先调用 `dsh_info` 查看 `toolAvailability` 和 `harnessServices`，再检查会话 ID、工具 Schema、权限和沙箱策略。 |
| 修改配置后没有变化 | 重启 DSH；修改 ChatGPT 桌面 MCP 配置后，也要重启 ChatGPT 应用。网页端修改工具定义后，在插件详情中刷新工具元数据。 |
| OAuth scopes 列表为空 | 这是本插件的预期设计：`scopes_supported` 为空，不需要选择 scope；继续检查 CIMD/DCR 客户端注册和回调流程。 |
| CIMD 客户端元数据获取超时 | DSH 主机需要能通过 HTTPS 访问客户端的 `client_id` 文档。Windows 会尝试读取当前用户的系统代理设置（需 Node 运行时支持代理 Agent）；其他环境可配置 `HTTPS_PROXY` / `ALL_PROXY`。检查 `NO_PROXY` 是否误把目标域名排除；不支持代理 Agent 时需确保主机可直连出站 HTTPS。 |
| OAuth 授权一段时间后失效 | 先检查服务端 OAuth 生命周期审计日志中的 `refresh_token_replay_detected`、`grant_revoked`、`refresh_token_rejected` 和 `token_store_write_failed` 事件；不要只看 Access Token 的一小时过期时间。令牌状态正常持久化，DSH 正常重启后未过期令牌应恢复。 |

## 七、安全建议

- 把 MCP 令牌视为本机管理员级别的敏感凭证，不要公开分享。
- 优先使用 ChatGPT 桌面应用的本机回环连接，或网页版的 Secure MCP Tunnel。
- 不要为了让网页版连接而直接将 `8790` 端口暴露到公网。
- 初次接入时先开放只读能力，确认调用范围后再开放写文件、Shell 等高影响能力。
- 定期检查插件设置中的工具开关、Agent 工具权限、会话范围和审批策略。
- 不要在多人共用的 ChatGPT 对话中粘贴令牌或敏感文件内容。

## 官方参考

- [OpenAI：Connecting custom MCP servers in ChatGPT](https://help.openai.com/en/articles/12584461-connecting-custom-mcp-servers-in-chatgpt)
- [OpenAI：Connect and test your plugin](https://developers.openai.com/plugins/deploy/connect-chatgpt)
- [OpenAI：Model Context Protocol](https://learn.chatgpt.com/docs/extend/mcp)
- [项目 README：安装、认证与工具说明](../README.zh.md)
