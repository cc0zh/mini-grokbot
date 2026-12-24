import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { expect, it, onTestFinished } from "vitest";
import { scan } from "./scan.mjs";

function fixture() {
  const root = mkdtempSync(path.join(os.tmpdir(), "fitness-"));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  const addAt = (relFile, content) => {
    const p = path.join(root, relFile);
    mkdirSync(path.dirname(p), { recursive: true });
    writeFileSync(p, content);
  };
  const add = (file, content) => addAt(path.join("src/server", file), content);
  const module = (id, tables = [], ports = []) => {
    add(`${id}/module.ts`, "export const name = 1");
    add(`${id}/module.manifest.json`, JSON.stringify({ id, ports, db: [], tables }));
  };
  writeFileSync(
    path.join(root, "tsconfig.json"),
    JSON.stringify({
      compilerOptions: { module: "NodeNext", baseUrl: ".", paths: { "@/*": ["src/server/*"] } },
    }),
  );
  return { module, add, addAt, read: () => scan(root) };
}

it("includes an eighth directory before it is registered and does not misread local raw values", () => {
  const { add, read, module } = fixture();
  add("newone/service.ts", "const raw = {raw: 42}; console.log(raw.raw)");
  expect(read().violations.map((v) => v.rule)).toEqual(["manifest"]);
  module("newone");
  expect(read().violations).toEqual([]);
  add("newone/hidden.ts", `deps.db['updateRun'](); import('../core/jobs.js')`);
  expect(read().violations.map((v) => v.rule)).toEqual(
    expect.arrayContaining(["authority", "syscall"]),
  );
});

it("follows re-exports, path aliases, type-only references, dynamic imports and cycles", () => {
  const { add, read, module } = fixture();
  module("one");
  module("two");
  add("one/module.ts", `export {name} from '@/two/module.js';`);
  add("two/module.ts", `const m = import('../one/module.js');`);
  add("core/x.ts", `type X=import('../two/module.js').X`);
  const result = read();
  expect(result.violations.filter((v) => v.rule === "boundary")).toHaveLength(3);
  expect(result.violations.some((v) => v.rule === "cycle")).toBe(true);
  add("two/module.ts", `import type {X} from '../one/module.js'`);
  expect(read().violations.some((v) => v.rule === "cycle")).toBe(true);
  expect(read().signals.some((s) => s.includes("type"))).toBe(false);
});

it("blocks type-only cycles in src/server/core and direct node:fs imports in vertical modules", () => {
  const { add, read, module } = fixture();
  module("files");
  add("core/a.ts", `import type { B } from './b.js'; export interface A { b?: B }`);
  add("core/b.ts", `import type { A } from './a.js'; export interface B { a?: A }`);
  add("files/reader.ts", `import { readFileSync } from 'node:fs'; export const r = readFileSync;`);
  add(
    "files/async-reader.ts",
    `import { readFile } from 'node:fs/promises'; export const ar = readFile;`,
  );
  const result = read();
  expect(
    result.violations.some((v) => v.rule === "cycle" && v.message.includes("src/server/core/a.ts")),
  ).toBe(true);
  expect(
    result.violations.filter((v) => v.rule === "host" && v.file.startsWith("src/server/files/")),
  ).toHaveLength(2);
  expect(result.signals.some((s) => s.includes("type-only") || s.includes("node:fs"))).toBe(false);
});

it("rejects table collisions and writes outside the declared store even with SQL case differences", () => {
  const { add, read, module } = fixture();
  module("one", ["items"]);
  module("two", ["ITEMS"]);
  add(
    "one/store.ts",
    `db.raw.exec('UPDATE items SET active = 0');db.raw.exec('delete from "foreign_table"')`,
  );
  add("one/domain.ts", `db.raw.exec('INSERT INTO items VALUES (1)')`);
  const result = read();
  expect(result.violations.filter((v) => v.rule === "write")).toHaveLength(2);
  expect(result.violations.some((v) => v.rule === "table")).toBe(true);
});

it("a store declaration does not authorize kernel lifecycle writes or code loading by variable", () => {
  const { module, add, read } = fixture();
  module("extra", ["extra_state"]);
  add("extra/store.ts", "import(name); db['transitionDecisionStatus'](); db.updateRun();");
  const bad = read().violations;
  expect(bad.filter((v) => v.rule === "syscall")).toHaveLength(2);
  expect(bad.some((v) => v.rule === "dynamic")).toBe(true);
});

it("flags template-span SQL writes and interpolated table targets while allowing owned literal tables in store.ts", () => {
  const { module, add, read } = fixture();
  module("one", ["items"]);
  add(
    "one/store.ts",
    [
      "const col = 'title';",
      "const prefix = '/* q */';",
      "const target = 'items';",
      "export const ok = `UPDATE items SET ${col} = 1`;",
      "export const afterSpan = `${prefix} DELETE FROM foreign_table`;",
      "export const dynamicDelete = `DELETE FROM ${target}`;",
      "export const dynamicUpdate = `UPDATE ${target} SET title = 'x'`;",
    ].join("\n"),
  );
  add("one/service.ts", "const p = ''; export const leak = `${p} INSERT INTO items VALUES (1)`;");
  const writes = read().violations.filter((v) => v.rule === "write");
  expect(writes).toHaveLength(4);
  expect(writes.map((v) => v.message)).toEqual(
    expect.arrayContaining(["one → foreign_table", "one → __expr__", "one → items"]),
  );
});

it("enforces http, tools.ts, and core -> tools boundaries", () => {
  const { module, add, read } = fixture();
  module("one");
  add("tools/prim.ts", "export const p = 1;");
  add("tools.ts", `import { name } from './one/module.js'; export const t = name;`);
  add("http/server.ts", `import { name } from '../one/module.js'; export const h = name;`);
  add(
    "core/engine.ts",
    `import { p } from '../tools/prim.js'; import { t } from '../tools.js'; export const c = p + t;`,
  );
  const boundaries = read().violations.filter((v) => v.rule === "boundary");
  expect(boundaries).toHaveLength(4);
  expect(boundaries.map((v) => `${v.file}:${v.message}`)).toEqual(
    expect.arrayContaining([
      "src/server/tools.ts:tools.ts → src/server/one/module.ts",
      "src/server/http/server.ts:http → src/server/one/module.ts",
      "src/server/core/engine.ts:core → src/server/tools/prim.ts",
      "src/server/core/engine.ts:core → src/server/tools.ts",
    ]),
  );
});

it("walks src/shared and src/web for cross-layer boundaries and cycles", () => {
  const { add, addAt, read } = fixture();
  add("core/x.ts", "export const x = 1;");
  addAt("src/shared/a.ts", `import { x } from '../server/core/x.js'; export const a = x;`);
  addAt("src/shared/b.ts", `import { w } from '../web/app.js'; export const b = w;`);
  addAt(
    "src/web/app.ts",
    `import { x } from '../server/core/x.js'; import { p } from './peer.js'; export const w = x + p;`,
  );
  addAt("src/web/peer.ts", `import { w } from './app.js'; export const p = w;`);
  const result = read();
  const boundaries = result.violations.filter((v) => v.rule === "boundary");
  expect(boundaries.map((v) => v.message)).toEqual(
    expect.arrayContaining([
      "shared → src/server/core/x.ts",
      "shared → src/web/app.ts",
      "web → src/server/core/x.ts",
    ]),
  );
  expect(result.violations.some((v) => v.rule === "cycle" && v.message.includes("src/web/"))).toBe(
    true,
  );
});

it("validates grantModuleStorage() arguments and non-empty badge literals", () => {
  const { add, read } = fixture();
  add(
    "app.ts",
    [
      "declare function grantModuleStorage(...args: unknown[]): unknown;",
      "grantModuleStorage(db, 'mod');",
      "grantModuleStorage(db, '   ', ['tbl']);",
      "grantModuleStorage(db, 'mod', ['tbl'], 'getTopic');",
    ].join("\n"),
  );
  const auth = read().violations.filter((v) => v.rule === "authority");
  expect(auth).toHaveLength(2);
});

it("enforces runAdvanceJob port declarations", () => {
  const { module, add, read } = fixture();
  module("wf");
  add(
    "wf/module.ts",
    "export function f(deps: { runAdvanceJob?: () => void }) { deps.runAdvanceJob?.(); }",
  );
  expect(
    read().violations.some(
      (v) => v.rule === "authority" && v.message.includes("ports.runAdvanceJob"),
    ),
  ).toBe(true);
  add(
    "wf/module.manifest.json",
    JSON.stringify({ id: "wf", ports: ["runAdvanceJob"], db: [], tables: [] }),
  );
  expect(read().violations).toEqual([]);
});

it("enforces host entrypoint-only imports and bans direct db.ts imports from vertical modules", () => {
  const { module, add, read } = fixture();
  module("demo", ["demo_items"]);
  add("db.ts", "export interface KernelDb { getTopic(): unknown; }");
  add(
    "demo/store.ts",
    `import type { KernelDb } from '../db.js'; export const t: KernelDb | null = null;`,
  );
  add("demo/internal.ts", `export const helper = 1;`);
  add(
    "demo/module.ts",
    `import type { KernelDb } from '../db.js'; export const ok: KernelDb | null = null;`,
  );
  add("app.ts", `import { helper } from './demo/internal.js'; export const a = helper;`);
  add("session.ts", `import { helper } from './demo/internal.js'; export const s = helper;`);
  add("module-storage.ts", `import { t } from './demo/store.js'; export const m = t;`);
  const boundaries = read().violations.filter((v) => v.rule === "boundary");
  expect(boundaries.map((v) => `${v.file}:${v.message}`)).toEqual(
    expect.arrayContaining([
      expect.stringContaining("src/server/demo/store.ts:demo → src/server/db.ts"),
      expect.stringContaining("src/server/demo/module.ts:demo → src/server/db.ts"),
      expect.stringContaining("src/server/app.ts:app.ts → src/server/demo/internal.ts"),
      expect.stringContaining("src/server/session.ts:session.ts → src/server/demo/internal.ts"),
      expect.stringContaining(
        "src/server/module-storage.ts:module-storage.ts → src/server/demo/store.ts",
      ),
    ]),
  );

  // Importing module.ts from host files and removing db.ts imports from vertical modules passes
  add("demo/store.ts", `export const t = 1;`);
  add("demo/module.ts", `export const ok = 1;`);
  add("app.ts", `import { ok } from './demo/module.js'; export const a = ok;`);
  add("session.ts", `import { ok } from './demo/module.js'; export const s = ok;`);
  add("module-storage.ts", `import { ok } from './demo/module.js'; export const m = ok;`);
  expect(read().violations).toEqual([]);
});

it("covers the complete current server tree", () => {
  const result = scan();
  expect(result.modules.length).toBeGreaterThan(0);
  expect(result.violations).toEqual([]);
  expect(result.signals.filter((s) => /type-only|node:fs|fs\/promises/i.test(s))).toEqual([]);
});
