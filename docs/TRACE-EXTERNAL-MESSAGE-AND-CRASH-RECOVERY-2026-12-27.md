# MCP external-call message ordering and crash recovery — 2026-12-27

## Scope

This note records the investigation of the visible `MCP-外部调用` marker, normal GPT multi-tool calls that do not explicitly split turns, and DSH process interruption followed by Session resume.

Repository baseline before this investigation: `b8d3399c69e99e4be9797abe8cb0bd5b0432cd17`. A diagnostic reproduction-only commit was made first: `d009fa22ea8efcd64c1cb34f12b933f42df0ecef`.

## Root cause: why the marker appeared before tool calls

Before this fix, every external MCP tool call generated one `assistant/message` event followed by one `tool/call` event. The assistant message contained the same label in three representations:

1. `message.source.model = "MCP-外部调用"` (source metadata).
2. The first `message.content` text block was `"MCP-外部调用"`, followed by the actual `tool-call` block.
3. `stream` also contained a `text-chunks` record with `"MCP-外部调用"`.

The order was intentional in the old implementation: the assistant message (including its text block) and tool-call event were appended before the actual tool executor was invoked. Therefore the marker naturally appeared before the tool-call in the transcript. It was not a model-generated explanation and was not a duplicate `turn/start` event.

For N external MCP calls, the old implementation wrote N assistant messages and N visible text blocks. In addition, the same marker was duplicated in message content and stream data. The source metadata is useful for audit attribution, but the body text and stream copy are unnecessary.

### New message shape

The source metadata remains:

- `provider: "mcp-external"`
- `model: "MCP-外部调用"`

The assistant message body now contains only the actual `tool-call` block, and its `stream` array is empty. This removes the injected text from the transcript body without losing the per-call source attribution. One assistant message per external tool call remains necessary to preserve the tool-call/result pairing.

## Normal GPT behavior: no artificial turn splitting

The external MCP hook does not close a turn after each tool call. Consecutive external calls without an explicit new user message or a DSH `next-turn` inbox event remain in the same turn and step.

A live DSH test session exercised multiple direct external tool calls without manually inserting turn boundaries. The calls were grouped in one turn/step. The focused regression test now repeats three calls (`read → grep → read`) and asserts exactly one `turn/start`, one `step/start`, three assistant tool-call messages, three `tool/call` events, and three `tool/result` events.

The raw test-session log also exposed the stale-step failure directly: seq 194 was `turn/end` for turn 5; seq 196 then started step 3 under the already-ended turn 5 without a new `turn/start`; seq 197 was the next `MCP-外部调用` assistant message. The subsequent direct calls produced 107 marker-bearing assistant tool-call messages, all still labelled turn 5 / step 3. This is not a GPT request boundary; it is the old plugin's state reconstruction error.

A normal GPT client does not automatically send its final natural-language answer back into DSH. Therefore, absent an explicit `session_add_text_message(role="assistant")`, a new external user message, or a queued DSH `next-turn`, the external trace batch can remain open. This is not by itself a malformed log; the next external call is intentionally grouped with the same batch. The critical requirement is to avoid reusing that batch after a process restart.

## Second root cause: a closed turn could be mistaken for an open turn

`readBatchState()` supports snapshots that begin in the middle of a turn. The previous fallback adopted any later event with turn/step coordinates whenever its local state was null. That also happened after the same snapshot had already contained `turn/end`. A stale event carrying the old turn number could therefore reopen a turn that had already been closed.

The fallback now runs only when the coordinate-bearing event is the **first event in the snapshot**. A mid-turn snapshot can still be resumed, but a later event after an observed `turn/end` cannot reopen that completed turn. A dedicated regression test covers stale old-turn coordinates after `turn/end`.

For legacy logs that already contain the bad sequence, `readBatchState()` now records a `step/start` found after `turn/end` as an orphaned step, not an open turn. If that step contains external MCP messages, resume recovery appends missing interrupted results and a matching `step/end` only. It does not append a second `turn/end`. A new external tool call or `session_add_text_message` also repairs this residue before starting the next valid turn, even if the resume listener did not run.

## Forced termination and second-open recovery

### Before the fix

If DSH was forcibly terminated after `assistant/message` and `tool/call` were appended but before `tool/result`, the persisted prefix could contain an orphaned tool call. Reconstructing the plugin state from that log left the old call in the pending map. The next external user message then failed with:

`Cannot start a new external user turn while tool calls are unsettled.`

A second interruption window also exists after `tool/result` is saved but before `step/end` / `turn/end` is written.

### New durability and resume behavior

- The trace now asks the DSH `sessions.flush(session)` durability barrier to complete after recording the assistant/tool-call pair, before invoking the external tool.
- It flushes again after writing `tool/result`, after writing a queued-next-turn close, and after externally supplied user/assistant messages.
- On `agent/created` with source `resume` or `startup`, a global listener runs before DSH AgentLoop consumes queued input (the host event contract says listeners are awaited before agent creation resolves). Empty new sessions are unchanged because they have no open external turn to repair.
- If the open turn contains external MCP calls with no result, recovery appends an error `tool/result` for each orphaned call using code `MCP_EXTERNAL_INTERRUPTED`, then closes the step and turn with reason `interrupted`.
- If the tool result was already saved but the turn boundary was not, recovery only closes the missing boundary; it does not duplicate the result.
- If an old plugin already wrote a stray `step/start` after its parent `turn/end`, recovery closes that orphaned step without reopening or ending the old turn again.
- The interrupted tool is **not automatically re-run**. A forced process kill can occur after the tool's side effect but before its result was persisted. Automatic replay could duplicate file writes, messages, or other side effects. The transcript instead records that the outcome is unknown and leaves retrying to a new explicit request.
- If other, non-MCP DSH tool calls remain pending in the same turn, recovery does not close the host-owned turn. It repairs only the external MCP results and leaves the native pending work to DSH.

The recovery listener catches and logs its own failures so that a readable Session is not converted into a failed Agent creation by the plugin's repair code.

## Verification

- `pnpm exec vitest run tests/trace.test.ts --reporter=verbose`: PASS, 16/16 tests.
- `pnpm typecheck`: PASS.
- `pnpm build`: PASS. Existing non-blocking client warning remains: `logo-light.png` is missing.
- Full `pnpm test`: still not green. Failures are outside the trace suite: `clean-probe-sessions.test.ts` (14/15), `gpt-steering.test.ts` (5/7), `client-half.test.ts` (1/49), `apply.test.ts` (1/28), and `legacy-http.test.ts` (1/15). Their causes were not diagnosed as part of this trace investigation. The trace suite itself passes.

## Deployment boundary

The code is built in the local linked package, but the running DSH plugin instance has not been hot-reloaded or restarted as part of this investigation. The unit/integration harness proves the recovery algorithm and event ordering; a real cold Session resume against the newly built plugin is still required before claiming the second-open scenario has been verified end-to-end. No production Session log was rewritten.
