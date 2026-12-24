# Unify Contract Test Manifests and Harden CI Quality Gates

## 1. Implementation Approach

This change consolidates contract test orchestration, closes local and CI verification blind spots, and removes redundant build work in CI:

1. **Single Contract Test Manifest (`scripts/architecture/contracts.mjs` & `package.json`)**:
   - Exported `CONTRACT_TEST_FILES` as the single source of truth in `scripts/architecture/contracts.mjs`, covering the 5 architecture test suites (`scan.test.mjs`, `history.test.mjs`, `contracts.test.ts`, `architecture-invariants.test.ts`, `architecture-capabilities.test.ts`) and all 9 `*.protocol.test.*` suites (`delegation`, `decisions`, `jobs`, `session`, `execution`, `review`, `schedules`, `workflow`, and `state-consistency`).
   - Added `normalizeContractPath`, `toRepoRelativeContractPath`, and `evaluateContractResults` to normalize POSIX/Windows separators and compare expected suites via exact path equality (`t.file === f`) instead of substring `.includes()`.
   - Enabled direct CLI invocation of `scripts/architecture/contracts.mjs` and pointed `package.json`'s `arch:contracts` script to `node scripts/architecture/contracts.mjs` so the package script and `arch:report` cannot drift.

2. **Changed-File Verification Coverage (`scripts/test-changed.mjs`)**:
   - Extended `planAffectedVerification` to recognize `module.manifest.json` (at root or inside vertical modules), `scripts/architecture/**`, and `.github/workflows/*.yml` via `ARCH_CONTRACTS_RE`, routing them to architecture & contract verification (`vitestMode: "contracts"`, or augmenting `vitest related` when ordinary `src/**` files are also modified).
   - Prepended `"@{upstream}"` to `resolveBranchFallback` before `"origin/main"`, `"main"`, and `"HEAD~1"`, falling through cleanly when no upstream tracking branch is configured.
   - Preserved existing `vitest related` routing for ordinary `src/**` edits.

3. **TypeScript Coverage for Root Configs and Script Tests (`tsconfig.tools.json` & `tsconfig.typecheck.json`)**:
   - Added composite `tsconfig.tools.json` with `"rootDir": "."`, `"allowJs": true`, and isolated output under `.mgb-tmp/tsc-tools` covering `vitest.config.ts`, `vite.config.ts`, `scripts/test-changed.test.ts`, and `scripts/architecture/contracts.test.ts`.
   - Referenced `tsconfig.tools.json` from `tsconfig.typecheck.json` without modifying `tsconfig.app.json`.

4. **CI Workflow Hardening & Build Deduplication (`.github/workflows/ci.yml` & `package.json`)**:
   - Added `rebuild/fp-core` to `on.push.branches` in `.github/workflows/ci.yml`.
   - Hardened `BASE_SHA` resolution in the `Architecture report` step to prefer a valid `github.event.pull_request.base.sha`, then a valid non-zero `github.event.before`, then `HEAD~1`, and finally `HEAD`.
   - Updated `verify:ci` in `package.json` to execute `node scripts/verify-e2e-server.mjs` directly after `pnpm run build`, eliminating the redundant `build:server` pass while keeping standalone `pnpm run test:e2e:server` unchanged.

## 2. Architectural Rationale

- **Single source of truth for runtime contracts**: Previously, `package.json` and `scripts/architecture/contracts.mjs` maintained separate hardcoded lists that omitted 7 of 9 protocol suites, and `contracts.mjs` validated suite presence via substring matching. Unifying the manifest and enforcing exact path equality ensures `arch:contracts`, `arch:report`, and `test:changed` all enforce the same complete contract boundary.
- **No silent 0-test blind spots**: Editing a module manifest, architecture scanner/runner, or CI workflow can break architectural invariants or verification gates without touching any file imported by a unit test. Routing those paths to static scan + contract verification closes the gap without slowing down ordinary `src/**` edits.
- **Branch-aware local diffing & resilient CI base refs**: Checking `@{upstream}` first makes `test:changed` accurate on active integration branches such as `rebuild/fp-core`. Validating commit existence in `ci.yml` prevents failures on shallow clones, root commits, or zero-SHA initial branch pushes.

## 3. Layer Boundary Decisions

- No production runtime code under `src/shared/`, `src/server/`, or `src/web/` was modified; all layer boundaries enforced by `biome.json` and `architecture-invariants.test.ts` remain intact with zero cross-layer coupling.
- `tsconfig.tools.json` is kept separate from `tsconfig.app.json`, `tsconfig.shared.json`, `tsconfig.server.json`, and `tsconfig.web.json` with its own `outDir` (`.mgb-tmp/tsc-tools`) and `tsBuildInfoFile` so tooling/config files (`rootDir: "."`, `allowJs: true`) never pollute application typecheck or build outputs.
- `scripts/test-changed.mjs` dynamically imports `./architecture/scan.mjs` and `./architecture/contracts.mjs` only when architecture/contract verification is triggered, preserving hermetic standalone execution in isolated test sandboxes.

## 4. Trade-offs

1. **Explicit `CONTRACT_TEST_FILES` list + repository-completeness test vs. dynamic glob discovery at runtime**: Keeping an explicit frozen list in `contracts.mjs` makes missing or renamed suites an explicit failure rather than silently dropping a suite; `contracts.test.ts` cross-checks the repo for all `*.protocol.test.*` files so newly added protocol suites cannot be forgotten.
2. **Targeted `contracts` mode vs. full suite on manifest/workflow/arch-script edits**: Running static scan + contract tests instead of the entire repository test suite keeps local `test:changed` fast while still verifying every architectural invariant and protocol contract.
3. **Dedicated `tsconfig.tools.json` vs. expanding `tsconfig.app.json`**: Adding a small composite project avoids changing `rootDir` or enabling `allowJs` on application tests.

## 5. Scope

- Modified: `scripts/architecture/contracts.mjs`, `package.json`, `scripts/test-changed.mjs`, `scripts/test-changed.test.ts`, `tsconfig.typecheck.json`, `.github/workflows/ci.yml`, `vitest.config.ts` (fixed pre-existing `readonly` `setupFiles` type error surfaced by `tsconfig.tools.json`), and `src/server/architecture-invariants.test.ts` (updated AC-17 to verify deduplicated `verify:ci` and standalone `test:e2e:server`).
- Added: `tsconfig.tools.json`, `scripts/architecture/contracts.test.ts`, `docs/ci-contracts-and-quality-gates-pr158.md`.
- Unchanged: `tsconfig.app.json`, standalone `pnpm run test:e2e:server`, and ordinary `src/**` `vitest related` routing.

## 6. Verification

- `pnpm run check` (`biome check`, `tsc -b tsconfig.typecheck.json` including `tsconfig.tools.json`, and `arch:check`).
- `pnpm run arch:contracts` (verifies all 14 suites: 5 architecture + 9 protocol suites with exact path matching).
- `pnpm run arch:report --base HEAD` (verifies `cli.mjs` integration with `contracts.mjs`).
- `pnpm test` (includes `scripts/architecture/contracts.test.ts` and extended `scripts/test-changed.test.ts`).
- `pnpm run verify:ci` (full CI pipeline with deduplicated server build before `verify-e2e-server.mjs`).
