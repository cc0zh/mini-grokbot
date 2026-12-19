# Mini-Grokbot · Personal AI Command Desk

A private, local-first **Durable Multi-Agent Execution Runtime** organized into a **3-zone physical architecture** (`src/shared/`, `src/server/` strict one-way DAG, and `src/web/`) with SQLite WAL as the single source of truth. Cancellation handles, usage anchors and uncommitted background checkpoints live in memory.

- **Control Plane vs. Data Plane Isolation**: One global **Secretary** (plus optional `standalone` dispatcher sessions) orchestrates **Topics**, dispatches workers or multi-branch workflows, triages `worker_ask` relays, manages schedules, and consumes bounded structured `WorkerReceipt`s synthesized from empirical runtime evidence—never touching project files, scripts, web pages, or full memory bodies (`ToolGate` hard enforcement).
- **Separation of Mechanism and Policy**: A single role-colorblind event-driven state machine (`SessionTurnEngine`) executes every session turn through declarative `RoleSpec` policies, unified persistent `session_mailbox` queues (fingerprint-based interrupt coalescing + human focus preemption), monotonic `run_epoch` fencing tokens, and unified worker lifecycle teardown cleanup.
- **Deep Domain Modules & Strict One-Way Server DAG**: Zero-business infrastructure (`src/server/infra/`) underpins self-contained domain verticals (`session/`, `workspace/`, `workflow/`, `memory/`, `schedule/`, `tools/`) with module-private transaction steps and narrow semantic entrypoints, topped by a thin HTTP/SSE transport layer (`src/server/http/`).
- **Fractal Snapshot Sandboxes, Multimodal CAS & Prefix Cache Stability**: Content-addressed workspace snapshots (`.desk/blobs` CAS), isolated Copy-on-Write (`cow_isolated`) and `readonly_shared` sandboxes (`depth <= 2`), and write-ahead `rewind_journal` bind file mutations and append-only timeline cuts for declarative 5-primitive Workflow DAGs and non-destructive Checkpoint Rewind/Fork—paired with CAS image passthrough and 4-segment byte-immutable prompt assembly for Automatic Prefix Caching.

See [Architecture Map](docs/ARCHITECTURE_MAP.md) for the live 3-zone runtime architecture and invariants.

## Quick Start

Requires **Node.js ≥ 22.19.0** and **pnpm 10.4.1**.

1. Install dependencies: `pnpm install --frozen-lockfile`
2. Build client & server: `pnpm build`
3. Copy `.env.example` to `.env` and set `ACCESS_TOKEN` to a high-entropy bearer token.
4. Start the desk: `pnpm start`, then open `http://127.0.0.1:3000` (or your configured `PORT`) and enter `ACCESS_TOKEN`.

## Core Capabilities

- **Conversation history** stays searchable after compaction. Workers use `conversation_search` to find messages and `conversation_read` to follow `[msg:ID]` references, page through long replies or inspect neighboring messages. Both tools read only the current thread's live branch.
- **Session compaction** prepares a checkpoint in the background at the soft limit and compacts synchronously at the hard limit or after a provider overflow. Each committed checkpoint includes the active constraints, corrections, questions and context gaps from a rewindable working-state ledger.
- **Unified Three-Column Command Desk**: `ResizableThreeColumnShell` combines `SidebarNav` (Topic & Co-Worker tree, triage badge, active schedule counter), a single-stream center lane (`DeskTopbar`, `StreamTimeline`, `DeskComposer` with quote-to-steer selection popover, context window telemetry, and docked `todo_write` progress tracker), and `ContextInspector` (`WorkspaceFilesPane`, `MemoryRulesPane`).
- **5-Primitive Workflow DAGs, Checkpoint Rewind & Fork**: Execute multi-branch workflows (`TaskNode`, `ForkEdge`, `VerifyGate`, `LoopEdge`, `JoinNode / HumanGate`) inline via `InlineWorkflowBlock`; inspect per-branch file diffs and empirical verification receipts, fork any historical checkpoint into an isolated `cow_isolated` sandbox, or preview and apply non-destructive CAS + WAL Checkpoint Rewind (`files_and_context` or `files_only` inline in `StreamTimeline`).
- **Daily memory consolidation** runs after 30 minutes of inactivity across the Secretary and Workers. It processes settled turns and working-state corrections one scope at a time, then deduplicates experiences and checks file references. SQLite persists the rolling 24-hour gate, retry deadline, evidence watermarks, category and basis. Owner rules stay immutable. Existing Workers retain the frozen L1 across restarts, and new Workers receive the updated global and topic index. See the [architecture map](docs/ARCHITECTURE_MAP.md) for the administrative action and configuration.
- **3-Tier File-Based Skills & Bidirectional Multimodal Image Loop**: Discover `SKILL.md` definitions across `repo > global > builtin` scopes (shipping 6 built-in skills under `skills/`) with role scoping, leading `/` slash completion in `DeskComposer`, and `activate_skill`; attach or inspect content-addressed PNG/JPEG/WebP/GIF images (`/api/v1/desk/attachments`) with vision-capability gating and deterministic fallback on text-only models.
- **Ask Relay Triage, Scheduled Patrols & Quiet Choice Rail**: Secretary auto-answers routine worker questions while escalating genuine trade-offs to single-slot inline choice cards (`InlineChoiceCards`); unref'd `ScheduleRunner` supports `once` and `recurring` patrols with `.gitignore`-aware workspace digest deduplication (`0` duplicate LLM wakes on unchanged state) and reusable patrol worker binding.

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
- Set `OPENAI_BASE_URL` (API root such as `https://api.openai.com/v1` or `https://api.deepseek.com`), `OPENAI_API_KEY`, and `OPENAI_MODEL` (streaming tool-call capable) in `.env`. Context window defaults to `273000` (`OPENAI_CONTEXT_WINDOW`), max output tokens default to `16384` (`OPENAI_MAX_TOKENS`), and vision support is auto-inferred from `OPENAI_MODEL` unless explicitly overridden via `OPENAI_SUPPORTS_VISION` (`true` / `false`; see [src/server/infra/model-config.ts](src/server/infra/model-config.ts) and [src/server/infra/image-policy.ts](src/server/infra/image-policy.ts)).
- Live web lookup works zero-config (DeepSeek search/fetch -> automatic Exa MCP retry -> direct `fetch` -> memory fallback); read-only runtime mode, vision capability, and model ID are surfaced in the Desk sidebar and composer without exposing credentials.
- Session admission and Desk telemetry share a context budget and provider usage anchors. Sorted tools, static role prompts and frozen L1 memory stay byte-identical as each conversation grows. Changing global constraints appear only in the Worker request tail. A UTF-8 BOM in `.env` is rejected at startup.

## Persistence & Verification Gates

- **Persistence** uses Node.js `node:sqlite` with `STRICT` domain tables and FTS5 indexes for memory and messages. Startup leaves incompatible databases untouched. Set `DB_PATH` to a fresh file path to initialize a clean WAL database.
- **Architecture Surface** spans 3 physical zones (`src/shared/`, `src/server/` one-way DAG, `src/web/`), 36 tools, 16 `/api/v1/desk/*` HTTP endpoints and 6 Desk SSE events (see [Architecture Map](docs/ARCHITECTURE_MAP.md)).
- **Worker programs** use `run_code` to run JavaScript in a fresh QuickJS WASM runtime on a separate Node worker thread. Every child tool call passes through the turn's permission gate. Session-scoped `store` and `load` preserve JSON across programs and follow context rewind. Completed file writes survive a script exception, so check the reported calls before retrying.
- **`pnpm run check`** checks import direction with Biome, runs the complete lint and formatting checks, audits project instructions and runs TypeScript project checks.
- **`pnpm test` and `pnpm test:unit`** run the same source suite with bounded formal exploration. Vitest uses shared worker threads for Node tests and a separate `happy-dom` thread pool for the Desk. Tests use in-memory SQLite, local requests and per-service model streams. No build or API credentials are required.
- **`pnpm test:changed`** selects related tests. Configuration changes trigger the source suite. Use `--dry` to inspect the plan or `--base <ref>` to choose a comparison.
- **`pnpm run trace`** replays the committed incidents with virtual time. The same checks run in Vitest. Use `pnpm trace list`, `pnpm trace inspect <file>` or `pnpm trace replay <file>` for local recordings. Manual replay uses the recorded script results unless you explicitly pass `--real-exec` for a trusted recording.
- **`pnpm run verify:ci`** runs `check`, all tests with `FORMAL_FULL=1`, the production build and the diff audit against `origin/main`.
- **`pnpm run verify:e2e`** builds, starts the compiled server, checks static assets and authentication headers, then exercises the Desk in headless Chromium with a local model fixture. Pass `--screenshots <directory>` to save screenshots.

Licensed under Apache-2.0; see [LICENSE](LICENSE) and [NOTICE](NOTICE).
