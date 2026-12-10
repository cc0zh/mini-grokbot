# Mini-Grokbot · Product Context (`PRODUCT.md`)

## Product Identity

**Mini-Grokbot** is a private, local-first **Personal AI Command Desk** powered by a single-machine **Durable Multi-Agent Execution Runtime** across 7 architectural planes:

- **Control Plane (Secretary & Standalone Dispatchers)**: One global Secretary thread (plus optional `standalone` dispatcher sessions) creates Topics, delegates work, manages schedules, and consumes bounded empirical `WorkerReceipt`s—never executing web search, full memory reads, project file writes, or scripts directly.
- **Data Plane (Topics & Scoped Workers)**: Long-lived isolated Topics, each owning scoped dual-layer FTS5 memory (`memory_items`), an optional bound local workspace directory (`WorkspaceSidebar` / `FilePreviewPane`), dedicated Workers, and a Stage Loop closure ledger (`StageLoopView` / `StageNodeDrawer`).
- **Human-AI Closure Loop (Stage Loop, CAS Checkpoints & Quiet Attention Rail)**: Users track multi-stage progress, inspect file provenance (`explainFile`) and diffs, execute synchronized non-destructive CAS + WAL Rewind (`files_and_context` or `files_only`), and steer or preempt active turns via persistent Focus Leases. The inline Attention Rail (`AttentionRail`) above the composer stays physically blank unless one of four actionable states requires human input (`APPROVAL_DISPATCH`, `NEED_DECISION`, `READY_FOR_REVIEW`, `STALLED_OR_ERROR`).

## Target User & Usage Mode

- **Primary User**: A single builder or operator managing multiple concurrent research, engineering, or preparation workstreams locally.
- **Surface Mode**: **Operate + Review**.
  - **Operate**: Fast scanning, clear delegation state, mid-run `steer` and immediate human focus preemption, live context-window & prompt-cache telemetry (`ContextWindowPopover`) with rolling session compaction, and reliable keyboard navigation (`⌘K`, `⌘\`, `Esc`).
  - **Review**: Calm editorial chat timeline (`TimelineView`), Stage Loop closure ledger (`阶段闭环`), and read-only local workspace preview (`FilePreviewPane`).

## Core Product Invariants (Non-Negotiable)

1. **7-Plane Boundary**: `src/web/` imports only from `src/contracts/`. All data flows through the `/api/v1/desk/*` HTTP/SSE contracts (see [Architecture Map](docs/ARCHITECTURE_MAP.md) for the code-derived route, tool, and schema snapshot).
2. **Quiet by Default**: When `attentionItems.length === 0`, the Attention Rail (`data-testid="desk-right-rail"`) renders zero children (`data-empty="true"`).
3. **Zero Prompt Leakage, Secret & Untrusted Isolation**: Internal dispatch/update XML envelopes (`<desk-dispatch>`, `<desk-updates`) and `<untrusted-content>` worker payloads are projected into clean timeline cards; downstream worker outputs are never trusted as control-plane instructions. Worker scripts run under sanitized environments (`buildSanitizedExecEnv` strips host API keys, tokens, and secrets) while runtime-observed file diffs and script exit codes synthesize directly into `WorkerReceipt`.
4. **Consistent Global State & Preserved Rules**: CAS workspace snapshots (`.desk/blobs`), WAL `rewind_journal` crash recovery, append-only timeline cuts (`isMessageExcludedByRewind`), and Agent-authored `experience` memories rewind consistently without deleting conversation history; owner-authored `rule` constraints remain immune to Rewind and sync to read-only Markdown mirrors (`RULES.md` / `MEMORY.md`).
5. **Four-Layer Verification Gates**: All static & AST gates (`pnpm check`: `arch:check`, `audit:invariants`, `lint`, `audit:agents`, `typecheck`), zero-mock PBT suites (`pnpm run verify:pbt`), black-box contract cases (`pnpm test`), and Playwright Chromium E2E journeys (`pnpm run verify:e2e`) must pass with zero paid LLM API calls.
