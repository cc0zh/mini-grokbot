# Mini-Grokbot · Personal AI Command Desk

A private, local-first AI Command Desk built on a **7-plane architecture**: one global **Secretary** (control plane — creates projects, delegates, tracks receipts, and escalates, never executes directly), isolated long-lived **Topics** with bound local **Workspaces** and scoped **Workers** (execution plane), a **Stage Loop** closure ledger (`阶段闭环`) with synchronized **Checkpoints & Rewind**, **dual-layer FTS5 memory**, live **Context Window** telemetry, and a quiet **Attention Rail** that stays blank unless a dispatch approval, decision, review, or stall needs you.

See [Architecture Map](docs/ARCHITECTURE_MAP.md) for the 7-plane boundaries and [V1 Handoff & Upstream Attribution](docs/handoff.md) for baseline history.

## Quick Start

Requires **Node.js ≥ 22.19.0** and **pnpm 10.4.1**.

1. Install dependencies: `pnpm install --frozen-lockfile`
2. Build client & server: `pnpm build`
3. Copy `.env.example` to `.env` and set `ACCESS_TOKEN` to a high-entropy token.
4. Start the desk: `pnpm start`, then open `http://127.0.0.1:3000` (or your configured `PORT`) and enter `ACCESS_TOKEN`.

## Core Capabilities

- **Secretary & Topic-Isolated Workers**: 1 global Secretary (plus optional `standalone` dispatcher sessions) delegates tasks without touching project files, web search, or full memory details (`ToolGate` 100% isolation), while scoped Workers operate strictly within their own Topic's bound workspace (`project_fs`, `project_exec`), web lookup (`web_search_fetch`), and memory (`topic_memory`).
- **Bound Local Workspaces & File Preview**: Bind any Topic to a local folder (`FolderPickerModal`) or auto-provisioned managed workspace, browse and inspect Markdown, CSV, code, HTML, and image files read-only in `FilePreviewPane`, and trace file provenance (`explainFile`) back to the exact origin message and Checkpoint.
- **Stage Loop Closure Ledger (`阶段闭环`) & Synchronized Rewind**: Track task stages, bounce history, and `READY_FOR_REVIEW` acceptance gates in `StageLoopView` + `StageNodeDrawer`, and preview/execute non-destructive Checkpoint Rewind (`files_and_context` or `files_only`, plus optional Agent-authored memory revert) without erasing conversation history.
- **Dual-Layer FTS5 Memory & Context Telemetry**: Separate hard `rule` constraints from `experience` records across global and topic scopes with SQLite FTS5 (`memory_items_fts`) and read-only Markdown mirrors (`RULES.md` / `MEMORY.md`), rolling session handoff, and per-segment token + prompt-cache telemetry in `ContextWindowPopover`.
- **Scheduled Background Patrols & Web Resilience**: Unref'd `ScheduleRunner` supporting `once` (`runAt`) and `recurring` (`every:<N>s/m/h`, `daily:<HH>:<MM>`, daily cron) with digest-fingerprint dedupe (`0` duplicate wakes on unchanged state), active Focus Lease & `human_taken_over` mutual exclusion, and zero-config web lookup (DeepSeek search/fetch -> automatic Exa MCP retry -> direct `fetch` -> memory fallback).

## Visual Showcase

| Bound Workspace Tree & Read-Only File Preview                                                              | Stage Loop Closure Ledger (`阶段闭环`) & Node Drawer                                               |
| ---------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------- |
| ![Workspace Preview Sidebar](docs/screenshots/closure-ledger-review-loop/01-workspace-preview-sidebar.png) | ![Stage Loop and Drawer](docs/screenshots/closure-ledger-review-loop/04-stage-loop-and-drawer.png) |

| Synchronized Rewind Impact Preview & Confirmation                                         | Local Workspace Folder Picker Modal                                                     |
| ----------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------- |
| ![Rewind Confirm Panel](docs/screenshots/synchronized-rewind/05-rewind-confirm-panel.png) | ![Folder Picker Modal](docs/screenshots/project-creation-ux/04-folder-picker-modal.png) |

| Context Window & Prompt-Cache Telemetry (Dark)                                                 | Dual-Layer Memory Drawer (Rules & Experiences)                                   |
| ---------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------- |
| ![Context Popover Dark](docs/screenshots/context-window-dashboard/01-context-popover-dark.png) | ![Memory Drawer Rules](docs/screenshots/v2-memory-ui/01-memory-drawer-rules.png) |

## Model & Web Modes

- Always runs in `AI_MODE=live` (all offline fake/mock model paths are removed and disallowed in `src/`).
- Set `OPENAI_BASE_URL` (API root such as `https://api.openai.com/v1` or `https://api.deepseek.com`, not `/chat/completions`), `OPENAI_API_KEY`, and `OPENAI_MODEL` (streaming tool-call capable) in `.env`. Context window defaults to `273000` (override with `OPENAI_CONTEXT_WINDOW`), and max output tokens default to `8192` (override with `OPENAI_MAX_TOKENS`; see [src/runtime/model-config.ts](src/runtime/model-config.ts)).
- Live web lookup works zero-config (DeepSeek search/fetch -> automatic Exa MCP retry -> direct `fetch` -> memory fallback); read-only runtime mode & model ID are surfaced in the Desk sidebar and composer telemetry without exposing credentials.
- History sent to the Secretary/Worker prompt is heuristically trimmed via `estimateTextTokens` ([src/runtime/desk-context.ts](src/runtime/desk-context.ts)). A UTF-8 BOM in `.env` is rejected at startup.

## Persistence & Verification Gates

<!-- GENERATED:README_FACTS:BEGIN -->
- **Persistence**: Node.js built-in `node:sqlite` (`STRICT` tables, **Schema v20**, 10 tables, no ORM).
- **Architecture Surface**: 7 planes, 22 tools, 14 `/api/v1/desk/*` HTTP endpoints, 5 Desk SSE events (see [Architecture Map](docs/ARCHITECTURE_MAP.md)).
- **Static & Architecture Gate (`pnpm check`)**: `pnpm run arch:check && pnpm run audit:v2 && pnpm run lint && pnpm run audit:agents && pnpm run typecheck`
<!-- GENERATED:README_FACTS:END -->

- Incompatible older databases (outside supported migration paths) are rejected untouched; point `DB_PATH` at a new file to start fresh.
- Full local CI gate (`check` + `build` + PBT + 17 black-box verify cases + `audit:diff`): `pnpm run verify:ci` (or `pnpm run verify:pbt` for fast property/invariant suites after `pnpm run build:server`, and `pnpm test` for the black-box suite)
- Consolidated Playwright Command Desk E2E journeys (using local OpenAI SSE HTTP fixtures; reuses `dist/` by default, pass `--build` to rebuild): `pnpm run verify:e2e` (`verify:e2e:core`, `verify:e2e:workspace`, `verify:e2e:resilience`)

Licensed under Apache-2.0; see [LICENSE](LICENSE) and [NOTICE](NOTICE).
