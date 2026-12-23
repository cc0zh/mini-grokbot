# mini-grokbot

Lightweight local-first agent workbench built on a minimal TypeScript/Node 22/React architecture.

## Key Properties

- **SQLite** uses WAL, schema version 200, strict tables and FTS5. Module repositories share the kernel connection so domain updates and queued commands can commit together.
- **Git-native workspace**: checkpoints, diffs, rewinds (`files_and_context` / `files_only`), and isolated worktrees for parallel candidate comparison.
- **File-based memory**: human-editable `.desk/RULES.md` and `.desk/MEMORY.md`.
- **Universal `DecisionCard`**: single card contract for questions, approvals, and multi-worktree comparison.
- **Entity-incremental SSE**: real-time UI updates via `GET /api/events`.

## Quick Start

```bash
pnpm install --frozen-lockfile
pnpm run build
ACCESS_TOKEN=dev-local-token pnpm start
```

## Adding a server module

Register extensions through `BusinessModule` and grant the required operations in `src/server/app.ts`. Module initialization receives no database handle. Keep SQL and migrations in a trusted store adapter. The in-process capability objects limit accidental access by trusted modules. They provide no sandbox for untrusted code.

- Use `executeTurn` for synchronous work and `childExecutor` for a scoped child. The child inherits cancellation, trace and delegation depth. A child can also be stopped through its target thread. The secretary uses `bindDispatch` for a child with its own persistent job and a borrowed execution slot.
- Use `durableTurns` for scheduled work. Commit the occurrence's job ID with submission. A decision pause keeps the occurrence active. Automatic delivery uses one key per due time. After a failed or canceled one-time attempt, use an explicit manual run or change the due time to issue a new attempt.
- Use `GET /api/jobs?executionId=<id>` to see the chain of commands that completed one logical task. A decision continuation inherits the source's `executionId`. An independent child has its own ID even if it shares a trace with its parent.
- For a decision that must advance domain state, update the repository in `prepareInTx` and return a serializable command from `command`. Register its handler under `<module id>.<action>`. On startup, account for queued commands before marking interrupted domain records failed.
- Use `afterCommit` for notifications. Keep required follow-up work in SQLite. A restart replays queued jobs and conservatively fails interrupted running jobs. For `effect_outcome_unknown`, inspect the external effect before retrying. Approval and external I/O cannot share one SQLite transaction.

The application opens SQLite via `openAppDb`. A bare `openKernelDb` has no business tables or schedule methods. For a standalone module reopening its own database, pass its table names in `moduleTables`. Table declarations are local to each open. Schema v200 databases gain execution identity columns and a workflow step checkpoint on first use. A checkpoint records the next unstarted step and its feedback. If the process exits during an active step, inspect the interrupted attempt before retrying.

For a new trusted integration, register an adapter in `createKernelApp({ extensions })`. The adapter declares its tables, assigned thread and policy ceiling. It binds the module's repository using the host connection. Pass only that repository and the scoped turn capabilities into the business module. See `src/server/review-fixture.ts` and `src/server/review.protocol.test.ts` for a running example. See `src/server/execution.protocol.test.ts` for rollback, cancellation and restart scenarios.

## Architecture fitness

Run `pnpm arch:check` for static boundaries and `pnpm arch:contracts` for the runtime and analyzer tests. `pnpm arch:report --base HEAD^` runs both, compares against the merge base and writes `.mgb-tmp/architecture/architecture.md` and `architecture.json`. Without `--base` the comparison includes all staged, unstaged and untracked files relative to HEAD. `--static-only` skips runtime evidence. `pnpm arch:diff --base origin/main` shows just the static audit and change footprint. `pnpm arch:history --limit 100` adds first-parent history. Use `node scripts/architecture/cli.mjs history --json` for clean JSON on stdout.

- Each vertical directory in `src/server` needs a `module.ts`, a `module.manifest.json` and a factory in the registry omission test. Declare `id`, allowed `db` members, execution `ports` and owned or retained `tables`. Declarations grant no privileges. Changes are visible in the PR summary. The trusted host still binds each object.
- Hard checks cover undeclared modules, direct module crossings (including type imports), runtime file cycles, forbidden kernel operations, direct undeclared database calls, table conflicts and recognized literal SQL writes. Indirect references and dynamically built SQL need runtime checks. The architecture suite exercises real SQLite, mocked model responses, attempted privilege escalation, a sampled write audit and restart behavior. No LLM account is needed.
- History counts production changes in the current server layout. It excludes the migration that introduced at least five module entry points together and earlier commits. Commits spanning five or more verticals are listed separately. Kernel counts include `core/` and `db.ts`. Inspect commit IDs before interpreting coupling. These numbers include refactors and are neither independent requests nor estimates of AI effort.
- Workflow's two existing decision operations in the trusted store are explicit audit exceptions. New stores cannot claim kernel writers in their manifests. Retain schema declarations when disabling an extension. Drain or cancel its work first, as a committed generic turn can outlive its producer.

PRs targeting any branch run the architecture report in CI. The job summary contains the Markdown findings and the `architecture-fitness` artifact includes the file graph, commit samples and test statuses. CI gates on static violations and failed or missing contracts. Coupling and access trends are review signals only.

## Verification

```bash
pnpm run test:changed    # incremental Vitest run for changed files
pnpm test                # full Vitest suite (unit + small-bound protocol tests)
pnpm run test:formal     # full-bound core protocol verification (FORMAL_FULL=1)
pnpm run test:e2e:server # thin server-only E2E with local OpenAI fixture
pnpm run verify:ci       # unified CI gate: check, test, test:formal, build, and test:e2e:server
pnpm run verify:e2e      # headless Chromium end-to-end test
```

See `AGENTS.md` for engineering and testing guardrails.
