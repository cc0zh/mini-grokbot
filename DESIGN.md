# Mini-Grokbot · Design System (`DESIGN.md`)

## Visual World & Aesthetic Direction

**Benchmark**: `affectUI` Clean token and single-stream layout architecture (`src/web/tokens.css`) paired with `0.5px` hairline borders, restrained tonal elevation, and calm operational hierarchy.
**Design Stance**: Zero third-party CSS frameworks, zero nested card clutter, zero gratuitous gradients, zero decorative AI chrome. Every pixel serves readability, delegation clarity, and low-noise operational control.

## Surface Hierarchy & Material System

- **Light Mode (Clean Paper & Hairline Elevation)**: `#fcfcfc` sidebar shell, `#ffffff` primary canvas and elevated surfaces, `#f7f7f8` / `#f1f1f3` recessed trays and code blocks, and `0.5px` hairline borders (`rgba(0, 0, 0, 0.07)`).
- **Dark Mode (Deep Graphite & Tonal Contrast)**: `#111113` sidebar shell, `#0c0c0d` primary canvas, `#161618` / `#1e1e21` elevated surfaces, and crisp `0.5px` rim borders (`rgba(255, 255, 255, 0.09)`).

<!-- GENERATED:DESIGN_TOKENS:BEGIN -->
| Token                | Light Mode | Dark Mode |
| -------------------- | ---------- | --------- |
| `--shell`            | `#fcfcfc`  | `#111113` |
| `--surface-0`        | `#ffffff`  | `#0c0c0d` |
| `--surface-1`        | `#f7f7f8`  | `#161618` |
| `--surface-2`        | `#f1f1f3`  | `#1e1e21` |
| `--foreground`       | `#141416`  | `#ececef` |
| `--muted-foreground` | `#6b6b72`  | `#96969f` |
| `--faint-foreground` | `#9b9ba3`  | `#63636c` |
| `--primary`          | `#18181b`  | `#ececef` |
| `--attention-dot`    | `#0060e2`  | `#4fb0fe` |
| `--success`          | `#1e8a4f`  | `#5fc88a` |
| `--warning`          | `#b25e00`  | `#f2a15c` |
| `--destructive`      | `#c4320a`  | `#ff8a7a` |
| `--border`           | `#ebebee`  | `#222226` |
<!-- GENERATED:DESIGN_TOKENS:END -->

## Typography & Optical Craft

- **Sans Stack (`--aui-font`)**: `"Inter", -apple-system, BlinkMacSystemFont, "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei UI", "Segoe UI", sans-serif`
- **Monospace Stack (`--aui-font-mono`)**: `"JetBrains Mono", "SF Mono", "Cascadia Mono", Menlo, Consolas, ui-monospace, monospace`
- **Scale & Stream Prose**: `13.5px` (`line-height: 1.55`) operational chrome paired with `14px` (`line-height: 1.68`) `.desk-prose` stream Markdown in a centered `660px` max-width reading lane, clickable inline file-reference pills (`.desk-prose__file-ref`), and zero artificial letter-spacing on CJK text (`:lang(zh)`).
- **Tabular Numerals**: `.tabular-nums` (`font-variant-numeric: tabular-nums`) enforced on timestamps, unread/triage badges, context token segments, todo step counters, diff line stats, and checkpoint ordinals to prevent layout jitter.

## Four Pillars of Interaction Craft

### 1. Manipulation Feel & Spatial Layout

- **Resizable Three-Column Shell**: `ResizableThreeColumnShell` keeps `SidebarNav` (`236px`) collapsible on the left, the active stream + composer centered, and `ContextInspector` (`290px–580px`, persisted width) on the right for read-only workspace previews, branch diffs, and memory rules without stacking modal clutter.
- **Draft, Quote & Attachment Continuity**: Per-thread composer drafts persist across thread switches and SSE reconnects via `useDraftBuffer` with CJK IME composition guards (`isComposing`); selecting stream text surfaces `SelectionQuotePopover` to queue up to 8 structured quotes into `DeskComposer`, alongside drag/paste/picker image attachments (`PendingAttachmentTray` + zoomable lightbox in `AttachmentPreviewCards`) and leading `/` skill completion.

### 2. Responsiveness & Motion Restraint

- Zero decorative animations. Transitions use `--aui-ease` (`cubic-bezier(0.22, 1, 0.36, 1)`) with thin custom scrollbars (`.desk-scroll`) and sticky bottom follow with a floating `回到底部 ↓` pill when scrolled up.
- Background tabs pause active CSS animations via `html[data-page-hidden="true"]`, and `@media (prefers-reduced-motion: reduce)` collapses animation and transition durations globally.

### 3. Accessibility & Keyboard Operability

- Keyboard shortcuts cover `⌘\` / `Ctrl+\` sidebar toggle, `1–9` and `Enter` single-keystroke decision resolution on active choice cards when the composer draft is empty, arrow/Tab navigation in the `/` skill menu, and `Esc` dismissal across dialogs, popovers, and the image lightbox.
- Interactive controls preserve native text selection inside stream prose, code blocks, and file previews while maintaining high-contrast focus outlines (`--aui-focus`).

### 4. AI Interaction Design

- **Control vs. Execution Clarity**: Secretary sessions project delegation summaries, cross-topic `DecisionInbox` triage banners, and rolling session handoffs (`HandoffDivider`), while Co-Worker sessions expose `DeskTopbar` return-to-Secretary navigation, mid-run `steer`, and docked `ProgressTracker` step lists that collapse into a settled summary bar on completion.
- **Inline Workflows, Checkpoints & Quiet Telemetry**: Multi-branch workflows render inline (`InlineWorkflowBlock`) with branch verification badges, diff inspection links into `WorkspacePreviewViews`, and one-click branch promotion; `CheckpointAnchorBar` previews exact file and message-cut counts before applying `files_and_context` or `files_only` Rewind; `ContextWindowWidget` breaks down cached prefix vs. new input tokens; and `ActiveChoiceRail` (`data-testid="desk-right-rail"`) stays physically hidden (`data-empty="true"`) whenever no decision is pending.
