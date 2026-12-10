# Mini-Grokbot · Product Context (`PRODUCT.md`)

## Product Identity

**Mini-Grokbot** is a private, local-first **Personal AI Command Desk** built on a 7-plane architecture:

- **Control Plane (Secretary)**: One global Secretary thread (plus optional `standalone` dispatcher sessions) that creates topics, delegates work, tracks receipts, manages schedules, and escalates—never executes web search, full memory reads, project file writes, or scripts directly.
- **Execution Plane (Topics & Workers)**: Long-lived isolated Topics (projects), each owning scoped dual-layer FTS5 memory (`memory_items`), an optional bound local workspace directory (previewed via `WorkspaceSidebar` / `FilePreviewPane`), dedicated Workers, and a Stage Loop closure ledger (`StageLoopView` / `StageNodeDrawer`).
- **Human-AI Loop (Stage Loop, Checkpoints & Quiet Attention Rail)**: Users track multi-stage progress, inspect file-explain provenance and diffs, perform synchronized non-destructive Rewind (`files_and_context` or `files_only`), and steer or take over Workers (`human_taken_over`). The inline Attention Rail (`AttentionRail`) above the composer remains physically blank unless one of four actionable states requires human input (`APPROVAL_DISPATCH`, `NEED_DECISION`, `READY_FOR_REVIEW`, `STALLED_OR_ERROR`).

## Target User & Usage Mode

- **Primary User**: A single power user / builder managing multiple concurrent research, engineering, or preparation workstreams locally.
- **Surface Mode**: **Operate + Review**.
  - **Operate**: Fast scanning, clear delegation state, effortless mid-run `steer` / takeover (`human_taken_over`), live context-window telemetry (`ContextWindowPopover`) with rolling session handoff, and reliable keyboard navigation (`⌘K`, `⌘\`, `Esc`).
  - **Review**: Calm editorial chat timeline (`TimelineView`), Stage Loop closure ledger (`阶段闭环`), and read-only local workspace preview (`FilePreviewPane`)—never a stack of heavy form cards.

## Core Product Invariants (Non-Negotiable)

1. **7-Plane Boundary**: `src/web/` imports only from `src/contracts/`. All data flows through the `/api/v1/desk/*` HTTP/SSE contracts (see [Architecture Map](docs/ARCHITECTURE_MAP.md) for the live code-derived route, tool, and schema snapshot).
2. **Quiet by Default**: When `attentionItems.length === 0`, the Attention Rail (`data-testid="desk-right-rail"`) renders zero children (`data-empty="true"`).
3. **Zero Prompt Leakage, Secret & Untrusted Isolation**: Internal dispatch/callback XML envelopes (`<desk-dispatch>`, `<desk-updates>`) and `<untrusted-content>` worker payloads are parsed into clean, human-readable timeline cards; downstream worker outputs are never trusted as control-plane instructions. CoWorker scripts run with sanitized environments (`buildSanitizedExecEnv` strips host API keys/tokens/secrets) and runtime-observed file/script verification evidence flows into `WorkerReceipt`.
4. **Synchronized Checkpoints & Preserved Rules**: File mutations, message visibility (`isMessageExcludedByRewind`), and Agent-authored memories remain auditable and rewindable without deleting history; owner-authored `rule` memories survive Rewind untouched and sync to read-only Markdown mirrors (`RULES.md` / `MEMORY.md`).
5. **Verification Gates**: All static checks (`pnpm check`: `arch:check`, `audit:v2`, `lint`, `audit:agents`, `typecheck`), PBT (`pnpm run verify:pbt`), black-box cases (`pnpm test`), and consolidated Playwright E2E journeys (`pnpm run verify:e2e`) must remain green.
