# Mini-Grokbot · Product Context (`PRODUCT.md`)

## Product Identity

**Mini-Grokbot** is a private, local-first **Personal AI Command Desk** built on a 7-plane architecture:

- **Control Plane (Secretary)**: One global Secretary thread that delegates, tracks, summarizes, and escalates—never executes raw search or page writes directly.
- **Execution Plane (Topics & Workers)**: Long-lived isolated Topics, each owning scoped memory, dedicated Workers, and block-level **Living Pages**.
- **Human-AI Loop (Living Pages & Attention Deck)**: Users read, check off tasks, edit blocks, and leave block-level annotations on Living Pages. The inline Attention Deck above the composer remains physically blank unless one of four actionable states requires human input (`APPROVAL_DISPATCH`, `NEED_DECISION`, `READY_FOR_REVIEW`, `STALLED_OR_ERROR`).

## Target User & Usage Mode

- **Primary User**: A single power user / builder managing multiple concurrent research, engineering, or preparation workstreams locally.
- **Impeccable Surface Mode**: **Operate + Read**.
  - **Operate**: Fast scanning, clear delegation state, effortless mid-run steering/takeover, reliable keyboard navigation (`⌘K`, `⌘\`, `Esc`).
  - **Read**: Living Pages must read like a calm, editorial document—never a stack of heavy form cards.

## Core Product Invariants (Non-Negotiable)

1. **7-Plane Boundary**: `src/web/` imports only from `src/contracts/`. All data flows through the `/api/v1/desk/*` HTTP/SSE contracts (see [Architecture Map](docs/ARCHITECTURE_MAP.md) for the live code-derived route, tool, and schema snapshot).
2. **Quiet by Default**: When `attentionItems.length === 0`, the Attention Deck (`data-testid="desk-right-rail"`) renders zero children (`data-empty="true"`).
3. **Zero Prompt Leakage**: Internal fast-lane annotation prompts (containing 36-char `blockId` UUIDs) must render as clean, human-readable revision cards in the timeline.
4. **Mixed-Initiative Co-Authoring**: Checkstates and annotations survive in-place Worker block revisions; remote page updates stage non-destructively while the user is actively editing a block.
5. **Verification Gates**: All static checks (`pnpm check`: `arch:check`, `audit:v2`, `lint`, `audit:agents`, `typecheck`), PBT (`pnpm run verify:pbt`), black-box cases (`pnpm test`), and consolidated Playwright E2E journeys (`pnpm run verify:e2e`) must remain green.
