import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const rootDir = fileURLToPath(new URL("../", import.meta.url));

function runStep(args, label) {
  const res = spawnSync(process.execPath, args, {
    cwd: rootDir,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
  if (res.status !== 0) {
    throw new Error(`${label} failed (${res.status}):\n${res.stdout}\n${res.stderr}`);
  }
}

runStep(["node_modules/typescript/bin/tsc", "--noEmit"], "tsc --noEmit");
runStep(["node_modules/typescript/bin/tsc"], "tsc");
runStep(["scripts/arch-check.mjs"], "arch:check");
runStep(["node_modules/@biomejs/biome/bin/biome", "check", "."], "biome");
console.log("PASS [1/3] 构建与静态门禁 (tsc + arch:check + biome)");

const { KernelStore } = await import("../dist/state/store.js");
const { LawCompiler, LawGate } = await import("../dist/governance/laws.js");

const tempDir = await mkdtemp(join(tmpdir(), "mini-grokbot-p0-"));
try {
  const store = new KernelStore(join(tempDir, "p0.sqlite"));
  const tables = store.db
    .prepare("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name")
    .all()
    .map((r) => String(r.name));
  assert.deepEqual(tables, ["checkpoints", "laws", "projects", "tasks"]);
  const journal = store.db.prepare("PRAGMA journal_mode").get();
  assert.equal(String(journal.journal_mode).toLowerCase(), "wal");
  console.log("PASS [2/3] 4-表 STRICT WAL Schema 契约");

  const proj = store.upsertProject("p0", join(tempDir, "ws"), ["test"]);
  const compiler = new LawCompiler(store.db);
  const gate = new LawGate(store.db);
  compiler.compileFromReason(proj.id, "禁止赋能");
  const viols = gate.verifyArtifacts(proj.id, { "a.md": "赋\u200b能" });
  assert.equal(viols.length, 1);
  store.close();
  console.log("PASS [3/3] LawGate 物理门禁防绕过");
} finally {
  await rm(tempDir, { recursive: true, force: true });
}
