import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { expect, it, onTestFinished } from "vitest";
import { scan } from "./scan.mjs";

function fixture() {
  const root = mkdtempSync(path.join(os.tmpdir(), "fitness-"));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  const add = (file, content) => {
    const p = path.join(root, "src/server", file);
    mkdirSync(path.dirname(p), { recursive: true });
    writeFileSync(p, content);
  };
  const module = (id, tables = []) => {
    add(`${id}/module.ts`, "export const name = 1");
    add(`${id}/module.manifest.json`, JSON.stringify({ id, ports: [], db: [], tables }));
  };
  writeFileSync(
    path.join(root, "tsconfig.json"),
    JSON.stringify({
      compilerOptions: { module: "NodeNext", baseUrl: ".", paths: { "@/*": ["src/server/*"] } },
    }),
  );
  return { module, add, read: () => scan(root) };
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
  expect(read().violations.some((v) => v.rule === "cycle")).toBe(false);
  expect(read().signals.some((s) => s.includes("type"))).toBe(true);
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

it("covers the complete current server tree", () => {
  const result = scan();
  expect(result.modules.length).toBeGreaterThan(0);
  expect(result.violations).toEqual([]);
});
