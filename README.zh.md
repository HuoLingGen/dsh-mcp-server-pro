<p align="center">
<picture>
  <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/HuoLingGen/dsh-mcp-server-pro/main/assets/logo-dark.svg">
  <img src="https://raw.githubusercontent.com/HuoLingGen/dsh-mcp-server-pro/main/assets/logo-light.svg" width="180" alt="DSH-MCP-Server-Pro">
</picture>
</p>

<p align="center"><a href="README.md">English</a> | <a href="README.zh.md">中文</a></p>

<p align="center">
  <a href="https://github.com/huolinggen/dsh-mcp-server-pro/actions/workflows/ci.yml"><img src="https://github.com/huolinggen/dsh-mcp-server-pro/actions/workflows/ci.yml/badge.svg" alt="CI"></a>
  <a href="https://github.com/huolinggen/dsh-mcp-server-pro/stargazers"><img src="https://img.shields.io/github/stars/huolinggen/dsh-mcp-server-pro?style=flat" alt="GitHub stars"></a>
  <a href="https://github.com/huolinggen/dsh-mcp-server-pro/network/members"><img src="https://img.shields.io/github/forks/huolinggen/dsh-mcp-server-pro?style=flat" alt="GitHub forks"></a>
  <a href="https://github.com/huolinggen/dsh-mcp-server-pro/issues"><img src="https://img.shields.io/github/issues/huolinggen/dsh-mcp-server-pro?style=flat" alt="GitHub issues"></a>
  <a href="https://github.com/huolinggen/dsh-mcp-server-pro/commits/main"><img src="https://img.shields.io/github/last-commit/huolinggen/dsh-mcp-server-pro?style=flat" alt="Last commit"></a>
  <a href="https://github.com/huolinggen/dsh-mcp-server-pro/releases"><img src="https://img.shields.io/github/v/release/huolinggen/dsh-mcp-server-pro?label=release&color=2f81f7" alt="Release"></a>
  <a href="https://www.npmjs.com/package/@huolinggen/dsh-mcp-server-pro"><img src="https://img.shields.io/npm/v/%40huolinggen%2Fdsh-mcp-server-pro?label=npm" alt="npm version"></a>
  <a href="https://www.npmjs.com/package/@huolinggen/dsh-mcp-server-pro"><img src="https://img.shields.io/npm/dw/%40huolinggen%2Fdsh-mcp-server-pro?label=downloads%2Fweek" alt="npm weekly downloads"></a>
  <a href="LICENSE"><img src="https://img.shields.io/github/license/huolinggen/dsh-mcp-server-pro?color=3fb950" alt="License: MIT"></a>
  <a href="https://www.typescriptlang.org/"><img src="https://img.shields.io/badge/TypeScript-5.9-3178C6?logo=typescript&logoColor=white" alt="TypeScript"></a>
  <a href="https://nodejs.org/"><img src="https://img.shields.io/badge/node-%5E22.19.0%20%7C%7C%20%3E%3D24-339933?logo=nodedotjs&logoColor=white" alt="Node"></a>
  <a href="https://m8ven.ai/mcp/huolinggen/dsh-mcp-server-pro?s=docs" rel="noopener"><img src="https://m8ven.ai/badge/mcp/huolinggen/dsh-mcp-server-pro?variant=verified" alt="M8ven Verified" height="20"></a>
  <a href="https://modelcontextprotocol.io/"><img src="https://img.shields.io/badge/MCP-server-8B5CF6" alt="MCP server"></a>
  <a href="https://github.com/topics/dsh-plugin"><img src="https://img.shields.io/badge/DSH-plugin-4B8BBE" alt="DSH plugin"></a>
</p>

**dsh-mcp-server-pro** 将完整的 DeepSeek Harness（DSH）Agent 作为 MCP Server 暴露给外部 AI 客户端。Claude Code、Codex、ChatGPT 网页版或其他 MCP 客户端可以通过标准 MCP 协议连接本机 DSH，创建和管理会话、读写文件、执行命令，并在 DSH 自己的权限策略与沙箱中完成工作。

它既可以用于 Agent 与 Agent 之间的协作，也可以作为一个**无头的纯执行端**，完全由外部 AI 指挥（尤其适合直接通过 ChatGPT 网页版使用）。
**它可以替代 WebCodex 在远程连接、调度和驱动本机 DSH Agent 这一环节的作用**：外部 AI 助手直接通过标准 MCP 协议调用本机完整的 DSH 能力，不必再依赖 WebCodex 充当这一层远程执行入口。DSH 原有的 Agent、工具体系、会话和权限机制仍由 DSH 自身提供。

MCP 端点运行在 DSH 宿主进程**内部**，因此通过 MCP 创建的会话就是真正的 DSH 会话：它会实时出现在
DSH 界面中，运行在 DSH 沙箱内，并受与你在 DSH 中直接操作时相同的权限策略约束。Agent 本身没有任何部分
被重新实现。

同时内置可选的 OAuth 2.1 授权服务器能力，基于 OAuth 2.0 授权框架，支持资源元数据（RFC 9728）、授权服务器发现（RFC 8414）、动态客户端注册，以及授权码流程和 PKCE S256。

## 核心能力与设计理念

它的核心设计是：**外部 AI 负责理解目标、规划步骤和选择工具；DSH 负责本地执行。** 调用方可以先用 `dsh_tool_list` 获取当前 Agent 可用工具，再通过 `dsh_tool_call` 直接执行指定工具，不必额外启动 DSH 自有大模型推理。`session_prompt` 仍可按需开放使用本地大模型。



- **MCP 接入：** 提供 Streamable HTTP 服务。
- **会话与工作区：** 创建、查询、组织 DSH 会话和工作区，支持 worktree。
- **本地执行：** 访问文件、运行命令，并调用 DSH Agent 已注册的工具。
- **工具开关：** 设置面板可精细化管理工具与 Skill 的允许/禁止策略；精确到每一个名字，开关实时生效。
- **权限管理：** 所有工具与 Skill 的执行仍受 DSH 沙箱和审批策略约束。
- **可观察性：** 支持执行轨迹、会话事件推送、任务状态与用量查询，并融入 DSH 原生 UI。
- **MCP Events / GPT 消息旁路：** 提供 `dsh.message.created` Webhook 事件，可通过 `events/list`、`events/subscribe`、`events/unsubscribe` 管理订阅。DSH 界面中发出的 `to-gpt` 消息会进入对应会话的 `dsh://session/{sessionId}/outbox` 资源；Webhook 仅发送消息 ID、资源 URI 和序号，客户端再按会话读取内容，不会返回其他会话的聊天历史。
- **身份认证：** 默认使用 Bearer Token；可选启用 OAuth 2.1 授权流程。

面向 Web ChatGPT / MCP 客户端时，可以采用以下**可选操作约定**。它是使用建议，不会写入或覆盖 DSH 内置的 MCP instructions；其他客户端也可以按自己的编排方式使用本项目：

```text
DSH 是本地执行层，ChatGPT 是决策与规划方。开始前查询 dsh_tool_list 和 skill_list。
由 ChatGPT 自行规划多步任务，并通过 dsh_tool_call 直接执行选定工具。
不要调用 session_prompt，除非明确需要 DSH 自身模型参与推理。
每一步执行后检查结果；单个工具失败不代表直连通道不可用。
```

## 工作原理

```mermaid
flowchart LR
  subgraph clients["任意 MCP 客户端"]
    direction TB
    c1["Claude Code"]
    c2["Codex"]
    c3["另一个 DSH"]
    c4["CI 任务"]
    c5["你自己的脚本"]
  end

  subgraph host["DSH 宿主进程"]
    direction TB
    plugin["dsh-mcp-server-pro<br/>（本插件）"]
    tools["workspace_* · session_*<br/>file_* · shell_* · dsh_tool_*"]
    services["harness 自己的服务<br/>workspace · session · fs · shell"]
    plugin --> tools --> services
  end

  clients -- "Streamable HTTP 或 stdio<br/>bearer token" --> plugin
```

## 安装

推荐从 npm 安装已构建版本：

```bash
dsh plugin --profile <名称> add @huolinggen/dsh-mcp-server-pro
```

安装后重启对应 DSH profile。也可按[详细安装与配置指南](docs/README-DETAILS.zh.md#安装)从 GitHub 源码或 Release tarball 安装；源码安装涉及构建脚本授权等额外步骤。

从源码 checkout 中执行时，等价命令为 `pnpm dsh plugin --profile <名称> add @huolinggen/dsh-mcp-server-pro`。

**从 GitHub：**

```bash
dsh plugin --profile <名称> add github:huolinggen/dsh-mcp-server-pro
```

## 连接客户端

默认 MCP 地址为 `http://127.0.0.1:8790/mcp`，请求需携带 Bearer Token。Token 未手动配置时，首次运行会生成并保存在 `$DSH_HOME/dsh-mcp-server-pro/token`。

- ChatGPT 连接步骤：见[GPT / ChatGPT 连接指南](docs/GPT连接指南.md)。
- HTTP 客户端：在 MCP 配置中填写服务 URL 和 `Authorization: Bearer <token>` 请求头。
- stdio 客户端：使用包内 `dsh-mcp-server-pro` 桥接命令。

### 可选 OAuth 2.1（OAuth 2.0 授权框架）认证

OAuth **默认关闭**。可以在设置面板的「OAuth 认证」分组打开，也可以配置：

```yaml
oauth:
  enabled: true
  issuer: https://mcp.example.com
```

`issuer` 必须填写客户端实际访问的公开基础 origin，不带路径；公网部署必须使用 HTTPS，只有 localhost/loopback 开发环境允许 HTTP，且 loopback issuer 要求监听地址也绑定 loopback。使用插件自有监听器时，`http.port` 必须固定；只有同时启用 DSH Web Server 挂载时才允许 `port: 0`。MCP 端点必须通过插件监听器或 DSH Web Server 挂载对客户端可达。

内置授权服务器实现 MCP 资源元数据（RFC 9728）、授权服务器发现（RFC 8414）、CIMD 与 DCR 客户端注册、授权码流程、PKCE S256，以及绑定 MCP resource 的不透明 Bearer Token。浏览器授权页使用独立的 OAuth 管理员密码验证操作员，与 `auth.token` 完全分开。管理员密码留空时会自动生成 43 位随机密码并持久化；设置面板可点击“复制密码”取得原始值。手动设置的密码至少 12 个字符。客户端注册信息保存在 `$DSH_HOME/dsh-mcp-server-pro/oauth-clients.json`；Access Token、Refresh Token 及撤销状态保存在 `$DSH_HOME/dsh-mcp-server-pro/oauth-tokens.json`，DSH 重启后会恢复未过期的令牌状态。Access Token 有效期为一小时，Refresh Token 有效期为 30 天；授权码和待处理的授权事务仅保存在内存中。

固定 API Key 使用现有 `auth.token` 配置；OAuth 关闭时，客户端通过 `Authorization: Bearer <API Key>` 发送。留空时使用 DSH 生成并持久化的令牌。**启用 OAuth 后，MCP 端点只接受 OAuth Access Token，固定 API Key 不再被接受**；关闭 OAuth 后恢复固定 API Key 认证。OAuth 管理员密码只用于授权页面批准客户端，不是 MCP 访问令牌。

### 安全提示

- 公网访问建议使用 HTTPS；需要时可启用 OAuth。不要把 Token 写入公开日志或分享给不可信客户端。

## 配置

以下是常用配置示例。profile 中的 `cordis.patch.yml` 按插件 ID 覆盖配置；覆盖时 `config` 对象是整体替换，不是深度合并。示例未列出的字段由插件默认值补齐；省略 `auth.token` 可使用自动生成的本地 Token。

以下示例对应 `~/.dsh/profiles/desktop/cordis.patch.yml`。如果使用其他 profile，请将路径中的 `desktop` 替换为对应 profile 名称。

```yaml
- id: dsh-mcp-server-pro
  name: '@huolinggen/dsh-mcp-server-pro'
  config:
    http:
      enabled: true
      host: 127.0.0.1
      port: 8790
      path: /mcp
      mountOnWebServer: false
    oauth:
      enabled: false
      issuer: ''
      adminPassword: ''
    tools:
      workspace: true
      session: true
      sessionPrompt: true
      files: true
      shell: true
      agentTools: true
      trace: true
      usage: true
    agentTools:
      allow: []
      deny: []
    session:
      agentPreset: ''
      provider: ''
      model: ''
      promptTimeoutMs: 900000
      scope: all
    limits:
      maxReadBytes: 1048576
      shellTimeoutMs: 120000
      agentToolTimeoutMs: 120000
    approval:
      policy: inherit
```

`session.scope: owned` 可将会话类工具限制在本端点创建或 fork 的会话及其子 Agent 会话范围内。文件、Shell 和 Agent 工具仍由各自开关及 DSH 沙箱策略控制。更多配置项、OAuth 参数、设置面板说明和安全边界见[详细配置指南](docs/README-DETAILS.zh.md#配置)。

## 文档

- [完整功能与工具说明](docs/README-DETAILS.zh.md)
- [GPT / ChatGPT 连接指南](docs/GPT连接指南.md)
- [能力边界与工具清单](docs/CAPABILITY-GAPS.md)
- [安全审计记录](docs/SECURITY-AUDIT.md)
- [贡献指南](CONTRIBUTING.md)

## 开发

```bash
pnpm install
pnpm build       # tsdown -> lib/
pnpm typecheck   # tsc --noEmit
pnpm test        # vitest
```

## 作者与许可证

作者：**火灵根李长老**

许可证：MIT。项目基于 [xiseliuli/dsh-as-mcp](https://github.com/xiseliuli/dsh-as-mcp) 继续开发。

## 参与贡献

提交贡献前需要同意[贡献者许可协议（CLA）](CONTRIBUTOR_LICENSE_AGREEMENT.md)。具体流程和本地检查要求见 [CONTRIBUTING.md](CONTRIBUTING.md)。
