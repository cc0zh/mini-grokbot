# mini-grokbot

Lightweight local-first agent workbench built on a minimal TypeScript/Node 22/React architecture.

## Key Properties

- **SQLite (`node:sqlite`, WAL, `user_version = 200`)**: 5 `STRICT` tables (`topics`, `threads`, `runs`, `messages`, `schedules`) + 1 `messages_fts` FTS5 index.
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

## Verification

```bash
pnpm run test:changed    # incremental Vitest run for changed files
pnpm test                # full Vitest suite (unit + small-bound protocol tests)
pnpm run test:formal     # full-bound core protocol verification (FORMAL_FULL=1)
pnpm run test:e2e:server # thin server-only E2E with local OpenAI fixture
pnpm run verify:ci       # unified CI gate: check, test, test:formal, build, and test:e2e:server
pnpm run verify:e2e      # headless Chromium end-to-end test
```

See `AGENTS.md` and `docs/ARCHITECTURE_MAP.md` for architecture details.
