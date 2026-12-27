# Trace lifecycle runtime verification — 2026-12-27

## Environment and active package

- DSH endpoint version: `0.70.0`.
- Node.js: `v24.22.3`; pnpm: `10.8.0`.
- Package: `@huolinggen/dsh-mcp-server-pro@0.70.0`.
- Plugin manager reports the package as enabled and installed, with source `link:L:\\2software\\9dev-tools\\dsh-aming-pro\\dsh-mcp-server-pro`.
- Repository baseline: `b489c1206c97ea74d57ff0cbbf1a97fa95bc9e30` (`fix(trace): close external batch before queued agent turn`).
- Working tree was clean before and after the test run; no source or configuration files were changed by this verification.

## Isolated test session

- Session: `session-4f681d4d-3d37-44a3-9b48-23b023cd99ee`.
- Workspace: `L:\\2software\\9dev-tools\\dsh-aming-pro\\dsh-mcp-server-pro`.
- The session used the active workspace directory because this DSH profile reports no worktree service. No production session or historical log was modified.

## Results

### Focused lifecycle tests

`pnpm exec vitest run tests/trace.test.ts`

- PASS: 1 test file.
- PASS: 7 tests.
- Duration: 368 ms.

### Type checking

`pnpm typecheck`

- PASS: `tsc --noEmit`.
- PASS: `tsc -p tsconfig.client.json`.

### Full test suite

`pnpm test` returned exit code 1. The trace test file still passed (7/7), but the full suite exposed failures in other areas. The following five files were rerun individually and reproduced failures:

- `tests/clean-probe-sessions.test.ts`: 14/15 failed. Most failures report child-process `status: null` where the test expects exit code 0; another fixture expected one session to be moved but the scanner found no check artifacts.
- `tests/gpt-steering.test.ts`: 5/7 failed because assertions expect three `publishMessage` arguments while the implementation supplies a fourth session identifier.
- `tests/apply.test.ts`: 1/28 failed; the test expected one route but observed two.
- `tests/client-half.test.ts`: 1/49 failed; the assertion expects an older overview-tab JSX shape that is not present in the current component source.
- `tests/legacy-http.test.ts`: 1/15 failed because the open GET-stream notification test exceeded its 5-second timeout.

These failures are outside the focused trace test file. They have not been changed or assumed to be harmless; they need separate diagnosis before claiming the full suite is green.

## Live DSH trace observations

The test session was exercised through direct external MCP tool calls, then its compressed `session.v4.jsonl.zstd` log was decoded read-only with Node.js `zstdDecompressSync` and inspected.

- Several consecutive successful external calls were grouped under the same turn/step; no duplicate `turn/start` or `step/start` appeared within those turns.
- A second external batch opened as turn 2 after turn 1 was explicitly closed; turn 2 also closed normally.
- A deliberate read of a nonexistent workspace file produced a recorded `tool/result` with `error: true`. A subsequent PowerShell call succeeded, showing that the session tool path remained usable after the error.
- The raw event snapshot taken while the audit call for the first four turns was still executing showed four `turn/start` and four `step/start`, with three corresponding end events. The subsequent assistant close wrote `step/end` at seq 112 and `turn/end` at seq 113, balancing those four turns. Later test and documentation commands ran in turn 5; that turn was also explicitly closed (step/turn end at seq 180/181). The final `session_status` reported `openTurn: null`, `openStep: null`, and `lastTurn.reason.kind: completed`.
- One `agent/inbox/spliced` event was observed with `target: "next-step"` (seq 28). It was not a `next-turn` event.

## Coverage limitation

This DSH profile has `tools.sessionPrompt: false`, so the real Agent Loop could not be started from this MCP endpoint. Consequently, this live test verifies external call grouping, normal closure, error-result recording, and recovery, but it does **not** exercise the critical `target: "next-turn"` race fixed by `b489c12` against a running host Agent Loop. That case remains covered by the direct integration tests in `tests/trace.test.ts`, not yet by a live Agent Loop test.

## Conclusion

The upgraded `0.70.0` linked plugin loaded from the intended local project path. Focused trace regression tests and type checking pass. The isolated live session showed balanced lifecycle boundaries for all four completed turns and successful recovery after a failed tool call. Full-suite failures remain in unrelated test areas, and the live `next-turn`/Agent Loop interaction remains unverified because the current profile disables `session_prompt`.
