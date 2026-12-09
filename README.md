# Mini-Grokbot · V2 Personal AI Command Desk

A private, local-first AI Command Desk built on a **7-plane architecture**: one global **Secretary** (control plane — delegates, tracks, and escalates, never executes directly), isolated long-lived **Topics** with scoped **Workers** (execution plane),原地 block-level **Living Pages** with persistent checklists and fast-lane annotations, and a quiet **Attention Rail** that stays blank unless a decision, approval, review, or stall needs you.

See [Architecture Map](docs/ARCHITECTURE_MAP.md) for the 7-plane boundaries and [V1 Handoff & Upstream Attribution](docs/handoff.md) for baseline history.

## Quick Start

Requires **Node.js ≥ 22.19.0** and **pnpm 10.4.1**.

1. Install dependencies: `pnpm install --frozen-lockfile`
2. Build client & server: `pnpm build`
3. Copy `.env.example` to `.env` and set `ACCESS_TOKEN` to a high-entropy token.
4. Start the desk: `pnpm start`, then open `http://127.0.0.1:3000` (or your configured `PORT`) and enter `ACCESS_TOKEN`.

## Core Capabilities

- **Secretary & Topic-Isolated Workers**: 1 global Secretary delegates tasks without touching pages or cross-topic data (`ToolGate` 100% isolation), while scoped Workers read `<topic-memory>`, run web research, and mutate only their own topic's Living Pages.
- **Deep Living Pages (Subpage Tree · Drag Reorder · Page Refs · Rich Text)**: Hub + indented subpage hierarchy (create, rename, promote to Hub, safe subpage deletion), pointer drag-and-drop block reordering with 100% `block_id` checklist & annotation retention, clickable inline `[[pageId|标题]]` same-topic page references, TipTap 6-type rich text (`H2`, bold, inline code, bullet list, task checklist, blockquote), and live `- [x]` / `- [ ]` Markdown export.
- **Scheduled Background Patrols**: Unref'd `ScheduleRunner` supporting `every:<N>s/m/h`, `daily:<HH>:<MM>`, and legacy daily cron; digest-fingerprint dedupe (`0` duplicate wakes on unchanged pages), active Focus Lease & `human_taken_over` mutual exclusion, and clean `< 2s` shutdown.
- **Zero-Config Web Search/Fetch Resilience**: DeepSeek search/fetch when on `api.deepseek.com` -> zero-key Exa MCP with automatic 1x retry -> direct URL / DuckDuckGo HTML fetch fallback -> clean `<topic-memory>` fallback hint (`0` empty-handed Worker exits).

## Visual Showcase

| Real Live Model (`AI_MODE=live`) Hub Page & Persistent Checklists                    | Live Subpage & Clickable Page Reference                                        |
| ------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------ |
| ![Live Hub Page & Checklists](docs/screenshots/live/01-live-hub-and-checkstates.png) | ![Live Subpage & Page Ref](docs/screenshots/live/02-live-subpage-and-refs.png) |

| Subpage Tree & Hub Promotion (P8)                                             | Pointer Drag Reorder + 100% Retained Checkstates & Annotations (P8)        |
| ----------------------------------------------------------------------------- | -------------------------------------------------------------------------- |
| ![Subpage Tree & Hub Switch](docs/screenshots/p8/01-subpage-tree-and-hub.png) | ![Drag Reorder Retained](docs/screenshots/p8/03-drag-reorder-retained.png) |

| Scheduled Patrol Panel & Dedupe (P7)                                         | Topic Settings & Runtime Mode Badge (P6)                                       |
| ---------------------------------------------------------------------------- | ------------------------------------------------------------------------------ |
| ![Schedules Panel & Run](docs/screenshots/p7/02-schedule-run-and-dedupe.png) | ![Topic Settings & Badge](docs/screenshots/p6/01-topic-settings-and-badge.png) |

## Model & Web Modes

- Always runs in `AI_MODE=live` (all offline fake/mock model paths are removed and disallowed in `src/`).
- Set `OPENAI_BASE_URL` (API root such as `https://api.openai.com/v1` or `https://api.deepseek.com`, not `/chat/completions`), `OPENAI_API_KEY`, and `OPENAI_MODEL` (streaming tool-call capable) in `.env`. Context window defaults to `273000` (override with `OPENAI_CONTEXT_WINDOW`), and max output tokens default to `8192` (override with `OPENAI_MAX_TOKENS`; see [src/runtime/model-config.ts](src/runtime/model-config.ts)).
- Live web lookup works zero-config (DeepSeek search/fetch -> automatic Exa MCP retry -> direct `fetch` -> `<topic-memory>` fallback); read-only runtime mode & model ID are surfaced in the Desk sidebar without exposing credentials.
- History sent to the Secretary/Worker prompt is heuristically trimmed via `estimateTextTokens` ([src/runtime/desk-context.ts](src/runtime/desk-context.ts)). A UTF-8 BOM in `.env` is rejected at startup.

## Persistence & Verification Gates

<!-- GENERATED:README_FACTS:BEGIN -->
- **Persistence**: Node.js built-in `node:sqlite` (`STRICT` tables, **Schema v19**, 10 tables, no ORM).
- **Architecture Surface**: 7 planes, 21 tools, 14 `/api/v1/desk/*` HTTP endpoints, 5 Desk SSE events (see [Architecture Map](docs/ARCHITECTURE_MAP.md)).
- **Static & Architecture Gate (`pnpm check`)**: `pnpm run arch:check && pnpm run audit:v2 && pnpm run lint && pnpm run audit:agents && pnpm run typecheck`
<!-- GENERATED:README_FACTS:END -->

- Incompatible older databases (outside supported migration paths) are rejected untouched; point `DB_PATH` at a new file to start fresh.
- Full local CI gate (`check` + `build` + PBT + 17 black-box verify cases + `audit:diff`): `pnpm run verify:ci` (or `pnpm run verify:pbt` for fast property/invariant suites after `pnpm run build:server`, and `pnpm test` for the black-box suite)
- Consolidated Playwright Command Desk E2E journeys (using local OpenAI SSE HTTP fixtures; reuses `dist/` by default, pass `--build` to rebuild): `pnpm run verify:e2e` (`verify:e2e:core`, `verify:e2e:workspace`, `verify:e2e:resilience`)
- 10-turn real API & web probe acceptance (requires `.env` creds): `pnpm run verify:live`

Licensed under Apache-2.0; see [LICENSE](LICENSE) and [NOTICE](NOTICE).
