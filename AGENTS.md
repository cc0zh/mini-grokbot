# Repository rules

[V1 scope, acceptance, and upstream attribution](docs/handoff.md)

| Rule                                                                                                                             | Enforced by                                                                            |
| -------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------- |
| Give each smoke case file exactly one export: its default case function.                                                         | [Filename discovery and export check in the smoke runner](scripts/verify-bot-team.mjs) |
| All smoke cases and E2E suites must run without mock/stub model modes; `src/` must contain zero mock or faux code.               | [CI suite and V2 AST audit](scripts/audit-v2-invariants.mjs)                           |
| An idle thread's event buffer must not grow with completed Runs.                                                                 | [200-Run retention case in the CI suite](scripts/verify/cases/event-retention.mjs)     |
| Code and Markdown in Biome's configured scope must pass lint.                                                                    | [CI runs pnpm lint](.github/workflows/ci.yml)                                          |
| Keep AGENTS.md at most 80 lines; enforce checkable rules in code or CI and label only approved exceptions docs-only.             | [Rule table audit in CI](scripts/audit-agents.mjs)                                     |
| Check JSON round-trip text, `encodeText` SQL binds, unref'd timers, guarded async tasks, and zero mock/faux code in `src/`.      | [V2 invariant AST audit](scripts/audit-v2-invariants.mjs)                              |
| Keep architecture snapshot and code-derived doc fact blocks synced with source via `pnpm arch:accept`.                           | [Architecture and doc-fact gate](scripts/arch-check.mjs)                               |
| Do not add unit tests; put property/invariant tests in `scripts/verify/pbt/` and black-box E2E cases in `scripts/verify/cases/`. | [CI diff audit](scripts/audit-diff.mjs)                                                |
| Keep verify cases black-box: only import `dist/transport/service.js` or `dist/contracts/index.js` (no new internal `dist/*`).    | [Verify import boundary gate](scripts/arch-check.mjs)                                  |
| Keep `scripts/verify/pbt/*.mjs` single default export, using `runProperty`, with zero mocks/fixtures or `src/*` imports.         | [PBT lane gate](scripts/arch-check.mjs)                                                |
| Pin both Pi SDK dependencies to exact `1.7.0` and `engines.node` to `>=22.19.0`.                                                 | [Manifest audit in CI](scripts/audit-agents.mjs)                                       |
| Embed PR screenshots via 40-char commit SHA `raw.githubusercontent.com` URLs (never branch refs or `/blob/`).                    | [PR diff and screenshot audit in CI](scripts/audit-diff.mjs)                           |
| Use one pnpm package, TypeScript, direct `node:sqlite` SQL (no ORM), Hono REST/SSE, and Zod.                                     | docs-only: [V1 handoff](docs/handoff.md)                                               |
| Use `src/contracts/index.ts` for the shared HTTP/SSE, TypeScript, and Zod contracts; keep SQLite constraints aligned.            | docs-only: [V1 handoff](docs/handoff.md)                                               |
| Consult `elie222/rakazo@903a9e3` for unclear implementation work; retain attribution and Apache-2.0 notices when reusing code.   | docs-only: [V1 handoff](docs/handoff.md)                                               |
| Stay within task scope; do not add speculative interfaces, persistence, configuration, or abstractions.                          | docs-only: [V1 handoff](docs/handoff.md)                                               |
