<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/HuoLingGen/dsh-mcp-server-pro/main/assets/logo-dark.svg">
    <img src="https://raw.githubusercontent.com/HuoLingGen/dsh-mcp-server-pro/main/assets/logo-light.svg" width="180" alt="DSH MCP Server Pro">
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
  <a href="https://nodejs.org/"><img src="https://img.shields.io/badge/node-%5E22.19.0%20%7C%7C%20%3E%3D24-339933?logo=nodedotjs&logoColor=white" alt="Node.js"></a>
  <a href="https://m8ven.ai/mcp/huolinggen/dsh-mcp-server-pro?s=docs" rel="noopener"><img src="https://m8ven.ai/badge/mcp/huolinggen/dsh-mcp-server-pro?variant=verified" alt="M8ven Verified" height="20"></a>
  <a href="https://modelcontextprotocol.io/"><img src="https://img.shields.io/badge/MCP-server-8B5CF6" alt="MCP server"></a>
  <a href="https://github.com/topics/dsh-plugin"><img src="https://img.shields.io/badge/DSH-plugin-4B8BBE" alt="DSH plugin"></a>
</p>

**dsh-mcp-server-pro** exposes the complete DeepSeek Harness (DSH) Agent as an MCP Server. External AI clients such as Claude Code, Codex, ChatGPT on the web, and other MCP-compatible applications can connect to a local DSH instance through the standard MCP protocol to create and manage sessions, access files, run commands, and use registered Agent tools — all within DSH's own permission policies and sandbox.

It supports both agent-to-agent collaboration and a **headless execution endpoint** directed entirely by an external AI assistant.

**It can replace WebCodex in the remote connection, orchestration, and execution path to a local DSH Agent.** External assistants invoke DSH's native capabilities directly over MCP; the Agent, tool registry, sessions, and permission model remain native to DSH.

The MCP endpoint runs **inside** the DSH host process. Sessions created through MCP are real DSH sessions: they appear live in the DSH UI, run inside the DSH sandbox, and are subject to the same permission policies as sessions operated directly in DSH. The Agent itself is not reimplemented.

An optional OAuth 2.1 authorization server is also included. It is based on the OAuth 2.0 authorization framework and supports resource metadata (RFC 9728), authorization-server discovery (RFC 8414), dynamic client registration, and authorization-code flow with PKCE S256.

## Core capabilities and design

The core principle is: **the external AI understands the goal, plans the work, and selects tools; DSH performs local execution.** A caller can first use <code>dsh_tool_list</code> to inspect the tools available to the current Agent, then invoke a selected tool directly through <code>dsh_tool_call</code> without starting another DSH model turn. <code>session_prompt</code> remains available when the local DSH model is intentionally needed.

- **MCP connectivity:** Streamable HTTP server.
- **Sessions and workspaces:** Create, inspect, and organize DSH sessions and workspaces, including worktree support.
- **Local execution:** Access files, run commands, and invoke tools registered by the DSH Agent.
- **Tool controls:** Fine-grained allow/deny policies for tools and Skills in the settings panel; individual names can be controlled and changes take effect immediately.
- **Permission management:** Tool and Skill execution remains subject to DSH sandbox and approval policies.
- **Observability:** Execution traces, session event delivery, task status, and usage queries, integrated with the native DSH UI.
- **MCP Events / GPT message side channel:** Provides the <code>dsh.message.created</code> webhook event. Subscriptions can be managed with <code>events/list</code>, <code>events/subscribe</code>, and <code>events/unsubscribe</code>. Messages sent as <code>to-gpt</code> in the DSH UI are exposed through the corresponding session resource <code>dsh://session/{sessionId}/outbox</code>. Webhooks carry only the message ID, resource URI, and sequence number; clients read the message from that session resource rather than receiving other sessions' chat history.
- **Authentication:** Bearer Token by default, with an optional OAuth 2.1 authorization flow.

For Web ChatGPT and other MCP clients, the following is an **optional operating convention**. It is usage guidance only; it does not modify or override DSH's built-in MCP instructions. Other clients can orchestrate the tools in their own way:

~~~text
DSH is the local execution layer; ChatGPT handles decisions and planning. Start by querying dsh_tool_list and skill_list.
Plan multi-step work yourself and execute selected tools directly with dsh_tool_call.
Do not call session_prompt unless DSH's own model is explicitly needed.
Inspect each execution result; one tool failure does not mean the direct channel is unavailable.
~~~

## How it works

~~~mermaid
flowchart LR
  subgraph clients["Any MCP client"]
    direction TB
    c1["Claude Code"]
    c2["Codex"]
    c3["another DSH"]
    c4["a CI job"]
    c5["your own script"]
  end

  subgraph host["DSH host process"]
    direction TB
    plugin["dsh-mcp-server-pro<br/>(this plugin)"]
    tools["workspace_* · session_*<br/>file_* · shell_* · dsh_tool_*"]
    services["the harness's own services<br/>workspace · session · fs · shell"]
    plugin --> tools --> services
  end

  clients -- "Streamable HTTP or stdio<br/>Bearer Token" --> plugin
~~~

## Install

The recommended installation method is the published npm package:

~~~bash
dsh plugin --profile <name> add @huolinggen/dsh-mcp-server-pro
~~~

Restart the corresponding DSH profile after installation. For installation from GitHub source or a Release tarball, see the [detailed installation and configuration guide](docs/README-DETAILS.md#install). Source installation requires additional steps, including build-script approval.

When running the command from a source checkout, the equivalent command is <code>pnpm dsh plugin --profile &lt;name&gt; add @huolinggen/dsh-mcp-server-pro</code>.

**From GitHub:**

~~~bash
dsh plugin --profile <name> add github:huolinggen/dsh-mcp-server-pro
~~~

## Connect a client

The default MCP endpoint is <code>http://127.0.0.1:8790/mcp</code>. Requests must include a Bearer Token. If no token is configured manually, the first run generates one and stores it at <code>$DSH_HOME/dsh-mcp-server-pro/token</code>.

- **ChatGPT:** Follow the [GPT / ChatGPT connection guide](docs/GPT连接指南.md).
- **HTTP clients:** Set the service URL in the MCP configuration and send <code>Authorization: Bearer &lt;token&gt;</code> as a request header.
- **stdio clients:** Use the bundled <code>dsh-mcp-server-pro</code> bridge command.

### Optional OAuth 2.1 authentication (OAuth 2.0 authorization framework)

OAuth is **disabled by default**. Enable it in the settings panel under **OAuth authentication**, or configure:

~~~yaml
oauth:
  enabled: true
  issuer: https://mcp.example.com
~~~

<code>issuer</code> must be the public base origin used by the client, without a path. Public deployments must use HTTPS. HTTP is allowed only for localhost/loopback development, and a loopback issuer requires the listener to bind to a loopback address. When using the plugin's own listener, <code>http.port</code> must be fixed; <code>port: 0</code> is allowed only when the DSH Web Server mount is also enabled. The MCP endpoint must be reachable through the plugin listener or the DSH Web Server mount.

The built-in authorization server implements MCP resource metadata (RFC 9728), authorization-server discovery (RFC 8414), CIMD and DCR client registration, authorization-code flow, PKCE S256, and opaque Bearer Tokens bound to the MCP resource. The browser authorization page uses a separate OAuth administrator password, independent of <code>auth.token</code>. If left empty, a random 43-character password is generated and persisted; the settings panel provides a **Copy password** button. Manually configured passwords must contain at least 12 characters. Client registrations are stored in <code>$DSH_HOME/dsh-mcp-server-pro/oauth-clients.json</code>. Access Tokens, Refresh Tokens, and revocation state are stored in <code>$DSH_HOME/dsh-mcp-server-pro/oauth-tokens.json</code>; unexpired token state is restored after a DSH restart. Access Tokens expire after one hour and Refresh Tokens after 30 days. Authorization codes and pending authorization transactions remain in memory.

The fixed API key uses the existing <code>auth.token</code> setting and is sent as <code>Authorization: Bearer &lt;API key&gt;</code> when OAuth is disabled. If the setting is empty, the DSH-generated token is persisted and used. **When OAuth is enabled, the MCP endpoint accepts OAuth Access Tokens only; the fixed API key is rejected.** Disabling OAuth restores fixed API-key authentication.

### Security notes

- Use HTTPS for public access and enable OAuth when appropriate. Do not write tokens to public logs or share them with untrusted clients.

## Configuration

The following is a common configuration example. In a profile, <code>cordis.patch.yml</code> overrides configuration by plugin ID. The <code>config</code> object is replaced as a whole rather than deep-merged. Fields omitted from this example use plugin defaults; omit <code>auth.token</code> to use the automatically generated local token.

The example corresponds to <code>~/.dsh/profiles/desktop/cordis.patch.yml</code>. If you use another profile, replace <code>desktop</code> in the path with that profile name.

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

<code>session.scope: owned</code> restricts session tools to sessions created or forked by this endpoint and their child Agent sessions. File, Shell, and Agent tools remain controlled by their respective switches and DSH sandbox policies. For all configuration options, OAuth parameters, settings-panel details, and security boundaries, see the [detailed configuration guide](docs/README-DETAILS.md#configuration).

## Documentation

- [Detailed features and tool reference](docs/README-DETAILS.md)
- [Chinese detailed reference](docs/README-DETAILS.zh.md)
- [GPT / ChatGPT connection guide](docs/GPT连接指南.md) (Chinese)
- [Capability boundaries and tool inventory](docs/CAPABILITY-GAPS.md)
- [Security audit](docs/SECURITY-AUDIT.md)
- [Contributing guide](CONTRIBUTING.md)

## Development

~~~bash
pnpm install
pnpm build       # tsdown -> lib/
pnpm typecheck   # tsc --noEmit
pnpm test        # vitest
~~~

## Author and license

Author: **火灵根李长老**

License: MIT. This project continues development from [xiseliuli/dsh-as-mcp](https://github.com/xiseliuli/dsh-as-mcp).

## Contributing

Contributions require agreement to the [Contributor License Agreement](CONTRIBUTOR_LICENSE_AGREEMENT.md). See [CONTRIBUTING.md](CONTRIBUTING.md) for the workflow and local checks.
