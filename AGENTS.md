# mini-grokbot

- Keep changes minimal and scoped to the request.
- Place tests (`*.test.ts`, `*.test.tsx`, `*.protocol.test.ts`) next to the module they verify; prefer sociable, hermetic behavioral tests over internal mocks.
- Respect layer boundaries enforced by `biome.json` and `architecture-invariants.test.ts`: keep `src/shared/` Node-free, `src/web/` server-free, `src/server/core/` business-free, and route all SQLite access through `src/server/db.ts`.
- Always close DB handles, apps, and temporary worktrees before deleting temp directories (Windows `EBUSY` safety; register cleanup via `onTestFinished` in tests).
- Run `pnpm run check` and `pnpm test:changed` before finishing (also run `pnpm run test:formal` when changing core session, scheduling, workflow, delegation, or SSE state protocols; run `pnpm run verify:ci` before merge).
