<h1 align="center"><strong>DSH-MCP-Server-Pro</strong></h1>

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
  <a href="https://modelcontextprotocol.io/"><img src="https://img.shields.io/badge/MCP-server-8B5CF6" alt="MCP server"></a>
  <a href="https://github.com/topics/dsh-plugin"><img src="https://img.shields.io/badge/DSH-plugin-4B8BBE" alt="DSH plugin"></a>
</p>

**dsh-mcp-server-pro** 将完整的 DeepSeek Harness（DSH）Agent 作为 MCP Server 暴露给外部 AI 客户端。Claude Code、Codex、ChatGPT 或其他 MCP 客户端可以通过标准协议连接本机 DSH，创建和管理会话、读写文件、执行命令，并在 DSH 自己的权限策略与沙箱中完成工作。

它的核心设计是：**外部 AI 负责理解目标、规划步骤和选择工具；DSH 负责本地执行。** 调用方可以先用 `dsh_tool_list` 获取当前 Agent 可用工具，再通过 `dsh_tool_call` 直接执行指定工具，不必额外启动 DSH 模型推理。`session_prompt` 仍可按需使用。

## 核心能力

- **MCP 接入：** 提供 Streamable HTTP 服务。
- **会话与工作区：** 创建、查询、组织 DSH 会话和工作区，支持 worktree。
- **本地执行：** 访问文件、运行命令，并调用 DSH Agent 已注册的工具。
- **权限管理：** 设置面板可管理工具与 Skill 的允许/禁止策略；执行仍受 DSH 沙箱和审批策略约束。
- **可观察性：** 支持执行轨迹、会话事件推送、任务状态与用量查询。
- **身份认证：** 默认使用 Bearer Token；可选启用 OAuth 2.1 授权流程。

## 安装

推荐从 npm 安装已构建版本：

```bash
dsh plugin --profile <名称> add @huolinggen/dsh-mcp-server-pro
```

安装后重启对应 DSH profile。也可以从 GitHub 源码或 release tarball 安装；源码安装涉及构建脚本授权等额外步骤，完整说明见[详细安装与配置指南](docs/README-DETAILS.zh.md#安装)。

## 连接客户端

默认 MCP 地址为 `http://127.0.0.1:8790/mcp`，请求需携带 Bearer Token。Token 未手动配置时，首次运行会生成并保存在 `$DSH_HOME/dsh-mcp-server-pro/token`。

- ChatGPT 连接步骤：见[GPT / ChatGPT 连接指南](docs/GPT连接指南.md)。
- HTTP 客户端：在 MCP 配置中填写服务 URL 和 `Authorization: Bearer <token>` 请求头。
- stdio 客户端：使用包内 `dsh-mcp-server-pro` 桥接命令。
- 公网访问：建议使用 HTTPS；需要时可启用 OAuth。不要把 Token 放进公开日志或分享给不可信客户端。

## 配置

以下是默认配置示例。profile 中的 `cordis.patch.yml` 按插件 ID 覆盖配置；覆盖时 `config` 对象是整体替换，不是深度合并。省略 `auth.token` 可使用自动生成的本地 Token。

```yaml
- id: dsh-mcp-server-pro
  name: dsh-mcp-server-pro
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
      files: true
      shell: true
      agentTools: true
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

## 作者与许可证

作者：**火灵根李长老**

许可证：MIT。项目基于 [xiseliuli/dsh-as-mcp](https://github.com/xiseliuli/dsh-as-mcp) 继续开发。
