# DSH 工作区会话

- 工作区：`L:\2software\9dev-tools\dsh-aming-pro\dsh-mcp-server-pro`
- 分组名：`dsh-mcp-server-pro`
- 当前会话 ID：`session-ad97608b-530f-40de-b58b-1fb49cf97051`
- 上一会话 ID（保留）：`session-cdffe7be-c3ef-4364-9b42-0aa51577764d`
- 更早会话 ID（保留）：`session-cd497ced-ad2b-43e0-8160-8008ff96a505`
- 创建日期：2026-12-29

断线重连时优先使用当前会话 ID 调用 DSH MCP 的 session_status / session_messages。旧会话保留作故障追溯，不要继续向其中写入工具调用。

## 2026-12-29 session-log lifecycle investigation
- Root-cause report: `docs/research/2026-12-29-session-log-lifecycle-root-cause.md`.
- Found strong evidence that stale approval inbox state introduced in `d8739da` causes one-tool-per-turn closure; inbox integration is now disabled pending end-to-end test conditions.
- Six recent logs audited for exact IDs: no duplicate turn IDs or sequence gaps; two pre-change long batches have matching tool results but lack the final step/turn closure. The current session has one genuinely active pending call.
- Added async trace disposal closure/flush; in-flight calls remain for startup recovery.
- Follow-up audit found and gated the missed inbox check in the thrown-tool-error path; added regression cases for a stale inbox item plus a failed second tool call, and for graceful disposal flushing an idle batch. Tracked closure now awaits its flush.
- Commit `fa1dbce` additionally keeps a closed batch tracked until `sessions.flush()` succeeds, so shutdown disposal can retry a failed durability barrier.
- DSH runtime source confirms normal desktop shutdown awaits backend/profile fiber disposal, with a 5-second process grace limit; live execution of this plugin disposer is still to be verified. Vitest remains unrun because prior elevated-permission request was declined.
