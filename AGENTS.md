# Repository rules

- V1 scope and acceptance live in `docs/handoff.md`; this T0 branch must not implement T1/T2/T3 business behavior.
- Node `>=22.19.0`, one pnpm package, TypeScript, Hono REST/SSE, Zod, and direct `node:sqlite` SQL; Pi SDK packages stay pinned to `1.7.0`.
- `src/contracts.ts` is the shared source of truth for HTTP, SSE, types, and Zod schemas. Keep SQLite constraints in `src/db.ts` aligned with it.
- Never add unit tests. `pnpm test` runs the real-service HTTP/SSE smoke entry point; use `AI_MODE=mock` for offline verification.
- Read upstream `elie222/rakazo@903a9e3` before solving an unclear implementation problem. Reused code must retain its applicable attribution and Apache-2.0 notices.
- Keep changes inside the task's allowed scope; do not create speculative interfaces, persistence, configuration, or abstractions for deferred work.
- Put mechanically enforceable policy in code or CI; do not duplicate machine-verifiable contracts in prose.
