# Architecture Map

## Directory Layout (`src/`)

- `src/shared/` (3 prod files)
  - `protocol.ts` — shared entities (`TodoItem`), `RunPolicy` (`writableGlobs`), universal `DecisionCard`, and `SseEvent` union
  - `workspace-path.ts` — workspace relative path normalization, `compileGlobPattern`, `matchesWritableGlobs`, and `intersectWritableGlobs`
  - `attachment-schemas.ts` — image attachment schemas
- `src/server/` (10 prod files)
  - `db.ts` — `node:sqlite` (`WAL`, `user_version = 200`): `topics`, `threads` (`todos_json`), `runs`, `messages`, `schedules`, `messages_fts`
  - `workspace.ts` — Git-native checkpoints, diffs, rewinds, digests, and isolated worktrees
  - `memory.ts` — `.desk/RULES.md` and `.desk/MEMORY.md` read/write boundaries
  - `skills.ts` — skill discovery & activation
  - `attachments.ts` — validated image attachment storage
  - `tools/` — modular declarative tool definitions, execution, `evaluateToolPolicyGate` (including `writableGlobs`), and pluggable `resolveToolDecision` (`workspace-tools.ts` with `list_project_files`/`find_project_files`/`grep_project_files`/`read`/`write`/`edit`, `exec-tools.ts`, `memory-skill-tools.ts`, `web-tools.ts` with SSRF-guarded `web_search` + `web_fetch`, `delegation-tools.ts`, `interaction-tools.ts` with `ask_user` + `todo_write`, `registry.ts`; `tools.ts` is a pure re-export barrel)
  - `session.ts` — isomorphic `SessionEngine` (streaming, watchdog, retry, compaction, checkpoints)
  - `delegation.ts` — `delegate_task`, multi-worktree `compare_candidates`, and monotonic `mergeChildPolicy`
  - `schedules.ts` — `once` / `interval` / `cron` scheduler with workspace-digest deduplication
  - `app.ts` — Hono REST API, entity-incremental SSE broadcaster, and static UI serving
- `src/server/http/` (1 prod file)
  - `server.ts` — Node HTTP composition root (`PORT`, `HOST`, `DB_PATH`, `ACCESS_TOKEN`, `OPENAI_*`, IPC shutdown)
- `src/server/infra/` (7 prod files)
  - `exec-argv.ts`, `image-policy.ts`, `timers.ts`, `virtual-clock.ts`, `web-fetch-guard.ts`, `workspace-ignore.ts`, `vitest-setup.ts`
- `src/web/` (11 prod files, each ≤ 400 lines)
  - `index.html`, `main.tsx`, `styles.css`
  - `api.ts`, `store.ts`
  - `App.tsx`, `Sidebar.tsx`, `Timeline.tsx` (with compact `todo-progress-bar`), `Composer.tsx`, `Inspector.tsx`, `DecisionCardView.tsx`

## Core Data Flow

1. Browser connects to `GET /api/events?token=...` (SSE) and bootstraps via `GET /api/state`.
2. User actions call REST endpoints under `/api/*` with `Authorization: Bearer <ACCESS_TOKEN>`.
3. Server persists mutations to SQLite (`src/server/db.ts`) and broadcasts complete entity payloads (`topic.upsert`, `thread.upsert`, `run.upsert`, `run.delta`, `message.upsert`, `messages.rewound`, `schedule.upsert`).
4. `src/web/store.ts` reduces SSE events directly into React state without multi-route refetch storms.
5. `ask_user`, approvals, and `compare_candidates` all share the single `DecisionCard` schema and `DecisionCardView.tsx` renderer.
