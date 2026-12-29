# DSH session log lifecycle: 24-hour root-cause investigation

Date: 2026-12-29
Scope: only a small sample of session logs modified within the preceding 24 hours. No historical session log was changed in this investigation.

## Executive findings

Two separate failure patterns are visible and must not be conflated:

1. **One-tool-per-turn fragmentation** was introduced by an inbox-pending-state change in commit `d8739da`. A stale approval-policy inbox item remains pending because it never becomes a `user/message`. The trace code then interprets that stale item as a queued next turn and closes the external batch after each tool result. This matches the observed change from long multi-tool turns to one-tool turns.
2. **Open tail / missing turn closure** occurs in some long-batch sessions even when every tool call has a matching result. That is a lifecycle-finalization problem, not evidence of missing compressed bytes or sequence gaps. Some long batches close correctly, so batch length alone is not the cause. Process shutdown is plausible but not yet proven for the affected examples.

## Recent session evidence

| Session | Tool calls/results | Turn structure | Tail status |
|---|---:|---|---|
| `session-cdffe7be-c3ef-4364-9b42-0aa51577764d` | 12 / 12 | 1 turn containing 12 calls | Missing `step/end` and `turn/end` |
| `session-cd497ced-ad2b-43e0-8160-8008ff96a505` | 48 / 48 | 1 turn containing 48 calls | Missing `step/end` and `turn/end` |
| `session-68bd4f03-3952-4d38-afce-108dd72ad43b` | 91 / 91 | 1 turn containing 91 calls | Turn closed |
| `session-a38b7981-7fa3-498f-89ea-a89327eed23d` | 137 / 137 | 2 turns containing 30 and 107 calls | Both turns closed |
| `session-a3beb944-4464-44da-b1de-a11f1e2dc89b` | 177 / 177 | 156 turns; one 22-call batch, remaining calls mostly one per turn | All turns closed |
| `session-ad97608b-530f-40de-b58b-1fb49cf97051` | 99 calls / 98 results at inspection | Sequential calls each received a separate turn; final turn was still active | Prior turns closed; final call was still in progress |

The exact lifecycle audit found **no duplicate turn numbers, no turn/end without a matching start, no step/end without a matching step/start, no duplicate tool-call IDs, and no sequence gaps** in these six samples.

- The two open-tail samples each have exactly one `turn/start(1)` and one `step/start(1,1)`, but no matching end event. Their 12/12 and 48/48 tool calls/results match by call ID.
- The 91-call sample has `turn/start=[1]`, `turn/end=[1]`, and one matching step pair.
- The 137-call sample has `turn/start=[1,2]`, `turn/end=[1,2]`, and two matching step pairs.
- The 177-call sample has turn IDs 1–156 with all 156 matching ends and 156 matching step pairs; all 177 calls have matching results.
- The active session at inspection has turn IDs 1–118, ends 1–117, and one pending tool call in turn 118. Its final `job/registered` event shows the last turn was still executing at inspection, so it is not evidence of shutdown damage.

The two long-batch sessions with missing tails have no sequence gaps and all recorded tool calls have results. The 91-call and 137-call examples demonstrate that long batches can close correctly.

## Root cause: stale inbox state closes each batch

Git history shows:

- `b489c12` (2026-12-27) originally detected a newly appended `agent/inbox/spliced` event after the current batch began.
- `d8739da` (2026-12-29 19:26 +0800) changed the logic to reconstruct a persistent `pendingInbox` set from the whole event history, clearing entries only on `user/message` or a qualifying empty splice. It then used `state.pendingInbox.size > 0` as the close condition.

In the recent logs, seq 4 contains an approval-policy message with source `user-approval`. It has no matching `user/message` event. Therefore it remains in `pendingInbox`. Once the new logic is active, every completed external tool call sees that stale item and requests batch closure.

The 22-call first batch in `session-a3beb...` is consistent with the pending-call guard: closure is requested, but the batch is not actually closed until all already-launched calls have returned. Later sequential calls are each closed separately.

This is strong code-and-log correlation, not merely a timing guess.

## Inbox status

The user requested that inbox functionality be temporarily disabled because there is no end-to-end test environment. Current changes therefore:

- Disable GPT Inbox steering activation in `src/index.ts`; retain the implementation file for later re-evaluation.
- Gate inbox-based turn closure and the stale-inbox blocking guard behind `ENABLE_INBOX_BATCH_BOUNDARY = false`.
- Remove inbox lifecycle listeners from active trace installation (disposer placeholders remain for cleanup symmetry).
- Mark the three inbox-dependent trace integration tests as skipped with the reason that end-to-end test conditions are unavailable.

Inbox queue behavior remains **untested and disabled**. Do not treat unit tests or static checks as live integration evidence.

### Follow-up audit: failed-tool path

After the initial disable, a second source-path audit found one missed call site: the exception/rejection branch after `next()` still called `hasQueuedNextTurn()` without checking `ENABLE_INBOX_BATCH_BOUNDARY`. A thrown tool error could therefore still set `closeRequested` from stale inbox state and close a multi-call batch, even though the successful-result branch was gated. This is now gated by the same disabled flag. A regression case was added with a stale inbox item, one successful call followed by one rejected call, and assertions that both calls remain in one turn with no `turn/end` before disposal. The regression case has **not** been executed because the earlier Vitest permission request was declined.

## Shutdown and tail handling

Confirmed from current code and installed Cordis type declarations:

- `recoverExternalResidue` can repair an open external turn when an Agent is created with source `resume` or `startup`: it records interrupted results for pending external calls and closes the still-open step/turn.
- Cordis effect disposers may be asynchronous, and fiber unloading awaits them. 
- `installTrace` now has an async disposer that closes and flushes completed external batches. Calls still pending during disposal are deliberately left for startup recovery rather than being given fabricated results.
- Tracked batch closure now awaits `sessions.flush()` instead of firing it in the background, and both tool-result branches await that closure. A closed batch remains in the shutdown-tracked map if the flush reports failure, allowing the disposer to retry the durability barrier before unloading.

Important correction: **`session/end-seed` is not a shutdown marker**. The DSH runtime documentation states that only Session construction and fork-seed construction create it, and that it is not a liveness signal. Its presence or absence must not be used to infer whether the main process exited cleanly.

The installed DSH runtime source confirms the normal shutdown chain:

- The Desktop host's normal quit path calls `backend.close()`; its primary-runtime host sends a `shutdown` message and awaits `running.shutdown.shutdown(0)`.
- `runProfile` implements that shutdown by awaiting `app.current?.fiber.dispose()`.
- Cordis fiber unloading awaits asynchronous effect disposers.
- The process-shutdown controller has a 5,000 ms grace limit; if disposal does not finish in time, it can force process exit. SIGTERM also enters the disposal path, while a hard kill/power loss cannot run it.

Therefore a normal DSH quit is designed to run the new trace disposer, but an unfinished or timed-out disposer can still leave an open tail. Before this change, the plugin had no finalizer that closed an idle external batch, so a normal shutdown could persist all tool results yet leave the enclosing step/turn unclosed. This is a credible mechanism for the two old open-tail examples, but their exact exit cause is still not proven.

Windows Application Error records in the last 24 hours contained no matching DeepSeek Harness crash record. This does not rule out a normal quit, forced termination, power loss, or a crash without a matching event. DSH application logs were not found in the searched data-root log locations.

## Current code changes

- `src/index.ts`: GPT Inbox steering is not installed.
- `src/mcp/trace.js`: inbox-driven boundary and guard logic is disabled; tracked closure awaits its flush; async disposal flushes idle open batches.
- `tests/trace.test.ts`: three inbox-dependent integration tests are skipped; regression cases cover failed-tool handling with stale inbox state and graceful disposal of an idle batch.

## Validation status

- `node --check src/mcp/trace.js`: passed.
- `pnpm typecheck`: passed.
- `pnpm build`: passed; existing non-blocking warnings remain for the missing README overview marker `logo-light.png` and Cordis relative module declarations.
- `node tools/check-docs.mjs`: passed.
- `git diff --check`: passed.
- After the failed-tool-path follow-up, all five static checks above were rerun and passed. The project is installed through a Junction from the DSH profile's `node_modules` to this working tree, so the build output is in the installed path; the already-running DSH process has not been restarted, and runtime behavior with the new build is not yet verified.
- Vitest was **not run**. The prior request for elevated test permissions was explicitly declined; that decision has not been bypassed. These are static checks only, not runtime proof.
- No user session log or registry file was modified.

## Next investigation steps

1. Run static typecheck/build only; do not run Vitest without renewed authorization.
2. Review the async disposal implementation and commit the source plus this report.
3. Verify after the next normal DSH/plugin restart that multiple sequential MCP tool calls remain in a shared external batch instead of closing one by one. This requires live observation; do not claim it is verified before observing a new session.
4. Live-verify the new trace disposer during a normal DSH shutdown and confirm its flush completes inside the 5-second process grace window. A hard process kill cannot run async cleanup; startup recovery remains the fallback.
5. Revisit old open-tail records only after the preventive path is validated, and preserve backups before any repair.
