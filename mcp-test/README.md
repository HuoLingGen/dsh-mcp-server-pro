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
4. Enter the absolute Workspace directory (defaults to this `mcp-test` folder), then click 创建会话并执行列表命令. The button calls `workspace_list` first. If the exact path is not registered, it calls `workspace_create` to register it (and creates the directory if it does not exist); if already registered, creation is skipped. It then calls `session_create` with the resolved `workspaceId`, `dsh_tool_list`, and `dsh_tool_call` using the listed `pwsh` tool with `Get-ChildItem`. Thus existing workspaces use four MCP tool calls; new workspaces use five. No DSH model prompt is submitted. Keep the returned session id and output for evidence.
5. In Safe Tool Loop, the curated task set combines annotated MCP read-only tools, Agent `read`/`glob`/`grep`, and fixed PowerShell/Git/Node/npm/port/process diagnostics. Review the checked tasks, then start with 2 rounds and concurrency 2; every request and response is retained in the log.
6. Run the three controls independently: start the safe tool loop (configured tools are called in order for each round, with the selected worker concurrency); click 发起一个有回调的后台任务 to start a real `pwsh` background job that waits a random 3–6 seconds and then exits; click 停止循环 to stop only the tool loop. The background task completion is delivered by DSH's tool-job callback path (`source.kind=tool-jobs`), not by a direct prompt or a scheduled user message. The two operations can therefore overlap without a combined scenario button.
7. While the loop is running, independently test 直接插入用户对话 and 直接插入AI对话 (transcript-only `session_add_text_message` calls), or use 下发Agent委托指令 (`session_prompt`, wait=false) when you intentionally want DSH to run an Agent turn.
8. When the background job completes, the console automatically queries `session_status`, `session_messages` (including tool calls/results), and `session_queue`; the same snapshot is rendered in the session result panel. Export the JSON log after the loop finishes.

## Safety model

- Automatic loops admit MCP tools only when annotations explicitly say readOnlyHint: true and do not say destructiveHint: true. After `dsh_tool_list`, the loop also exposes Agent `read`, `glob`, and `grep`, plus fixed read-only `pwsh` presets for current directory, file listing, Git status/diff check, Node/npm versions, local test ports, and top CPU processes. Arbitrary shell commands are not admitted.
- Manual single calls can select any listed tool, but non-read-only calls require an explicit confirmation checkbox.
- The loop is capped at 200 rounds and concurrency 8. The initial values are 2 rounds and concurrency 2. Stop-on-error is enabled by default; each task's arguments, result, and error are retained in the JSON log.
- The background callback button invokes the session-scoped `pwsh` tool with `run_in_background: true`. Its command waits a random 3–6 seconds and prints a marker; DSH reports completion through its tool-job callback path. The console waits with `job_output`, then automatically reads session status, transcript/tool trace, and inbox queue. It does not submit a model prompt or modify files.
- `session_add_text_message` is exposed through `dsh_tool_call` as two transcript-only operations: `role=user` (直接插入用户对话) and `role=assistant` (直接插入AI对话). It records already-produced text and does not invoke the model. `session_prompt` is separately labeled 下发Agent委托指令; it submits a real instruction to DSH and can start a model turn and incur model usage.

## What to verify in the DSH trace

For each run, retain the exported JSON and the DSH session id. In the DSH session trace, check:

- Every externally initiated tool call has a corresponding tool call/result record (including errors).
- No duplicated turn/start or step/start appears for an already active turn/step.
- The background tool-job completion notification is visible in the target session as a `tool-jobs` inbox message and has a clear turn/step attribution.
- Tool calls made while the background wake-up is being processed are not silently omitted.
- Each turn/step lifecycle closes once, and the next user/UI prompt starts a new valid turn when appropriate.
- The console log reports the actual MCP response for every call; HTTP errors and MCP tool errors remain visible.

## Limits

This is a user-operated regression harness, not a synthetic MCP server or a full MCP SDK implementation. It currently uses Streamable HTTP request/response calls and does not subscribe to resource notifications/SSE feeds. It therefore verifies direct MCP tool calls and the durable DSH trace after the fact, not every push notification path. The browser console has not yet been live-tested against the running DSH OAuth instance in this work session; complete one supervised run before relying on it for repeated production regression.

## Additional direct diagnostics and safe Agent tools

- **Command-line probe:** after creating a test session, use the environment-probe panel. It calls MCP `shell_run` with the PowerShell command and passes the configured directory using the documented `cwd` parameter. The returned stdout/stderr/result is rendered in the panel and retained in the exported log. The default probe reports time, cwd, PowerShell/Node/npm versions, directory entries, and the two local test ports.
- **Agent safe tools:** click `获取安全工具列表` to call `dsh_tool_list` for the current DSH session. The manual safe-tool selector exposes `read`, `glob`, and `grep`. The loop additionally adds fixed `pwsh` presets for directory/file listing, Git status and diff checks, Node/npm versions, local test ports, and top CPU processes when `pwsh` is available. These are fixed commands, not arbitrary shell input. Re-loading the Agent list replaces the old dynamic entries instead of duplicating them. Results are rendered in their own panels and retained in the exported log.
- The allowlist is intentionally narrow. It does not infer safety from a tool name supplied by the page, and it does not expose shell or write tools through the Agent safe-tool panel.