# Mini-Grokbot · Personal AI Command Desk

A private, local-first **Durable Multi-Agent Execution Runtime** built on a **7-plane architecture** with SQLite WAL as the single source of truth (RAM retains only disposable cancellation and live-steer handles):

- **Control Plane vs. Data Plane Isolation**: One global **Secretary** (plus optional `standalone` dispatcher sessions) orchestrates **Topics**, dispatches workers or multi-branch workflows, triages `worker_ask` relays, manages schedules, and consumes bounded structured `WorkerReceipt`s synthesized from empirical runtime evidence—never touching project files, scripts, web pages, or full memory bodies (`ToolGate` hard enforcement).
- **Separation of Mechanism and Policy**: A single role-colorblind event-driven state machine (`SessionTurnEngine`) executes every session turn through declarative `RoleSpec` policies, unified persistent `session_mailbox` queues (fingerprint-based interrupt coalescing + human focus preemption), monotonic `run_epoch` fencing tokens, and a unified worker lifecycle teardown fan-in gate (`worker-lifecycle.ts`).
- **Functional Core, Imperative Shell**: Zero-I/O pure policy and state-machine reducers (`TurnKernel`, `AskRelayKernel`, `WorkflowKernel`, `SnapshotMergePolicy`, `MemoryCompactionPolicy`, `SkillPolicy`, `TodoPolicy`, `ImagePolicy`, `ExecutionPolicies`) emit algebraic `KernelEffect[]` interpreted strictly post-commit by `EffectInterpreter`.
- **Fractal Snapshot Sandboxes, Multimodal CAS & Prefix Cache Stability**: Content-addressed workspace snapshots (`.desk/blobs` CAS), isolated Copy-on-Write (`cow_isolated`) and `readonly_shared` sandboxes (`depth <= 2`), and write-ahead `rewind_journal` bind file mutations and append-only timeline cuts (`isMessageExcludedByRewind`) for declarative 5-primitive Workflow DAGs and non-destructive Checkpoint Rewind/Fork—paired with CAS image passthrough and a 4-segment byte-immutable prompt assembly for Automatic Prefix Caching.

See [Architecture Map](docs/ARCHITECTURE_MAP.md) for the 7-plane boundaries and live code-derived architecture snapshot, [Product Context](PRODUCT.md) for product invariants, [Design System](DESIGN.md) for UI surface craft, and [Workflow & Snapshot Design](docs/WORKFLOW_SNAPSHOT_DESIGN.md) for the fractal snapshot and 5-primitive DAG specification.

## Quick Start

Requires **Node.js ≥ 22.19.0** and **pnpm 10.4.1**.

1. Install dependencies: `pnpm install --frozen-lockfile`
2. Build client & server: `pnpm build`
3. Copy `.env.example` to `.env` and set `ACCESS_TOKEN` to a high-entropy bearer token.
4. Start the desk: `pnpm start`, then open `http://127.0.0.1:3000` (or your configured `PORT`) and enter `ACCESS_TOKEN`.

## Core Capabilities

- **Unified Three-Column Command Desk**: `ResizableThreeColumnShell` combines `SidebarNav` (Topic & Co-Worker tree, triage badge, active schedule counter), a single-stream center lane (`DeskTopbar`, `StreamTimeline`, `DeskComposer` with `SelectionQuotePopover` quote-to-steer and docked `ProgressTracker` for `todo_write`), and `ContextInspector` (`WorkspaceFilesPane`, `WorkspacePreviewViews`, `MemoryRulesPane`).
- **5-Primitive Workflow DAGs, Checkpoint Rewind & Fork**: Execute multi-branch workflows (`TaskNode`, `ForkEdge`, `VerifyGate`, `LoopEdge`, `JoinNode / HumanGate`) inline via `InlineWorkflowBlock`; inspect per-branch file diffs and empirical verification receipts, fork any historical checkpoint into an isolated `cow_isolated` sandbox, or preview and apply non-destructive CAS + WAL Checkpoint Rewind (`files_and_context` or `files_only` in `CheckpointAnchorBar`).
- **Memory V0 (Frozen Position-2 L1, 0-Token File Liveness & Idle Compaction)**: Separate owner `rule` constraints (pinned in Position 2 and mirrored to read-only `RULES.md` / `MEMORY.md`) from `experience` entries with SQLite FTS5 (`memory_items_fts`), 0-token disk SHA-256 liveness checks (hard-skipping deleted files and soft-marking modified files for re-verification), domain-colorblind per-Topic idle compaction (`MemoryCompactionRunner` with 4 anti-bloat locks), and live per-segment token + prompt-cache telemetry (`ContextWindowWidget`).
- **3-Tier File-Based Skills & Bidirectional Multimodal Image Loop**: Discover `SKILL.md` definitions across `repo > global > builtin` scopes (shipping 6 built-in skills under `skills/`) with role scoping, leading `/` slash completion in `DeskComposer`, and `activate_skill`; attach or inspect content-addressed PNG/JPEG/WebP/GIF images (`/api/v1/desk/attachments`) with vision-capability gating and deterministic fallback on text-only models.
- **Ask Relay Triage, Scheduled Patrols & Quiet Choice Rail**: Secretary auto-answers routine worker questions while escalating genuine trade-offs to single-slot inline choice cards (`InlineChoiceCards` / `DecisionInbox`, physically hidden when empty); unref'd `ScheduleRunner` supports `once` and `recurring` patrols with `.gitignore`-aware workspace digest deduplication (`0` duplicate LLM wakes on unchanged state) and reusable patrol worker binding.

## Visual Showcase

| Co-Worker Glass-Box Stream Timeline                                    | Parallel Workflow Branches & Empirical Diff Review                           |
| ---------------------------------------------------------------------- | ---------------------------------------------------------------------------- |
| ![Glass-Box Timeline](docs/screenshots/coworker-glassbox-timeline.png) | ![Workflow Parallel Diff](docs/screenshots/workflow-parallel-diff-light.png) |

| Bound Workspace Tree & Read-Only File Preview                | Non-Destructive Checkpoint Rewind Preview                    |
| ------------------------------------------------------------ | ------------------------------------------------------------ |
| ![Workspace Preview](docs/screenshots/workspace-preview.png) | ![Checkpoint Rewind](docs/screenshots/checkpoint-rewind.png) |

| Multimodal Image CAS Passthrough                                         | Leading `/` Slash Skill Menu & Docked `todo_write` Summary        |
| ------------------------------------------------------------------------ | ----------------------------------------------------------------- |
| ![Multimodal Stream](docs/screenshots/multimodal-stream-passthrough.png) | ![Slash Skill Menu](docs/screenshots/slash-skill-menu-worker.png) |

| Settled `todo_write` Progress Summary                              | Context Window & Prompt-Cache Telemetry                                    |
| ------------------------------------------------------------------ | -------------------------------------------------------------------------- |
| ![Todo Summary](docs/screenshots/todo-tracker-settled-summary.png) | ![Context Window Telemetry](docs/screenshots/context-window-telemetry.png) |

## Model & Web Configuration

- Runs strictly in `AI_MODE=live` (zero mock/faux model paths exist in `src/`).
- Set `OPENAI_BASE_URL` (API root such as `https://api.openai.com/v1` or `https://api.deepseek.com`), `OPENAI_API_KEY`, and `OPENAI_MODEL` (streaming tool-call capable) in `.env`. Context window defaults to `273000` (`OPENAI_CONTEXT_WINDOW`), max output tokens default to `16384` (`OPENAI_MAX_TOKENS`), and vision support is auto-inferred from `OPENAI_MODEL` unless explicitly overridden via `OPENAI_SUPPORTS_VISION` (`true` / `false`; see [src/runtime/model-config.ts](src/runtime/model-config.ts)).
- Live web lookup works zero-config (DeepSeek search/fetch -> automatic Exa MCP retry -> direct `fetch` -> memory fallback); read-only runtime mode, vision capability, and model ID are surfaced in the Desk sidebar and composer without exposing credentials.
- Prompt history is trimmed heuristically via `estimateTextTokens` ([src/runtime/desk-context.ts](src/runtime/desk-context.ts)) while keeping Position-0 sorted tools, Position-1 static role prompts, and Position-2 frozen rules/L1 memory byte-invariant. A UTF-8 BOM in `.env` is rejected at startup.

## Persistence & Verification Gates

<!-- GENERATED:README_FACTS:BEGIN -->
- **Persistence**: Node.js built-in `node:sqlite` (`STRICT` tables, **Schema v1**, 18 tables, no ORM).
- **Architecture Surface**: 7 planes, 31 tools, 16 `/api/v1/desk/*` HTTP endpoints, 6 Desk SSE events (see [Architecture Map](docs/ARCHITECTURE_MAP.md)).
- **Static & Architecture Gate (`pnpm check`)**: `pnpm run arch:check && pnpm run audit:invariants && pnpm run lint && pnpm run audit:agents && pnpm run typecheck`
<!-- GENERATED:README_FACTS:END -->

- Incompatible external database files are rejected untouched at startup; point `DB_PATH` at a fresh file path to initialize a clean WAL database.
- Full local CI gate (`check` + `test-changed --self-test` + `build` + bounded state-space formal verification + 15 zero-mock PBT/DST suites + 32 black-box verify cases + `audit:diff`): `pnpm run verify:ci` (or run `pnpm run verify:formal`, `pnpm run verify:pbt`, and `pnpm test` individually after `pnpm run build:server`).
- Consolidated Playwright Command Desk E2E journeys (6 browser suites: `core-loop`, `workspace-memory`, `resilience`, `workflow`, `todo-and-slash-skills`, and `multimodal-image`, driven by local loopback OpenAI SSE HTTP fixtures with zero paid API calls; reuses `dist/` by default, pass `--build` to rebuild): `pnpm run verify:e2e`.

Licensed under Apache-2.0; see [LICENSE](LICENSE) and [NOTICE](NOTICE).
