# Changelog

All notable changes to DSH MCP Server Pro, newest first. Versions follow SemVer; the
plugin is pre-1.0, so a minor bump is a feature and a patch is a fix or docs.

A Chinese summary of every release lives in [CHANGELOG.zh.md](./CHANGELOG.zh.md);
this file stays the authoritative record.

## 0.70.4

- **Durable OAuth lifecycle audit.** Appends allow-listed, secret-free OAuth lifecycle events to `$DSH_HOME/dsh-mcp-server-pro/oauth-audit.jsonl`, rotates the active file at 10 MiB, and refuses symlink or non-regular audit targets. Audit write failures remain diagnostic-only and do not interrupt OAuth requests.
- **Trace recovery across inbox wake-ups.** Preserves external MCP tool-call/result records when a DSH next-turn inbox message wakes an Agent, avoids treating approval/control notices as new turns, and defers trace writes until the active DSH turn can be handled safely. Adds regression coverage for concurrent calls, failed calls, duplicate lifecycle boundaries, and background tool-job wake-ups.
- **MCP regression console.** Adds a loopback-only OAuth regression console with a constrained read-only tool loop, explicit manual-call confirmation, background-job callback testing, and post-run session trace/status/queue inspection. It does not test SSE/resource push, and a supervised live run against DSH is still required before treating the inbox event path as end-to-end verified.

## 0.70.3

- **Human approval for background shell jobs.** Routes background shell mutations through the approval guard so a job cannot bypass the configured approval policy by outliving its initiating tool call.
- **Approval policy semantics and auditability.** Restores the inherited policy behavior, clarifies the distinction between plugin-endpoint mutation approvals and DSH Agent tool approvals, and records the source of approval requests.
- **Idempotent OAuth refresh retries.** Makes repeated refresh attempts safe under retry/concurrency conditions and improves audit evidence without logging token secrets.
- **Regression coverage and audit documentation.** Adds a test proving deny policy rejects immediately rather than waiting for the human-approval timeout, and qualifies capability claims that still lack live Host verification.

## 0.70.2

- **Expose mounted MCP Agent tools.** Fixes discovery and invocation of Agent tools registered through the DSH Web Server mount, so clients can enumerate the mounted tool set and call the selected tools through the direct MCP tool channel.
- **Trace batch and flush reliability.** Preserves multi-call batches and closed trace batches until persistence succeeds; retries failed flushes instead of dropping completed trace data. Regression coverage stabilizes the remaining session and trace lifecycle cases.
- **Keep unverified inbox behavior disabled.** Leaves inbox batch-closure behavior disabled because it has not been validated end to end; this release does not claim that queue workflow is tested.
- **Branding and documentation.** Adds the M + Server SVG identity, uses it in the DSH sidebar and both README themes, and reorganizes the English project overview to follow the Chinese overview while retaining the full English technical reference separately.
- **Operational diagnostics.** Suppresses the persistent interrupted-turn warning that was redundant after DSH process recovery, and records the observed shutdown and trace-flush behavior in the research notes.

## 0.70.1

- **DSH Workspace API compatibility.** Supports the DSH 0.4.x Workspace shape, resolving the directory through the default Environment and determining directory status without the removed Workspace.status() method. Keeps compatibility with older hosts and adds regression coverage for create, idempotent registration, list and missing directories.
- **Trace lifecycle recovery.** Hardens external tool-call and turn bookkeeping so interrupted batches and queued turns do not leave orphaned trace steps.
- **Compatibility metadata.** Expands the supported DSH peer range through the 0.4.x line.

## 0.70.0

- **MCP Events and session-scoped GPT message delivery.** Adds `events/list`, `events/subscribe` and `events/unsubscribe` for the `dsh.message.created` webhook event. DSH UI messages prefixed with `to-gpt ` are stored in a durable, session-scoped outbox at `dsh://session/{sessionId}/outbox`; webhook payloads identify the message and resource without exposing unrelated conversation history. Subscription lifecycle, expiry, OAuth-owner binding and pending-delivery cleanup are covered by regression tests.
- **OAuth continuity and revocation hardening.** Persists access-token, refresh-token and revocation state across DSH restarts; adds refresh-token rotation and replay detection, grant-scoped revocation, revocation barriers and isolation between independent grants. Unexpired tokens survive restarts.
- **MCP and dependency maintenance.** Completes tool behavior hints, updates dependency overrides and patches reported transitive advisories affecting MCP, Zod, Vitest, Hono and Vite. Improves Windows test isolation and event-delivery cleanup coverage.
- **Documentation.** Aligns the Chinese and English READMEs with the shipped bundle identity, headless execution mode, OAuth token persistence and MCP Events/outbox behavior.

## 0.63.4

- **Align npm Trusted Publisher metadata.** Match `package.json`'s repository URL exactly to `HuoLingGen/dsh-mcp-server-pro` so npm can validate the GitHub Actions OIDC publisher. Update the documented pnpm `allowBuilds` source key to the same canonical repository URL. No runtime behavior changes.

## 0.63.3

- **Complete OAuth authorization in embedded clients.** After consent, the authorization endpoint returns a no-store HTTP 200 success page that navigates to the registered callback with `window.location.replace`, with a manual continuation link as a fallback. The callback URL is safely serialized and the inline script is protected by a per-response CSP nonce.
- **Preserve OAuth tokens across restarts.** Access and refresh token state is persisted locally and restored before bearer-token validation, so restarting DSH no longer invalidates previously issued tokens. Token state is cleared when the OAuth identity changes.
- **Regression coverage.** Updates the authorization flow tests for the intermediate page and adds restart/refresh persistence coverage.

## 0.63.2

- **Align the visible plugin name and desktop bundle identity.** The chat sidebar and settings page now consistently display DSH MCP Server Pro; the desktop profile's existing configuration override is migrated from the retired dsh-mcp-server-pro-server identity to dsh-mcp-server-pro, preserving its endpoint and tool policy.
## 0.63.1

- **Move the MCP management entry into the main chat sidebar.** Adds a `sidebar.panellist` item and its matching `main` panel, replacing the dedicated settings-page entry. The main panel and Plugins-page configuration cell share the same store and configuration surface.

## 0.63.0

- **Optional OAuth 2.1 authorization server.** Adds MCP resource metadata, authorization-server discovery, dynamic client registration, authorization-code flow with PKCE S256, explicit operator consent using the existing DSH token, resource-bound opaque bearer tokens and persisted client registrations. The feature is off by default; legacy bearer tokens remain accepted when enabled. No gateway, tunnel, database or external identity-provider dependency is added.
- **Windows test and filesystem compatibility.** Replaces POSIX-only temporary paths, `/dev/null` assumptions and permission assertions with platform-aware fixtures; directory symlink tests use junctions where available and skip only when the host denies link creation.
- **Package and plugin identity renamed to `dsh-mcp-server-pro-server`.** The npm package, Cordis bundle id, settings namespace, MCP server identity, and stdio command now use the new name. The existing GitHub repository URL, `$DSH_HOME/dsh-mcp-server-pro` token/ownership storage, `DSH_AS_MCP_*` environment variables, status route, bearer realm, and request-id prefixes remain stable for upgrade compatibility.
- **DSH 0.3 compatibility.** Adapts the agent-tool registry and execution APIs to the 0.3 host contracts, preserves structured tool errors, isolates unavailable agent registries, and records external tool execution traces without invoking a model turn.


## Legacy history (0.2.0-0.61.1)

- **Earlier project history (0.2.0-0.61.1):** This period covers the inherited codebase evolution across MCP session management, filesystem and command execution, tool capabilities, usage accounting, session orchestration, and client compatibility. Individual legacy release entries are intentionally condensed here.
