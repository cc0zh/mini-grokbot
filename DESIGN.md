# Mini-Grokbot · Design System (`DESIGN.md`)

## Visual World & Aesthetic Direction

**Benchmark**: Kettu-calibrated physical surface, lighting, and depth system (`src/web/tokens.css`) paired with macOS-style vibrancy, hairline precision, and calm operational hierarchy.
**Design Stance**: Zero nested card clutter, zero gratuitous gradients, zero decorative AI chrome. Every pixel serves clarity, hierarchy, and calm operational control.

## Surface Hierarchy & Material System

- **Light Mode (Daylight Paper & Navy Hairlines)**: `#f8f8f8` shell, `#ffffff` floating panes, `0.5px` navy hairlines (`rgba(20, 26, 51, 0.08)`), negative-spread ambient shadows, and `inset 0 1px 0 #ffffff` top specular highlights.
- **Dark Mode (Deep Graphite & Specular Depth)**: `#0e0e10` shell, `#141316` / `#1b1a1d` / `#232226` tonal elevation ladder, subtle `inset 0 1px 0 rgba(255, 255, 255, 0.065)` top specular rim, and negative-spread shadows.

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

- **Font Stack**: `-apple-system, BlinkMacSystemFont, "SF Pro Text", "SF Pro Display", "PingFang SC", "Hiragino Sans GB", "Noto Sans CJK SC", system-ui, sans-serif`
- **Monospace**: `"SF Mono", ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, "Liberation Mono", monospace`
- **Dynamic Type**: All sizes expressed in `rem` (`0.75rem` caption → `0.8125rem` label → `0.875rem` body-sm → `0.9375rem` body → `1.0625rem` title → `1.625rem` heading1) so OS/browser font scaling never breaks alignment.
- **Kerning & Tracking**: `font-kerning: normal; text-rendering: optimizeLegibility;` with tightened optical tracking (`-0.015em` titles, `-0.005em` chat prose).
- **Tabular Numerals**: `font-variant-numeric: tabular-nums` enforced on timestamps, attention counters, context token telemetry, file sizes, and stage bounce/stale counters to eliminate layout jitter.

## Four Pillars of Interaction Craft

### 1. Manipulation Feel & Precision

- **Hit Slop & Focus Precision**: Compact icon controls maintain generous touch/pointer hit areas via `.apple-hit-slop`, while interactive surfaces preserve native text selection inside chat prose and file previews.
- **Input Buffering**: Per-thread composer drafts persist via `useDraftBuffer` across thread switches, live streaming, and SSE reconnects; IME composition (`isComposing`) is guarded so CJK input never misfires submit.
- **Inertial Scrolling & Edge Polish**: Smooth momentum scrolling (`.apple-scroll` with `overscroll-behavior-y: contain` and macOS auto-hiding scrollbars), `.kettu-scroll-fade` soft edge fading, sticky frosted `.glass-header` bars, and crisp tactile press feedback (`.apple-press`, `scale(0.975)` with `cubic-bezier(0.2, 0.8, 0.2, 1)`).
- **Non-Intrusive Side Drawers**: `WorkspaceSidebar` (`FilePreviewPane`), `MemoryDrawer`, and `StageNodeDrawer` open cleanly beside the center pane (`desk-center`) without stacking modal clutter or disrupting the active timeline.

### 2. Responsiveness & Motion Restraint

- Zero decorative animations. Transitions are fast (`150ms–220ms`) and spring-weighted (`--ease-apple`) for sidebar width, `cmdk` command palette height, and subtle timeline updates.
- Every animation respects `@media (prefers-reduced-motion: reduce)` and `MotionConfig reducedMotion="user"`.

### 3. Accessibility & Situational Constraints

- Full keyboard operability (`⌘K` / `Ctrl+K` Command Palette, `⌘\` / `Ctrl+\` sidebar compact toggle, `Esc` modal/palette dismiss, visible `2px` focus rings `:focus-visible`).
- Responsive layout adapts gracefully under narrow viewports without crushing text into unreadable columns.

### 4. AI Interaction Design

- **Control vs. Execution Clarity**: Secretary and standalone dispatcher views surface delegation cards (`dispatch_worker`) and rolling session handoff (`handoffSession`), while Worker views expose a calm status bar (`worker-control-bar`) with stage badge, mid-run `steer`, human takeover (`human_taken_over`), and one-click hand-back (`交回秘书管理`).
- **Closure & Rewind Trust**: Stage Loop (`阶段闭环`) visualizes stage nodes, review gates (`READY_FOR_REVIEW` approve/reject), and bounce logs; `FilePreviewPane` and `StageNodeDrawer` present file-explain provenance and explicit Rewind impact previews (`files_and_context` vs. `files_only` + optional Agent memory revert) before applying changes.
- **Quiet Attention & Context Telemetry**: Live tool activity renders as compact inline progress; `ContextWindowPopover` surfaces token segments (`messages`, `system_prompt`, `system_tools`, `capability_tools`, `rules`, `memory_context`, `subagents`) and prompt cache split; the Attention Rail (`desk-right-rail`) stays physically blank when empty.
