# Mini-Grokbot · Design System (`DESIGN.md`)

## Visual World & Aesthetic Direction

**Benchmark**: Native macOS Sequoia & iPadOS productivity craft (Apple Notes, Apple Mail, Spotlight).
**Redesign Stance**: Complete replacement of the legacy gray-card-stack UI. Zero nested card clutter, zero gratuitous gradients, zero decorative AI chrome. Every pixel serves clarity, hierarchy, and calm operational control.

## Surface Hierarchy & Material System

- **Light Mode (Daylight Paper & Vibrancy)**
  - Primary Reading / Chat Canvas: `#ffffff`
  - Sidebar Vibrancy Surface: `rgba(245, 245, 247, 0.84)` with `backdrop-filter: saturate(180%) blur(20px)`
  - Elevated Glass / Floating Bar: `rgba(255, 255, 255, 0.82)` with `backdrop-filter: saturate(180%) blur(20px)`
  - Subtle Secondary Fill: `rgba(0, 0, 0, 0.04)` / Hover `rgba(0, 0, 0, 0.065)`
  - Hairline Separator: `rgba(0, 0, 0, 0.08)`
  - Ink Hierarchy: Primary `#1d1d1f`, Secondary `rgba(29, 29, 31, 0.64)`, Tertiary `rgba(29, 29, 31, 0.42)`
  - System Accents: Blue `#007aff`, Green `#248a3d`, Orange `#c96a00`, Red `#d70015`

- **Dark Mode (Deep Graphite & Translucent Depth)**
  - Primary Reading / Chat Canvas: `#161618`
  - Sidebar Vibrancy Surface: `rgba(28, 28, 30, 0.82)` with `backdrop-filter: saturate(180%) blur(20px)`
  - Elevated Glass / Floating Bar: `rgba(38, 38, 41, 0.82)` with `backdrop-filter: saturate(180%) blur(20px)`
  - Subtle Secondary Fill: `rgba(255, 255, 255, 0.06)` / Hover `rgba(255, 255, 255, 0.095)`
  - Hairline Separator: `rgba(255, 255, 255, 0.10)`
  - Ink Hierarchy: Primary `#f5f5f7`, Secondary `rgba(245, 245, 247, 0.68)`, Tertiary `rgba(245, 245, 247, 0.44)`
  - System Accents: Blue `#0a84ff`, Green `#30d158`, Orange `#ff9f0a`, Red `#ff453a`

## Typography & Optical Craft

- **Font Stack**: `-apple-system, BlinkMacSystemFont, "SF Pro Text", "SF Pro Display", "PingFang SC", "Hiragino Sans GB", "Noto Sans CJK SC", system-ui, sans-serif`
- **Monospace**: `"SF Mono", ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace`
- **Dynamic Type**: All sizes expressed in `rem` (`0.75rem` caption → `0.8125rem` subhead → `0.9375rem` body → `1.125rem` title → `1.625rem` page display) so OS/browser font scaling never breaks alignment.
- **Kerning & Tracking**: `font-kerning: normal; text-rendering: optimizeLegibility;` with tightened optical tracking (`-0.025em` display, `-0.015em` titles).
- **Tabular Numerals**: `font-variant-numeric: tabular-nums` enforced on all timestamps, version numbers (`v1`, `v2`), attention counters, and durations to eliminate layout jitter.

## Four Pillars of Interaction Craft

### 1. Manipulation Feel & Precision

- **Pointer Capture & Pointer Cancel**: Split-pane divider uses `setPointerCapture` / `releasePointerCapture` and handles `onPointerCancel` cleanly to restore prior width on interrupted drags.
- **Gesture Disambiguation**: Divider handle sets `touch-action: none` and `select-none`; document blocks preserve native text selection without triggering block actions.
- **Hysteresis**: Split-pane snap boundaries and hover-intent timers (`110ms` enter / `160ms` leave) prevent boundary flickering and toolbar strobing.
- **Hover Intent**: Living Page block toolbars (Edit, Annotate, Lock, Diff, Delete) stay invisible at rest and appear smoothly on deliberate hover or keyboard focus (`:focus-within`).
- **Touch / Hit Slop**: Small icon controls maintain at least `32px` hit targets via padding or invisible hit-area expansion.
- **Input Buffering**: Per-thread composer drafts persist across thread switches, live streaming, and SSE reconnects; IME composition (`isComposing`) is guarded so CJK input never misfires submit.
- **Inertial Scrolling, Scroll Snap & Rubber-Band Physics**: Smooth momentum scrolling (`overscroll-behavior: contain`), `scroll-margin-top` snap positioning for revision jumps, and crisp spring tactile feedback (`active:scale-[0.97]`, `cubic-bezier(0.22, 1, 0.36, 1)`).

### 2. Responsiveness & Motion Restraint

- Zero decorative animations. Transitions are fast (`150ms–240ms`) and spring-weighted for spatial continuity (sidebar width, split pane, spotlight sheet, subtle block reveal).
- Every animation respects `@media (prefers-reduced-motion: reduce)`.

### 3. Accessibility & Situational Constraints

- Full keyboard operability (`⌘K` Spotlight palette, `⌘\` sidebar toggle, `Esc` dismiss, visible `2px` Apple focus rings `:focus-visible`).
- Responsive layout adapts gracefully under narrow viewports without crushing text into unreadable columns.

### 4. AI Interaction Design

- **Mixed-Initiative**: Living Page is a borderless editorial canvas. Remote updates while editing stage into a non-intrusive glass pill (`有新版本 vN · 应用`). Checkboxes and margin annotations stay visually quiet and persistent.
- **Adjustable Autonomy**: Delegation, mid-run `steer`, Worker takeover (`human_taken_over`), and hand-back are surfaced through one clear, predictable control grammar—eliminating stacked duplicate status cards.
- **Trust Calibration**: Live tool progress appears as a single calm status pill; block changes show a clean hairline accent + inline diff with 1-click revert; right rail stays physically blank when empty.
