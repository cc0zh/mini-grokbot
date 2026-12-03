# Repository rules

[V1 scope, acceptance, and upstream attribution](docs/handoff.md)

| Rule                                                                   | Enforced by                                                                        |
| ---------------------------------------------------------------------- | ---------------------------------------------------------------------------------- |
| Add smoke cases as one default-exported function per case file.        | [Filename discovery in the smoke runner](scripts/verify-bot-team.mjs)              |
| All smoke cases must pass in mock mode.                                | [CI runs the full discovered suite](.github/workflows/ci.yml)                      |
| An idle thread's event buffer must not grow with completed Runs.       | [200-Run retention case in the CI suite](scripts/verify/cases/event-retention.mjs) |
| Code and Markdown in Biome's configured scope must pass lint.          | [CI runs pnpm lint](.github/workflows/ci.yml)                                      |
| Keep AGENTS.md at most 80 lines and link each rule to its enforcement. | [Rule table audit in CI](scripts/audit-agents.mjs)                                 |
