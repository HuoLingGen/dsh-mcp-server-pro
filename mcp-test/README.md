# DSH MCP Regression Console

## Start

Prerequisites: Node.js 22.19+ and the DSH MCP endpoint already running with OAuth enabled.

Run 启动调试台.bat, or from this directory:

```powershell
$env:DSH_MCP_ORIGIN = 'http://127.0.0.1:8790'
node .\server.mjs
```

Open http://127.0.0.1:8789/. The helper binds only to 127.0.0.1; it is not a public web server.

If the MCP endpoint uses another origin/port, set DSH_MCP_ORIGIN before starting; set DSH_MCP_PATH if its path is not /mcp. The helper discovers the OAuth issuer and resource from the DSH protected-resource metadata. DSH_OAUTH_ISSUER is an optional explicit override.

## OAuth and transport

- The page performs Dynamic Client Registration, Authorization Code + PKCE (S256), and refresh-token rotation.
- The DSH authorization/password page is opened in a separate popup. The OAuth administrator password is entered only on that DSH page; this console never asks for it.
- A tiny loopback helper is necessary: a file:// page cannot receive the OAuth redirect, and browser cross-origin rules prevent a standalone page from directly calling the local MCP endpoint. The helper serves the static page, receives the registered loopback redirect, and proxies only the MCP and OAuth paths to the configured DSH origin.
- Access and refresh tokens are held in the current tab's sessionStorage. They are not written to disk by this helper. Closing the tab/session clears them. Do not expose the helper to a network interface.
- The helper does not log bearer tokens, OAuth codes, or passwords. It reads the DSH protected-resource metadata at startup/health check and discovers the advertised OAuth issuer and resource automatically; this matters when the local MCP URL is exposed through a separate HTTPS issuer. Set DSH_OAUTH_ISSUER only if discovery must be overridden.

## Recommended regression sequence

1. Start the helper and check the “代理正常” indicator.
2. Click OAuth 登录, approve the DSH client on the DSH authorization page, then return to the console.
3. Click 初始化 MCP. Check that tools/list succeeds and the expected tool list is displayed.
4. Click 创建新会话. Use a dedicated test cwd if desired; leave it blank to use DSH's default working directory. Keep the returned session id for evidence.
5. In Safe Tool Loop, select a small read-only set first (session_status, session_messages, session_queue, dsh_info). Run 10 cycles serially. Then increase cycles and concurrency.
6. For the wake-up regression, choose a one-shot callback delay of 5 seconds, select several read-only tools, and run 后台回调 + 工具循环并发. The scheduled delivery is real and may trigger the DSH model; it is not a synthetic event. Keep the loop running long enough for the scheduled delivery to occur.
7. While the loop is running, click 发送 UI 消息 to queue an asynchronous session_prompt with wait=false into the same session. This is the MCP-facing way to submit a user message and let DSH start/queue a model turn; this MCP tool surface does not expose a standalone transcript-only session_add_text_message operation.
8. After callback and loop completion, query session_status, session_messages, and session_queue. Export the JSON log.

## Safety model

- Automatic loops admit only tools whose MCP annotations explicitly say readOnlyHint: true and do not say destructiveHint: true. Unknown or unannotated tools are excluded.
- Manual single calls can select any listed tool, but non-read-only calls require an explicit confirmation checkbox.
- The loop is capped at 200 rounds and concurrency 8. Start with concurrency 1. Stop-on-error is enabled by default.
- schedule_create is deliberately a separate button, not part of the automatic loop. It creates a real Host-level one-shot scheduled task and may cause model inference. It is not automatically removed afterward.
- session_prompt sends a real user prompt to DSH. It can start a model turn and incur model usage. The default sample text asks the model not to call tools or modify anything, but this is an instruction, not a hard sandbox guarantee.

## What to verify in the DSH trace

For each run, retain the exported JSON and the DSH session id. In the DSH session trace, check:

- Every externally initiated tool call has a corresponding tool call/result record (including errors).
- No duplicated turn/start or step/start appears for an already active turn/step.
- The background schedule delivery is visible in the target session and has a clear turn/step attribution.
- Tool calls made while the background wake-up is being processed are not silently omitted.
- Each turn/step lifecycle closes once, and the next user/UI prompt starts a new valid turn when appropriate.
- The console log reports the actual MCP response for every call; HTTP errors and MCP tool errors remain visible.

## Limits

This is a user-operated regression harness, not a synthetic MCP server or a full MCP SDK implementation. It currently uses Streamable HTTP request/response calls and does not subscribe to resource notifications/SSE feeds. It therefore verifies direct MCP tool calls and the durable DSH trace after the fact, not every push notification path. The browser console has not yet been live-tested against the running DSH OAuth instance in this work session; complete one supervised run before relying on it for repeated production regression.

## Additional direct diagnostics and safe Agent tools

- **Command-line probe:** after creating a test session, use the new environment-probe panel. It calls the MCP `shell_run` tool with the PowerShell command shown in the editor, uses the configured session cwd when supplied, and records the complete response in the exported console log. The default probe only reports time, cwd, PowerShell/Node/npm versions, directory entries, and the two local test ports. It is not a command sandbox; do not enter destructive commands.
- **Agent safe tools:** click `获取安全工具列表` to call `dsh_tool_list` for the current DSH session. The console only exposes the explicit read-only allowlist `read`, `glob`, and `grep`; these tools inspect files and do not write them. Select one, review/edit its JSON arguments, then click `调用选中工具` to call `dsh_tool_call`. The tool list and every result are recorded in the JSON log.
- The allowlist is intentionally narrow. It does not infer safety from a tool name supplied by the page, and it does not expose shell or write tools through the Agent safe-tool panel.