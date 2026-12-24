# Scoped SQL Guards and Capability Re-Badging

## Overview

This document describes the runtime SQL table isolation guard added to `grantModuleStorage` and the badged capability derivation mechanism (`deriveCapability`) introduced to preserve `CAPABILITY_BADGE` audit identity and immutability across built-in modules and third-party extensions.

## Problem & Architectural Rationale

Previously, module storage isolation had two runtime gaps:

1. **Unscoped SQLite execution in `grantModuleStorage`**: `grantModuleStorage` (`src/server/core/capabilities.ts`) verified `ownedTables` only against the `tableNames` array passed to `applyModuleSchema`. Its `sql.exec` and `sql.prepare` methods forwarded raw SQL directly to `db.raw`, and `applyModuleSchema` did not inspect `schemaSql`. Any built-in module or third-party `ModuleRegistration` extension could read, alter, or drop kernel tables (`topics`, `threads`, `runs`, `messages`, `decisions`, `execution_events`, `execution_jobs`), sibling module tables, or execute `ATTACH`/`PRAGMA` commands.
2. **Dropped `CAPABILITY_BADGE` and immutability via object spreads**: `defineBadge` attaches `CAPABILITY_BADGE` as a non-enumerable symbol and freezes the capability object. Object-spreading capabilities in `src/server/app.ts` (`collaboration`), `src/server/schedules/store.ts` (`scheduleData`), and `src/server/workflow/store.ts` (`workflowData`) silently stripped `CAPABILITY_BADGE` and produced mutable plain objects. Additionally, `schedules/store.ts` discarded `applyModuleSchema` and executed DDL directly on `sql.exec`, and `workflow/store.ts` ran its `trace_id` `ALTER TABLE` migration directly on `cap.sql.exec`.

## Implementation Approach

### 1. Fail-Closed SQL Statement & Schema DDL Guard (`src/server/core/sql-guard.ts`)

Because `node:sqlite` (`DatabaseSync` on Node 22.19+ / 22.23.5) does not expose SQLite's `sqlite3_set_authorizer` C API, and the repository must preserve the single `DatabaseSync` connection (for atomic `db.transaction`, `db.afterCommit`, and `PRAGMA foreign_keys = ON` cascades) without adding native addons, we implement a self-contained, zero-dependency, fail-closed SQLite lexer and statement validator in `src/server/core/sql-guard.ts`:

- **Lexing**: Strips `--` line comments, `/* ... */` block comments (failing closed on unterminated comments), single-quoted string literals `'...'` (handling `''` escapes), and blob literals `X'...'`, while extracting unquoted keywords/identifiers and quoted identifiers (`"..."`, `[...]`, `` `...` ``). Unterminated tokens or unexpected characters fail closed.
- **Module DML / `PRAGMA` guard (`validateModuleSql`)**:
  - Splits statements on `;`; rejects empty SQL; rejects multi-statement SQL in `sql.prepare` while validating every statement in `sql.exec` before reaching SQLite.
  - Uses a strict allowlist of leading commands: `SELECT`, `INSERT`, `REPLACE`, `UPDATE`, `DELETE` (with optional `WITH [RECURSIVE]` CTEs), and exact 5-token read-only `PRAGMA table_info(<owned_table>)`.
  - Automatically blocks `ATTACH`, `DETACH`, `VACUUM`, `REINDEX`, `ANALYZE`, `EXPLAIN`, DDL (`CREATE`/`ALTER`/`DROP`), transaction control (`BEGIN`/`COMMIT`/`ROLLBACK`/`SAVEPOINT`/`RELEASE`), arbitrary `PRAGMA`s, and `load_extension(...)`.
  - Validates every table reference in `FROM` (including comma-separated table lists, all `JOIN` forms, parenthesized joins/subqueries), `INSERT/REPLACE INTO`, `UPDATE`, `DELETE FROM`, compound `UNION`/`INTERSECT`/`EXCEPT` arms, CTE bodies, and arbitrarily nested parenthesized subqueries against `ownedTables ∪ cteNames`.
  - Rejects schema-qualified table references (`main.foo`, `temp.foo`), table-valued functions in `FROM`/`JOIN` (e.g., `pragma_table_info('topics')`), and SQLite catalog tables (`sqlite_master`, `sqlite_schema`, `sqlite_temp_master`).
- **Module Schema DDL guard (`validateModuleSchemaSql`)**:
  - Used inside `applyModuleSchema` alongside the `tableNames` ownership check.
  - Allows only `CREATE TABLE [IF NOT EXISTS] <owned> (...) [STRICT | WITHOUT ROWID]`, `CREATE [UNIQUE] INDEX [IF NOT EXISTS] <name> ON <owned> (...) [WHERE ...]`, and `ALTER TABLE <owned> (ADD [COLUMN] ... | DROP [COLUMN] <col> | RENAME COLUMN <old> TO <new>)`.
  - Permits `REFERENCES` clauses targeting either `ownedTables` or the three kernel foreign-key anchor tables (`topics`, `threads`, `decisions`).
  - Rejects `CREATE TABLE ... AS SELECT`, `CREATE TEMP/VIRTUAL TABLE`, `CREATE TRIGGER`, `CREATE VIEW`, `DROP TABLE/INDEX`, `ALTER TABLE ... RENAME TO`, subqueries in DDL, and any DDL targeting unowned tables.

### 2. Badged Capability Derivation (`deriveCapability` in `src/server/core/capabilities.ts`)

Added `deriveCapability(base, extension, options?)`:

- Verifies `base` carries a non-empty `CAPABILITY_BADGE` via `getCapabilityBadge(base)`.
- Copies enumerable properties from `base` excluding any keys specified in `options.omit`.
- Rejects any key in `extension` listed in `FORBIDDEN` (`raw`, `close`, `applyModuleSchema`, kernel run/decision writers).
- Attaches extension properties and re-applies the original non-enumerable `CAPABILITY_BADGE` via `defineBadge`, freezing the derived capability object (`Object.isFrozen === true`). Callers pass frozen sub-objects (such as `Object.freeze({ record: db.trace.record })`) where nested immutability is desired.

### 3. Caller Migrations

- **`src/server/app.ts`** & **`src/server/architecture-capabilities.test.ts`**: Build `collaboration`'s capability via `deriveCapability(grant(db, "collaboration", ...), { trace: Object.freeze({ record: db.trace.record }) })`.
- **`src/server/schedules/store.ts`**: `initScheduleStore` now accepts `Pick<ScheduleStorageCap, "sql" | "applyModuleSchema">` and applies both initial `CREATE TABLE`/`CREATE INDEX` and `ALTER TABLE` column migrations through `cap.applyModuleSchema(..., SCHEDULE_TABLES)`. `scheduleData` returns a frozen, badged adapter via `deriveCapability` omitting `sql`, `applyModuleSchema`, and `trace`.
- **`src/server/workflow/store.ts`**: `initWorkflowDb` routes the `trace_id` `ALTER TABLE` migration through `cap.applyModuleSchema(..., [WORKFLOW_RUNS_TABLE])`. `workflowData` returns a frozen, badged adapter via `deriveCapability` omitting `sql` and `applyModuleSchema`.

## Layer Boundary Decisions

- `src/server/core/sql-guard.ts` lives in the execution kernel (`src/server/core/`), has zero external or business-module imports, and contains zero business-module references (preserving `AC-16`).
- `src/server/db.ts` remains untouched: single-connection `DatabaseSync`, `db.transaction` savepoints, `db.afterCommit`, and SQLite foreign keys continue to operate atomically.
- Public `ModuleStorageCapability` and `ModuleRegistration` contracts remain backward-compatible.

## Trade-Offs & Scope

- **Application-level fail-closed SQL parser vs. SQLite authorizer**: Without `DatabaseSync.prototype.setAuthorizer` in Node 22, enforcement happens in JavaScript before statements reach SQLite. Failing closed on unrecognized SQL forms guarantees unauthorized access is blocked, with the trade-off that exotic SQLite syntax not used by modules (e.g. table-valued functions in `FROM` or schema-qualified table names) is rejected unless explicitly supported.
- **DDL routed exclusively through `applyModuleSchema`**: Module `sql.exec`/`sql.prepare` no longer accept `CREATE`/`ALTER`/`DROP` statements; all schema creation and column migrations must pass through `applyModuleSchema`, unifying static and runtime DDL enforcement.

## Verification

- Unit tests in `src/server/core/capabilities.test.ts` covering DML isolation, comments/string literals, quoted identifiers, CTEs/subqueries/joins, `ATTACH`/`DETACH`/`VACUUM`/`REINDEX`/`PRAGMA`, multi-statement smuggling, `applyModuleSchema` DDL validation, and `deriveCapability`.
- Architecture contract tests in `src/server/architecture-capabilities.test.ts` verifying `getCapabilityBadge` and `Object.isFrozen` across `collaboration`, `schedules`, `workflow`, and third-party `ModuleRegistration` extensions, plus runtime SQL isolation for extensions.
- Full CI verification: `pnpm run check`, `pnpm run arch:contracts`, `pnpm test`, and `pnpm run verify:ci`.
