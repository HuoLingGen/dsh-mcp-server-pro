# External MCP trace lifecycle collision — 2026-12-27

## Finding

The historical session sample contains 17 `turn/start` / 8 `turn/end` and 17 `step/start` / 8 `step/end`. For each of turns 1–8, the first start is the plugin's external MCP batch. A later `agent/inbox/spliced` event with `target: next-turn` is recorded before DSH Agent Loop emits a second start for the same turn number.

The inbox event is not consistently ordered relative to the final external `tool/result`: in the eight cases it is after a preceding tool result, and in some cases it arrives after the result that releases the maintenance callback. Therefore checking only before result persistence is insufficient.

## Fix

- Capture the last observed event sequence when the external batch begins.
- Persist the external `tool/result` first.
- While still inside `agent.runMaintenance`, read the session snapshot again and look for a new `agent/inbox/spliced` event whose target is `next-turn` and whose sequence is later than the batch's starting cursor.
- If such a notification exists and the same turn has not already ended, append `step/end` and `turn/end` after the tool result. This releases a clean lifecycle boundary before the host Agent Loop consumes its queued turn.
- Apply the same rule to failed tool calls after recording their error result.
- Do not close a batch merely because one tool call completed. Consecutive external tool calls remain in the same turn unless DSH has actually queued a new Agent turn.

## Regression coverage

- Inbox notification before tool result.
- Inbox notification after tool result but before the maintenance callback returns.
- Host starts and ends its next turn, then a later external batch receives the following turn number.
- Existing concurrent module-copy test continues to verify shared batch serialization.

## Verification

- Historical sample replay analysis: all 8 duplicate starts have a matching `next-turn` inbox event between the plugin's first start and the host's duplicate start (8/8).
- Node 24 direct integration checks: pass for both inbox/result orderings.
- `pnpm typecheck`: pass.
- `pnpm build`: pass (existing non-blocking missing `logo-light.png` overview marker warning remains).
- `pnpm exec vitest run tests/trace.test.ts`: could not start because the environment blocks esbuild child-process creation with `spawn EPERM`; this is an environment limitation, not a passing test result.

The historical compressed session file was read only and was not modified.
