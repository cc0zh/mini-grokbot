# Architecture Scanner Unification & Governance Hardening

## Overview

This document records the unification of static architecture governance into `scripts/architecture/scan.mjs`, the closure of five static/runtime verification blind spots, and the replacement of duplicated Biome overrides and blanket lint exemptions with targeted inline suppressions.

## Implementation Approach

### 1. Single Authoritative Static Scanner (`scripts/architecture/scan.mjs`)

- **Multi-layer coverage (`src/server/`, `src/shared/`, `src/web/`)**: Extended the scanner to walk `src/shared/` and `src/web/` alongside `src/server/` (safely skipping absent directories so minimal server-only test fixtures continue to work). All production files across the three layers now participate in the dependency graph and Tarjan cycle detection, while server module discovery (`module.manifest.json`) remains scoped to `src/server/`.
- **Cross-layer & server boundary enforcement**:
  - Forbids `src/shared/` from importing `src/server/` or `src/web/`.
  - Forbids `src/web/` from importing `src/server/` (and `src/server/` from importing `src/web/`).
  - Adds `http` and `tools.ts` to the server platform boundary check so neither `src/server/http/` nor `src/server/tools.ts` can import vertical business modules.
  - Forbids `src/server/core/` from importing `src/server/tools/` or `src/server/tools.ts`.
- **Template-literal SQL write hardening**: Template expressions (`ts.isTemplateExpression`) now join `n.head.text` and every `span.literal.text` with a `\w+` placeholder token (`__expr__`). SQL write statements appearing after `${...}` interpolations and interpolated table names (e.g. `` `DELETE FROM ${table}` ``) are now caught as `write` violations, while legitimate template-literal SQL writes inside a module's own `store.ts` targeting a literal owned table continue to pass.
- **Capability badge validation**: Extended the `grant()` badge check to also validate `grantModuleStorage()` calls, requiring at least 3 arguments and a non-empty badge literal when a literal is supplied.
- **Dead code removal & `runAdvanceJob` port**: Removed the unreachable store-adapter signal branch (already blocked as `syscall` violations) and added `"runAdvanceJob"` to the recognized `ports` set.

### 2. Workflow Manifest & Full Runtime Parity

- Added `"runAdvanceJob"` to `ports` in `src/server/workflow/module.manifest.json` so the manifest matches `createWorkflowModule` wiring in `src/server/app.ts` and `src/server/workflow/module.ts`.
- Expanded runtime capability parity verification in `src/server/architecture-capabilities.test.ts` from 2 modules (`schedules`, `workflow`) to all 7 modules (`attachments`, `collaboration`, `memory`, `schedules`, `secretary`, `skills`, `workflow`), verifying both `db` capability surfaces and declared `ports` (including `workflow`'s `runAdvanceJob`), and asserting every manifest on disk has a parity entry.

### 3. Consolidation of Lint Rules and Invariant Tests

- **`biome.json`**: Removed the duplicated `src/server/core/**` and `src/server/tools/**` `noRestrictedImports` override blocks (including stale flat-file globs like `**/delegation.js`), removed the blanket `noRestrictedImports` disablement on `db.ts` and `infra/exec-argv.ts`, and removed the blanket `noRestrictedGlobals` / `noJsRestrictedProperties` disablement on `infra/timers.ts`, `infra/web-fetch-guard.ts`, `http/server.ts`, and stale `session.ts`.
- **Targeted inline `biome-ignore` comments**: Added explained, line-scoped `biome-ignore` directives on the exact boundary lines in `src/server/db.ts`, `src/server/infra/exec-argv.ts`, `src/server/http/server.ts`, `src/server/infra/timers.ts`, and `src/server/infra/web-fetch-guard.ts`, keeping unrelated import and global guards (`**/web/**`, test/fixture imports, timers, `fetch`) active across the rest of those files.
- **`src/server/architecture-invariants.test.ts`**: Removed the duplicated forbidden-symbol AST loop (delegating to `scan()`), removed the duplicated AC-15 cross-module regex check and redundant `tools.ts` / `workflow/store.ts` regex checks now enforced by `scan.mjs`, and updated AC-16 to derive module reference regexes dynamically from `verticalModulesAt` (dropping stale `mcp`, `bunny`, and `magpie` names).

## Architectural Rationale & Layer Boundaries

| Layer / Scope                                               | Allowed Dependencies                                                       | Forbidden Dependencies                                                                             | Enforcement                                            |
| ----------------------------------------------------------- | -------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------- | ------------------------------------------------------ |
| `src/shared/`                                               | Pure contracts, `src/shared/`                                              | `src/server/`, `src/web/`, `node:*`                                                                | `scan.mjs` + `biome.json`                              |
| `src/web/`                                                  | `src/shared/`, `src/web/`                                                  | `src/server/`, `node:*`                                                                            | `scan.mjs` + `biome.json`                              |
| `src/server/core/`                                          | `src/shared/`, `src/server/core/`, `src/server/infra/`, `src/server/db.ts` | Vertical modules, `src/server/tools/`, `src/server/tools.ts`, `src/web/`                           | `scan.mjs` + `architecture-invariants.test.ts` (AC-16) |
| `src/server/http/`, `infra/`, `tools/`, `tools.ts`, `db.ts` | Lower/peer platform layers                                                 | Vertical business modules, `src/web/`                                                              | `scan.mjs`                                             |
| Vertical modules (`src/server/<module>/`)                   | Own files, `src/shared/`, `core/` types/ports, `infra/`                    | Other vertical modules, raw DB/host internals, undeclared `db`/`ports`, foreign/dynamic SQL writes | `scan.mjs` + `architecture-capabilities.test.ts`       |

## Trade-offs & Scope

1. **Single gate vs. IDE-time Biome warnings**: Removing `src/server/core/**` and `src/server/tools/**` from `biome.json` eliminates three-way rule duplication and stale globs, at the cost of no longer showing Biome IDE diagnostics for `core` importing vertical modules; `pnpm run arch:check` (included in `pnpm run check` and CI) is now the single authoritative gate.
2. **Non-code asset imports in `src/web/`**: Relative asset imports such as `./styles.css` are allowed when the file exists on disk so TypeScript module resolution in `scan.mjs` does not emit false-positive `resolve` violations, while broken relative imports remain flagged.
3. **Zero runtime behavior change**: All changes are confined to static governance, lint configuration, manifest metadata, and architecture tests; production server and browser runtime behavior is unchanged.

## Verification

- `pnpm run arch:check`: Verifies zero static violations across `src/server/`, `src/shared/`, and `src/web/`.
- `pnpm run arch:contracts`: Verifies all counter-example tests in `scripts/architecture/scan.test.mjs`, all 7-module runtime capability parity checks in `src/server/architecture-capabilities.test.ts`, and invariant/protocol tests.
- `pnpm run check`: Verifies `biome check` (including all targeted inline `biome-ignore` directives), `tsc -b tsconfig.typecheck.json`, and `arch:check`.
