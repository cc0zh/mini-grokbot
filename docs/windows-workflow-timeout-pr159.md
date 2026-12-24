# Windows `workflow.protocol.test.ts` 120s Timeout Fix (PR #159)

## Overview

This document explains the root cause and fix for the pre-existing `ci-windows` 120s timeout failure in `src/server/workflow/workflow.protocol.test.ts:218` (`Workflow State Machine & Crash-Resume Protocol (#2b) > BMC: explores agent -> verify(pass/fail/retry) -> decision(approve/reject/cancel/crash-restart) on real disk SQLite`), reproduced on `rebuild/fp-core@e72dd47` and PR #157.

## Root Cause Analysis

Even on Linux, the single BMC test took **45,699 ms** under `vitest run` and **68,348 ms** under `FORMAL_FULL=1` (`pnpm run test:formal`), leaving almost no headroom before the 120s test timeout on GitHub Actions `windows-latest` runners (where NTFS `FlushFileBuffers()`, metadata operations, and Windows Defender scanning amplify disk I/O latency). Three compounding causes drove this overhead:

1. **Unconfigured WAL synchronous mode & unbatched schema bootstrap in `src/server/db.ts` (`openKernelDb`)**:
   - `openKernelDb` enabled `PRAGMA journal_mode = WAL;` for on-disk SQLite databases but left `PRAGMA synchronous` at SQLite's default (`FULL`, value `2`). In WAL mode, `synchronous = FULL` issues a blocking `fsync()` / `FlushFileBuffers()` on every single autocommit transaction.
   - `openKernelDb` executed `SCHEMA_SQL`, `EXECUTION_EVENTS_SCHEMA_SQL`, `EXECUTION_JOBS_SCHEMA_SQL`, column migrations, and `PRAGMA user_version = 200` as ~27 separate autocommit transactions on every DB open, and unconditionally rewrote `PRAGMA user_version` even when reopening an already-initialized database during `crash_restart_db`.
2. **Redundant first-action state replay in `src/server/infra/sim-harness.ts` (`exploreBoundedModel`)**:
   - In `replayFromInitial: true` mode, every expanded frontier node replayed `node.actions` to compute `enabled`, tore down `currentState`, and immediately replayed `node.actions` from scratch for `enabled[0]` — discarding the exact unmutated state it had just built.
3. **Per-replay temp directory & recursive `rmSync` churn in `src/server/workflow/workflow.protocol.test.ts`**:
   - Every BMC replay and randomized property trace created a separate `mkdtempSync` directory and `ws` subdirectory (which is never written to by the stubbed executor/verifier) and recursively deleted it via `rmSafeSync` (which retries `EBUSY` up to 5 times with 50ms linear backoff on Windows) inside the hot exploration loop.

## Implementation Approach

1. **SQLite WAL Durability & Atomic Bootstrap (`src/server/db.ts`, `src/server/db.test.ts`)**:
   - Set `PRAGMA synchronous = NORMAL;` immediately after `PRAGMA journal_mode = WAL;` for non-`:memory:` databases.
   - Wrapped all kernel schema DDL, column migrations, and the `PRAGMA user_version` write inside a single `BEGIN IMMEDIATE ... COMMIT` transaction (with `ROLLBACK` on error before closing `raw`).
   - Guarded `PRAGMA user_version = ${KERNEL_SCHEMA_VERSION}` so reopening an up-to-date database avoids an unnecessary header write transaction.
   - Added an explicit assertion in `src/server/db.test.ts` verifying `PRAGMA synchronous` equals `1` (`NORMAL`) for on-disk WAL databases.
2. **First-Action State Reuse in BMC Harness (`src/server/infra/sim-harness.ts`, `src/server/infra/sim-harness.test.ts`)**:
   - In `exploreBoundedModel` (`replayFromInitial: true`), when `node.depth < maxDepth && enabled.length > 0 && !(quiescent && spec.quiesce)`, reused the unmutated `currentState` for `enabled[0]` while preserving strict `teardown` guarantees across both normal and throwing paths.
   - Added a balanced `created === tornDown` assertion to `src/server/infra/sim-harness.test.ts`.
3. **Test-Scoped Temp Root with Per-Replay Disk SQLite Files (`src/server/workflow/workflow.protocol.test.ts`)**:
   - Allocated a single test-scoped `testTmpRoot = makeTempDir(...)` and shared read-only `ws` directory for the BMC test and the property-trace test.
   - Assigned each replay/run a unique real disk SQLite file (`wf-<seq>.sqlite` / `prop-<seq>.sqlite`) inside `testTmpRoot`, keeping `s.engine.close(); s.db.close();` in `teardown` and cleaning up `testTmpRoot` once in `onTestFinished` after all handles are closed.

## Architectural Rationale & Layer Boundaries

- **Single SQLite host boundary preserved (`src/server/db.ts`)**: All SQLite PRAGMA and transaction lifecycle changes stay strictly inside `src/server/db.ts`, preserving the repository's invariant that no module or test bypasses `db.ts` for production persistence semantics.
- **Infrastructure harness isolation (`src/server/infra/sim-harness.ts`)**: The replay optimization is self-contained inside the generic BMC engine in `src/server/infra/`, with zero coupling to workflow or domain state.
- **No weakened test coverage**: `workflow.protocol.test.ts` continues to exercise real on-disk SQLite files, WAL recovery, `crash_restart_db` reopen cycles, identical BFS bounds (`maxDepth: 5/6`, `maxStates: 90/180`), and identical invariants/liveness properties without skipping tests or bumping timeouts.

## Trade-offs & Scope

1. **WAL `synchronous = NORMAL` vs. `FULL`**: In SQLite WAL mode, `synchronous = NORMAL` is officially recommended and guarantees database consistency and full durability across process crashes (including `crash_restart_db` and production restart recovery), while avoiding per-commit `fsync()`/`FlushFileBuffers()`. The only durability difference vs. `FULL` is on sudden OS power loss before a WAL checkpoint, where the most recent uncommitted-to-main-DB WAL frames may roll back cleanly without corruption.
2. **Deferred temp-file cleanup within a single test**: Keeping per-replay `.sqlite` files in `testTmpRoot` until `onTestFinished` temporarily uses ~20–30 MB in `os.tmpdir()` during `FORMAL_FULL=1`, in exchange for eliminating hundreds of recursive `rmSync` calls and Windows Defender `EBUSY` stalls inside the BMC loop.
3. **Scope**: Changes are intentionally minimal and confined to `src/server/db.ts`, `src/server/db.test.ts`, `src/server/infra/sim-harness.ts`, `src/server/infra/sim-harness.test.ts`, and `src/server/workflow/workflow.protocol.test.ts`. No API, schema, or frontend contracts changed.

## Verification

| Benchmark / Check                                                        | Before      | After                        |
| ------------------------------------------------------------------------ | ----------- | ---------------------------- |
| 20 fresh disk SQLite DB lifecycles (`openKernelDb` pattern, Linux)       | `5,183 ms`  | `661 ms` (**7.8× faster**)   |
| `workflow.protocol.test.ts:218` BMC (`vitest run`, Linux)                | `45,699 ms` | `6,287 ms` (**7.3× faster**) |
| `workflow.protocol.test.ts:218` BMC (`FORMAL_FULL=1`, Linux)             | `68,348 ms` | `9,400 ms` (**7.3× faster**) |
| `workflow.protocol.test.ts:527` property traces (`FORMAL_FULL=1`, Linux) | `19,808 ms` | `2,927 ms` (**6.8× faster**) |
| Full `workflow.protocol.test.ts` (`FORMAL_FULL=1`, Linux)                | `92.90 s`   | `14.22 s` (**6.5× faster**)  |

- `pnpm run verify:ci` passed completely (`lint`, `typecheck`, `arch:check`, `test`, `test:formal`, `build`, `test:e2e:server`).
- `ci-windows` GitHub Actions job on PR #159 validates Windows runtime behavior end-to-end.
