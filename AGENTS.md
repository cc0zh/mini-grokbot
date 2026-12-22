# AGENTS.md

Concise engineering guide for the first-principles `mini-grokbot` kernel (`rebuild/fp-core`).

## Architecture Overview

- **Cross-tier single contract**: `src/shared/protocol.ts` defines `Topic`, `Thread` (with lightweight `todos: TodoItem[]`), `Run`, `RunPolicy` (including `writableGlobs`), `Message`, `DecisionCard`, `Schedule`, and entity-incremental `SseEvent`.
- **SQLite persistence (`src/server/db.ts`)**: Single module wrapping `node:sqlite` (`WAL`, `foreign_keys = ON`, `user_version = 200`) with **5 `STRICT` tables** (`topics`, `threads` with `todos_json`, `runs`, `messages`, `schedules`) plus **1 `messages_fts` FTS5 virtual table**. Zero memory tables.
- **Git-native workspace (`src/server/workspace.ts`)**: Checkpoints, diffs, rewinds (`files_and_context` / `files_only`), tree-hash digests, and isolated `git worktree` management (uses `junction` symlinks on Windows and POSIX `/` path normalization).
- **File-based memory (`src/server/memory.ts`)**: `.desk/RULES.md` (human-editable hard rules) and `.desk/MEMORY.md` (agent/human project notes).
- **Isomorphic session engine (`src/server/session.ts`)**: Runs global orchestrator, topic main threads, and isolated sub-threads identically with byte-frozen prompt prefix, streaming watchdog, retry, and compaction.
- **Single-point tool policy (`src/server/tools/`)**: Declarative tool modules (`workspace-tools.ts` with `list_project_files`/`find_project_files`/`grep_project_files`/`read`/`write`/`edit`, `exec-tools.ts`, `memory-skill-tools.ts`, `web-tools.ts` with SSRF-guarded `web_search` + `web_fetch`, `delegation-tools.ts`, `interaction-tools.ts` with `ask_user` + `todo_write`, `registry.ts`; `src/server/tools.ts` is a pure re-export barrel). `evaluateToolPolicyGate` enforces `RunPolicy` (`readOnly`, `allowedTools`, `deniedTools`, `writableGlobs` with dual requested-path + `realpathSync.native` check, `timeoutMs`, `maxTurns`, `orchestrator`), and `resolveToolDecision` handles pluggable decision-card recovery.
- **Delegation & schedules**: `src/server/delegation.ts` (`delegate_task` and `compare_candidates` yielding universal `DecisionCard`; `mergeChildPolicy` enforces monotonic intersection for `writableGlobs` and `allowedTools`) and `src/server/schedules.ts` (`once` / `interval` / `cron` tasks with workspace-digest deduplication).
- **HTTP + SSE (`src/server/app.ts`, `src/server/http/server.ts`)**: Hono REST API with `Bearer ACCESS_TOKEN` auth, `Cache-Control: no-store`, malformed Unicode JSON rejection, entity-incremental `/api/events` SSE stream, static UI serving from `dist/web-ui`, and Windows IPC `"shutdown"` handling.
- **Lightweight 3-column workbench (`src/web/`)**: Thin entity-incremental SSE store (`store.ts`), single universal `DecisionCardView.tsx`, and compact native `todo_write` progress bar (`data-testid="todo-progress-bar"`) in `Timeline.tsx`.

## Commands

```bash
pnpm run check          # Biome lint/format + tsc -b tsconfig.typecheck.json
pnpm test:changed       # Daily incremental Vitest run for changed files
pnpm test               # Full standard Vitest suite (includes small-bound protocol tests)
pnpm run test:formal    # Full-bound core protocol verification (FORMAL_FULL=1)
pnpm run test:e2e:server # Thin server-only E2E with local OpenAI fixture (no Chromium)
pnpm run build          # tsc -b tsconfig.build.json --force && vite build
pnpm run verify:ci      # Unified CI gate: check, test, test:formal, build, and test:e2e:server
pnpm run verify:e2e     # Real headless Chromium E2E against built app
```

## Guardrails

- Keep `src/shared/` free of Node/runtime imports and `src/web/` free of Node/server imports (enforced by `biome.json`).
- Route all SQLite access through `src/server/db.ts`.
- Always close DB handles and remove temporary worktrees before deleting temp directories (Windows `EBUSY` safety).
