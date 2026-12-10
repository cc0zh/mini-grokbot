# Mini-Grokbot · Personal AI Command Desk

A private, local-first **Durable Multi-Agent Execution Runtime** built on a **7-plane architecture** with SQLite WAL as the single source of truth (RAM retains only disposable cancellation and live-steer handles):

- **Control Plane vs. Data Plane Isolation**: One global **Secretary** (plus optional `standalone` dispatcher sessions) orchestrates **Topics**, dispatches tasks, manages schedules, and consumes bounded structured `WorkerReceipt`s synthesized from empirical runtime evidence—never touching project files, scripts, web pages, or full memory bodies (`ToolGate` hard enforcement).
- **Separation of Mechanism and Policy**: A single role-colorblind event-driven state machine (`SessionTurnEngine`) executes every session turn through declarative `RoleSpec` policies, unified persistent `session_mailbox` queues (fingerprint-based interrupt coalescing + human focus preemption), and monotonic `run_epoch` fencing tokens in single SQLite transactions.
- **Functional Core, Imperative Shell**: Zero-I/O pure policy and state-machine reducers (`TurnKernel`, `ReceiptSynthesisPolicy`, `LivenessPolicy`, `FailurePolicy`, `AttentionPolicy`, `SchedulePolicy`) emit algebraic `KernelEffect[]` interpreted strictly post-commit by `EffectInterpreter`.
- **Consistent Global State & Prefix Cache Stability**: Content-addressed workspace snapshots (`.desk/blobs` CAS) and write-ahead `rewind_journal` bind file mutations, append-only timeline cuts, and memory attribution for non-destructive Checkpoint Rewind (preserving human `rule` constraints while rolling back Agent `experience` records), paired with a 4-segment byte-immutable prompt assembly to maximize Automatic Prefix Caching.

See [Architecture Map](docs/ARCHITECTURE_MAP.md) for the 7-plane boundaries and live code-derived architecture snapshot, [Product Context](PRODUCT.md) for product invariants, and [Design System](DESIGN.md) for UI surface craft.

## Quick Start

Requires **Node.js ≥ 22.19.0** and **pnpm 10.4.1**.

1. Install dependencies: `pnpm install --frozen-lockfile`
2. Build client & server: `pnpm build`
3. Copy `.env.example` to `.env` and set `ACCESS_TOKEN` to a high-entropy bearer token.
4. Start the desk: `pnpm start`, then open `http://127.0.0.1:3000` (or your configured `PORT`) and enter `ACCESS_TOKEN`.

## Core Capabilities

- **Control Plane & Topic-Isolated Data Plane**: Global `secretary` and `standalone` sessions plan and delegate while scoped `worker` sessions execute inside their Topic's bound workspace (`project_fs`, `project_exec`), web lookup (`web_search_fetch`), and dual-layer memory (`topic_memory`).
- **Bound Local Workspaces & File Provenance**: Bind any Topic to a local folder (`FolderPickerModal`) or auto-provisioned managed workspace, inspect Markdown, CSV, code, HTML, and image files read-only in `FilePreviewPane`, and trace file provenance (`explainFile`) back to the originating message and Checkpoint.
- **Stage Loop Closure Ledger (`阶段闭环`) & Synchronized Rewind**: Track task stages, bounce history, and `READY_FOR_REVIEW` acceptance gates in `StageLoopView` + `StageNodeDrawer`, and preview/execute non-destructive CAS + WAL Checkpoint Rewind (`files_and_context` or `files_only`, plus optional Agent-authored memory revert).
- **Dual-Layer FTS5 Memory & Context Telemetry**: Separate hard `rule` constraints from `experience` records across global and topic scopes with SQLite FTS5 (`memory_items_fts`) and read-only Markdown mirrors (`RULES.md` / `MEMORY.md`), rolling session compaction, and per-segment token + prompt-cache telemetry in `ContextWindowPopover`.
- **Scheduled Background Patrols & Quiet Attention Rail**: Unref'd `ScheduleRunner` supporting `once` (`runAt`) and `recurring` (`every:<N>s/m/h`, `daily:<HH>:<MM>`, daily cron) with digest-fingerprint deduplication (`0` duplicate wakes on unchanged state), persisted Focus Lease mutual exclusion, and an Attention Rail that stays physically blank unless an actionable gate requires human input.

## Visual Showcase

| Bound Workspace Tree & Read-Only File Preview                | Stage Loop Closure Ledger (`阶段闭环`) & Node Drawer         |
| ------------------------------------------------------------ | ------------------------------------------------------------ |
| ![Workspace Preview](docs/screenshots/workspace-preview.png) | ![Stage Loop Ledger](docs/screenshots/stage-loop-ledger.png) |

| Synchronized Rewind Impact Preview & Confirmation            | Local Workspace Folder Picker Modal                                      |
| ------------------------------------------------------------ | ------------------------------------------------------------------------ |
| ![Checkpoint Rewind](docs/screenshots/checkpoint-rewind.png) | ![Workspace Folder Picker](docs/screenshots/workspace-folder-picker.png) |

| Context Window & Prompt-Cache Telemetry                                    | Dual-Layer Memory Drawer (Rules & Experiences)               |
| -------------------------------------------------------------------------- | ------------------------------------------------------------ |
| ![Context Window Telemetry](docs/screenshots/context-window-telemetry.png) | ![Dual-Layer Memory](docs/screenshots/dual-layer-memory.png) |

## Model & Web Configuration

- Runs strictly in `AI_MODE=live` (zero mock/faux model paths exist in `src/`).
- Set `OPENAI_BASE_URL` (API root such as `https://api.openai.com/v1` or `https://api.deepseek.com`), `OPENAI_API_KEY`, and `OPENAI_MODEL` (streaming tool-call capable) in `.env`. Context window defaults to `273000` (`OPENAI_CONTEXT_WINDOW`) and max output tokens default to `8192` (`OPENAI_MAX_TOKENS`; see [src/runtime/model-config.ts](src/runtime/model-config.ts)).
- Live web lookup works zero-config (DeepSeek search/fetch -> automatic Exa MCP retry -> direct `fetch` -> memory fallback); read-only runtime mode and model ID are surfaced in the Desk sidebar and composer telemetry without exposing credentials.
- Prompt history is trimmed heuristically via `estimateTextTokens` ([src/runtime/desk-context.ts](src/runtime/desk-context.ts)) while keeping Position-0 sorted tools and Position-1 static role prompts byte-invariant. A UTF-8 BOM in `.env` is rejected at startup.

## Persistence & Verification Gates

<!-- GENERATED:README_FACTS:BEGIN -->
- **Persistence**: Node.js built-in `node:sqlite` (`STRICT` tables, **Schema v1**, 10 tables, no ORM).
- **Architecture Surface**: 7 planes, 22 tools, 14 `/api/v1/desk/*` HTTP endpoints, 5 Desk SSE events (see [Architecture Map](docs/ARCHITECTURE_MAP.md)).
- **Static & Architecture Gate (`pnpm check`)**: `pnpm run arch:check && pnpm run audit:invariants && pnpm run lint && pnpm run audit:agents && pnpm run typecheck`
<!-- GENERATED:README_FACTS:END -->

- Incompatible external database files are rejected untouched at startup; point `DB_PATH` at a fresh file path to initialize a clean WAL database.
- Full local CI gate (`check` + `build` + 6 zero-mock PBT/DST suites + 15 black-box verify cases + `audit:diff`): `pnpm run verify:ci` (or `pnpm run verify:pbt` for fast property/invariant suites after `pnpm run build:server`, and `pnpm test` for the black-box contract suite).
- Consolidated Playwright Command Desk E2E journeys (using local loopback OpenAI SSE HTTP fixtures with zero paid API calls; reuses `dist/` by default, pass `--build` to rebuild): `pnpm run verify:e2e` (`verify:e2e:core`, `verify:e2e:workspace`, `verify:e2e:resilience`).

Licensed under Apache-2.0; see [LICENSE](LICENSE) and [NOTICE](NOTICE).
