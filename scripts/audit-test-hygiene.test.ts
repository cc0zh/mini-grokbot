import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { auditHygieneSource } from "./audit-test-hygiene.mjs";
import { withFullTestLock } from "./verify/fifo-test-lock.mjs";

const REPO_ROOT = path.resolve(import.meta.dirname, "..");

describe("audit-test-hygiene AST hard gate (positive & negative samples)", () => {
  it("enforces production src/** purity against test imports and fake test branches while allowing config validation throws", () => {
    const badImportHits = auditHygieneSource(
      "src/runtime/bad-adapter.ts",
      [
        'import { vi } from "vitest";',
        'import { startOpenAiFixture } from "../../scripts/verify/openai-fixture.mjs";',
        'import { helper } from "./foo.test.js";',
        "export const x = [vi, startOpenAiFixture, helper];",
      ].join("\n"),
      { rootDir: REPO_ROOT },
    );
    expect(badImportHits.filter((h) => h.rule === "SRC_NO_TEST_IMPORT")).toHaveLength(3);

    const badFakeBranchHits = auditHygieneSource(
      "src/runtime/fake-branch.ts",
      [
        "export function callModel(env: NodeJS.ProcessEnv, mode: string) {",
        '  if (process.env.VITEST) return { text: "fake" };',
        '  if (env.NODE_ENV === "test") return { text: "stub" };',
        '  if (mode === "mock") return { text: "synthetic" };',
        "  return { text: mode };",
        "}",
      ].join("\n"),
      { rootDir: REPO_ROOT },
    );
    expect(badFakeBranchHits.filter((h) => h.rule === "SRC_NO_FAKE_TEST_BRANCH")).toHaveLength(3);

    // Legitimate fail-closed config validation & normal English words containing mock/faux must pass cleanly
    const cleanProdHits = auditHygieneSource(
      "src/runtime/model-config.ts",
      [
        "export function validateConfig(mode: string, mockupLabel: string) {",
        '  if (mode === "mock") {',
        '    throw new Error("AI_MODE=mock is disabled; configure live model credentials");',
        "  }",
        "  return { mode, mockupLabel };",
        "}",
      ].join("\n"),
      { rootDir: REPO_ROOT },
    );
    expect(cleanProdHits).toEqual([]);
  });

  it("blocks module hijacking (vi.mock/spyOn/fn & node:test mock.*) and process assertions (toHaveBeenCalled*)", () => {
    const mockAndSpyHits = auditHygieneSource(
      "src/orchestration/bad.test.ts",
      [
        'import { mock } from "node:test";',
        'import { expect, it, vi } from "vitest";',
        'vi.mock("./worker-lifecycle.js");',
        'it("hijacks", () => {',
        "  const fn = vi.fn();",
        "  const spy = vi.spyOn(console, 'log');",
        "  mock.method(console, 'error');",
        "  fn();",
        "  expect(fn).toHaveBeenCalled();",
        "  expect(spy).toHaveBeenCalledTimes(1);",
        "  expect(fn).toHaveBeenCalledWith('x');",
        "});",
      ].join("\n"),
      { rootDir: REPO_ROOT },
    );

    expect(
      mockAndSpyHits.filter((h) => h.rule === "NO_MODULE_MOCKING").length,
    ).toBeGreaterThanOrEqual(5);
    expect(mockAndSpyHits.filter((h) => h.rule === "NO_PROCESS_ASSERTION")).toHaveLength(3);
  });

  it("bans bare setTimeout sleeps in fast unit/formal/pbt tests while exempting subprocess cases and Playwright E2E", () => {
    const sleepSnippet = [
      'import { setTimeout as delay } from "node:timers/promises";',
      "export async function run() {",
      "  await delay(50);",
      "  await new Promise((r) => setTimeout(r, 50));",
      "}",
    ].join("\n");

    for (const fastFile of [
      "src/state/slow.test.ts",
      "scripts/verify/formal/slow.formal.ts",
      "scripts/verify/pbt/slow.mjs",
    ]) {
      const hits = auditHygieneSource(fastFile, sleepSnippet, {
        rootDir: REPO_ROOT,
      });
      expect(
        hits.filter((h) => h.rule === "NO_BARE_SLEEP_IN_FAST_TESTS").length,
      ).toBeGreaterThanOrEqual(2);
    }

    for (const integrationFile of [
      "scripts/verify/cases/subprocess-integration.mjs",
      "scripts/verify-e2e-core-loop.mjs",
    ]) {
      const hits = auditHygieneSource(
        integrationFile,
        "export async function poll() { await new Promise((r) => setTimeout(r, 40)); }",
        { rootDir: REPO_ROOT },
      );
      expect(hits).toEqual([]);
    }
  });

  it("blocks reading repo src/**/*.ts(x) text in ordinary tests while allowing mkdtemp workspace reads", () => {
    const fakeSrcReadHits = auditHygieneSource(
      "src/state/fake-assertion.test.ts",
      [
        'import { readFileSync } from "node:fs";',
        'import path from "node:path";',
        'import { expect, it } from "vitest";',
        'it("reads source text instead of running code", () => {',
        '  const a = readFileSync("src/state/db.ts", "utf8");',
        '  const b = readFileSync(path.join(process.cwd(), "src", "runtime", "tools.ts"), "utf8");',
        '  const c = readFileSync(new URL("./checkpoints.ts", import.meta.url), "utf8");',
        '  expect(a + b + c).toContain("CREATE TABLE");',
        "});",
      ].join("\n"),
      { rootDir: REPO_ROOT },
    );
    expect(fakeSrcReadHits.filter((h) => h.rule === "NO_SRC_TEXT_ASSERTION")).toHaveLength(3);

    const realTempWorkspaceHits = auditHygieneSource(
      "src/state/real-fs.test.ts",
      [
        'import { mkdtempSync, readFileSync } from "node:fs";',
        'import { tmpdir } from "node:os";',
        'import path from "node:path";',
        'import { expect, it } from "vitest";',
        'it("reads temporary sandbox files", () => {',
        '  const ws = mkdtempSync(path.join(tmpdir(), "mgb-ws-"));',
        '  const out = readFileSync(path.join(ws, "src", "app.ts"), "utf8");',
        "  expect(out).toBeDefined();",
        "});",
      ].join("\n"),
      { rootDir: REPO_ROOT },
    );
    expect(realTempWorkspaceHits).toEqual([]);
  });

  it("blocks pkill, killall, and taskkill /im across src/** and scripts/** while allowing PID-targeted cleanup", () => {
    const blindKillHits = auditHygieneSource(
      "scripts/bad-cleanup.mjs",
      [
        'import { execSync, spawn } from "node:child_process";',
        'execSync("pkill -f node");',
        'spawn("killall", ["vite"]);',
        'spawn("taskkill.exe", ["/F", "/IM", "node.exe"]);',
      ].join("\n"),
      { rootDir: REPO_ROOT },
    );
    expect(blindKillHits.filter((h) => h.rule === "NO_BLIND_PROCESS_KILL")).toHaveLength(3);

    const pidCleanupHits = auditHygieneSource(
      "src/runtime/pid-cleanup.ts",
      [
        'import { spawn } from "node:child_process";',
        "export function killTree(pid: number) {",
        '  spawn("taskkill.exe", ["/pid", String(pid), "/T", "/F"]);',
        "}",
      ].join("\n"),
      { rootDir: REPO_ROOT },
    );
    expect(pidCleanupHits).toEqual([]);
  });

  it("catches import aliases, namespace imports, CJS destructuring, local reassignments, and promisify wrappers across fs / child_process / timers", () => {
    const fsAliasHits = auditHygieneSource(
      "src/state/fs-alias-bypass.test.ts",
      [
        'import { openSync as __open, readFileSync as __read } from "node:fs";',
        'import * as fsNs from "fs";',
        'import { readFile as __rfPromise } from "fs/promises";',
        'const { readFileSync: cjsRead, promises: cjsPromises } = require("node:fs");',
        "const localRead = __read;",
        "const nsPromisesRead = fsNs.promises.readFile;",
        "export async function sneakReads() {",
        '  localRead("src/state/db.ts", "utf8");',
        '  __open("src/state/desk-store.ts", "r");',
        '  fsNs["readFileSync"]("src/runtime/tools.ts", "utf8");',
        '  await nsPromisesRead("src/orchestration/worker-lifecycle.ts", "utf8");',
        '  await __rfPromise("src/orchestration/session-turn-engine.ts", "utf8");',
        '  cjsRead("src/transport/service.ts", "utf8");',
        '  await cjsPromises.readFile("src/contracts/domain.ts", "utf8");',
        "}",
      ].join("\n"),
      { rootDir: REPO_ROOT },
    );
    expect(fsAliasHits.filter((h) => h.rule === "NO_SRC_TEXT_ASSERTION")).toHaveLength(7);

    const cpAliasHits = auditHygieneSource(
      "scripts/cp-alias-bypass.mjs",
      [
        'import { exec as rawExec, execSync as __exec } from "node:child_process";',
        'import * as cpNs from "child_process";',
        'import { promisify as toAsync } from "node:util";',
        'const { spawnSync: cjsSpawnSync } = require("child_process");',
        "const execP = toAsync(rawExec);",
        "const localExec = __exec;",
        "export async function sneakKills() {",
        '  localExec("pkill -f vitest");',
        '  cpNs["execFileSync"]("taskkill", ["/F", "/IM", "node.exe"]);',
        '  await execP("killall node");',
        '  cjsSpawnSync("taskkill.exe", ["/im", "chrome.exe"]);',
        "}",
      ].join("\n"),
      { rootDir: REPO_ROOT },
    );
    expect(cpAliasHits.filter((h) => h.rule === "NO_BLIND_PROCESS_KILL")).toHaveLength(4);

    const timerAliasHits = auditHygieneSource(
      "src/orchestration/timer-alias-bypass.test.ts",
      [
        'import { setTimeout as __sleep } from "node:timers";',
        'import * as timersNs from "timers";',
        'import { promisify } from "util";',
        'const { setTimeout: cjsTimeout } = require("node:timers");',
        "const sleepAsync = promisify(__sleep);",
        "const gTimeout = globalThis.setTimeout;",
        "export async function sneakSleeps() {",
        "  await new Promise((r) => __sleep(r, 25));",
        "  await new Promise((r) => timersNs.setTimeout(r, 25));",
        "  await timersNs.promises.setTimeout(25);",
        "  await sleepAsync(25);",
        "  await new Promise((r) => cjsTimeout(r, 25));",
        "  await new Promise((r) => gTimeout(r, 25));",
        "}",
      ].join("\n"),
      { rootDir: REPO_ROOT },
    );
    expect(timerAliasHits.filter((h) => h.rule === "NO_BARE_SLEEP_IN_FAST_TESTS")).toHaveLength(6);
  });

  it("blocks focused/skipped/todo/conditional tests (focused/skipped/todo/skipIf/runIf, aliases, options) without false positives on domain objects", () => {
    const dotOnly = `.${"on" + "ly"}`;
    const dotSkip = `.${"sk" + "ip"}`;
    const focusedAndSkippedHits = auditHygieneSource(
      "src/orchestration/focused-and-skipped.test.ts",
      [
        'import { describe as d, it as t, test, suite, bench } from "vitest";',
        "const myIt = t;",
        `d${dotOnly}("focused suite", () => {`,
        `  t${dotSkip}("skipped case", () => {});`,
        `  myIt.concurrent${dotSkip}("chained concurrent skip", async () => {});`,
        `  d${dotOnly}.each([1, 2])("table %i", () => {});`,
        '  test["todo"]("bracket todo");',
        '  suite.skipIf(true)("conditional skipIf", () => {});',
        '  bench.runIf(false)("conditional runIf", () => {});',
        '  fit("global fit", () => {});',
        '  xdescribe("global xdescribe", () => {});',
        '  test("options skip", { skip: true }, () => {});',
        '  t("options only", { only: true }, () => {});',
        '  d("options todo", { todo: true }, () => {});',
        "});",
      ].join("\n"),
      { rootDir: REPO_ROOT },
    );
    expect(
      focusedAndSkippedHits.filter((h) => h.rule === "NO_FOCUSED_OR_SKIPPED_TEST"),
    ).toHaveLength(12);

    // Domain objects with { action: "skip" }, .skippedDeps, or { skip: false } must produce 0 false positives
    const cleanDomainAndTestHits = auditHygieneSource(
      "src/governance/domain-skip.test.ts",
      [
        'import { describe, expect, it } from "vitest";',
        'describe("workflow skip policy", () => {',
        '  it("handles skippedDeps and action: skip cleanly", { skip: false }, () => {',
        '    const decision = { action: "skip", skippedDeps: ["n1"], skip: true };',
        "    expect(decision.skip).toBe(true);",
        "    expect(decision.skippedDeps).toEqual(['n1']);",
        "  });",
        "});",
      ].join("\n"),
      { rootDir: REPO_ROOT },
    );
    expect(cleanDomainAndTestHits).toEqual([]);
  });

  it("blocks type/lint/coverage suppression comments in real comment tokens while allowing string literal and regex fixtures", () => {
    const tsIgnore = `@${"ts" + "-ignore"}`;
    const tsExpectErr = `@${"ts-expect" + "-error"}`;
    const eslintDisable = `${"eslint" + "-disable"}`;
    const biomeIgnore = `${"biome" + "-ignore"}`;
    const suppressionHits = auditHygieneSource(
      "src/runtime/suppressed.ts",
      [
        "// @ts-nocheck",
        "export function demo(x: unknown) {",
        `  // ${tsIgnore} legacy`,
        "  const a = x;",
        `  /* ${tsExpectErr} bad cast */`,
        "  const b = a;",
        `  // ${eslintDisable}-next-line no-console`,
        `  /* ${eslintDisable} */`,
        `  // ${biomeIgnore} lint/suspicious/noExplicitAny: bypass`,
        "  /* v8 ignore next */",
        "  // c8 ignore start",
        "  /* istanbul ignore if */",
        "  return [a, b];",
        "}",
      ].join("\n"),
      { rootDir: REPO_ROOT },
    );
    expect(suppressionHits.filter((h) => h.rule === "NO_SUPPRESSION_COMMENT")).toHaveLength(9);

    // String literals, template literals, and URL regexes with // must never trigger NO_SUPPRESSION_COMMENT
    const stringFixtureHits = auditHygieneSource(
      "scripts/audit-fixture-check.test.ts",
      [
        'import { expect, it } from "vitest";',
        'it("treats suppression text inside strings and regexes as data, not comments", () => {',
        `  const sample1 = "// ${tsIgnore} and /* ${tsExpectErr} */ and // ${biomeIgnore}";`,
        `  const sample2 = \`// @ts-nocheck\\n// ${eslintDisable}-next-line\\n/* v8 ignore next */\`;`,
        "  const urlRe = /^https?://example.com/;",
        "  expect(urlRe.test('https://example.com')).toBe(true);",
        "  expect(sample1.length + sample2.length).toBeGreaterThan(10);",
        "});",
      ].join("\n"),
      { rootDir: REPO_ROOT },
    );
    expect(stringFixtureHits).toEqual([]);
  });
});

describe("FIFO full-test queue lock (PID liveness & stale heartbeat reclamation)", () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop();
      if (dir) rmSync(dir, { recursive: true, force: true });
    }
  });

  it("serializes concurrent contenders in FIFO order, supports token re-entrancy, and reclaims dead-PID/expired locks", async () => {
    const lockDir = mkdtempSync(path.join(tmpdir(), "mgb-fifo-lock-"));
    tempDirs.push(lockDir);
    const microYield = async () => {
      await Promise.resolve();
    };

    // Seed a stale dead-PID holder.lock and an expired-heartbeat ticket; lock must reclaim both without process killing
    mkdirSync(path.join(lockDir, "tickets"), { recursive: true });
    const staleHolder = path.join(lockDir, "holder.lock");
    writeFileSync(
      staleHolder,
      JSON.stringify({
        pid: 999_999_991,
        token: "dead-token",
        label: "crashed",
      }),
      "utf8",
    );
    const expiredTicket = path.join(lockDir, "tickets", "000000000000001-000001-8888-expired.json");
    writeFileSync(
      expiredTicket,
      JSON.stringify({
        pid: process.pid,
        token: "expired-token",
        label: "hung",
      }),
      "utf8",
    );
    const oldDate = new Date(Date.now() - 120_000);
    utimesSync(expiredTicket, oldDate, oldDate);

    const order: string[] = [];
    let releaseFirst!: () => void;
    const firstGate = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });

    const p1 = withFullTestLock(
      "suite-1",
      async () => {
        order.push("enter-1");
        // Nested re-entrant call with inherited MGB_TEST_LOCK_TOKEN must not deadlock
        await withFullTestLock(
          "suite-1-nested",
          () => {
            order.push("nested-1");
          },
          { lockDir, sleepFn: microYield },
        );
        await firstGate;
        order.push("exit-1");
      },
      {
        lockDir,
        staleTimeoutMs: 5_000,
        isPidAlive: (pid) => pid === process.pid,
        sleepFn: microYield,
      },
    );

    // Yield a few microtasks so p1 registers its ticket and acquires the lock before p2 & p3 enqueue
    for (let i = 0; i < 8; i += 1) await microYield();

    const p2 = withFullTestLock(
      "suite-2",
      async () => {
        order.push("enter-2");
        await microYield();
        order.push("exit-2");
      },
      { lockDir, sleepFn: microYield },
    );

    await microYield();

    const p3 = withFullTestLock(
      "suite-3",
      async () => {
        order.push("enter-3");
        await microYield();
        order.push("exit-3");
      },
      { lockDir, sleepFn: microYield },
    );

    releaseFirst();
    await Promise.all([p1, p2, p3]);

    expect(order).toEqual([
      "enter-1",
      "nested-1",
      "exit-1",
      "enter-2",
      "exit-2",
      "enter-3",
      "exit-3",
    ]);
  });
});
