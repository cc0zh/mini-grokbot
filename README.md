# Mini-Grokbot · V2 Personal AI Command Desk

A private, local-first AI Command Desk built on an **8-plane architecture**: one global **Secretary** (control plane — delegates, tracks, and escalates, never executes directly), isolated long-lived **Topics** with scoped **Workers** (execution plane),原地 block-level **Living Pages** with persistent checklists and fast-lane annotations, and a quiet **Attention Rail** that stays blank unless a decision, approval, review, or stall needs you.

See [Architecture Map](docs/ARCHITECTURE_MAP.md) for the 8-plane boundaries and [V1 Handoff & Upstream Attribution](docs/handoff.md) for baseline history.

## Quick Start

Requires **Node.js ≥ 22.19.0** and **pnpm 10.4.1**.

1. Install dependencies: `pnpm install --frozen-lockfile`
2. Build client & server: `pnpm build`
3. Copy `.env.example` to `.env` and set `ACCESS_TOKEN` to a high-entropy token.
4. Start the desk: `pnpm start`, then open `http://127.0.0.1:3000` (or your configured `PORT`) and enter `ACCESS_TOKEN`.

## Model & Web Modes

- `AI_MODE=mock` (default) runs deterministic offline flows with zero model credentials.
- For live runs, set `AI_MODE=live`, `OPENAI_BASE_URL` (API root such as `https://api.openai.com/v1`, not `/chat/completions`), `OPENAI_API_KEY`, and `OPENAI_MODEL` (streaming tool-call capable). On the first request, `context_window` is lazily read from `GET /models` when available, overridden by `OPENAI_CONTEXT_WINDOW`, or defaults to `273000`.
- Before each model call, the runtime estimates total input and reserves `4096` output tokens, failing fast with `context_overflow` if it does not fit. A UTF-8 BOM in `.env` is rejected at startup.

## Persistence & Verification Gates

- Uses Node.js built-in `node:sqlite` (`STRICT` tables, **Schema v12**, 15 tables, no ORM). Incompatible older databases are rejected untouched; point `DB_PATH` at a new file to start fresh.
- Static & architecture gates: `pnpm check` (`arch:check` + Biome `lint` + `tsc --noEmit`)
- Core smoke & P0 invariants: `npm run verify:p0` and `AI_MODE=mock pnpm test`
- Full Playwright Command Desk E2E (P1–P5): `npm run verify:p1` through `npm run verify:p5`

Licensed under Apache-2.0; see [LICENSE](LICENSE) and [NOTICE](NOTICE).
