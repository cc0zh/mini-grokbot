import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { startChild, stopChild, TEST_LIVE_ENV } from "../server-process.mjs";

const ROOT_URL = new URL("../../../", import.meta.url);

export default async function verifyServerBootContract() {
  const dir = await mkdtemp(join(tmpdir(), "mini-grokbot-boot-contract-"));
  try {
    const badEnv = {
      AI_MODE: "live",
      OPENAI_BASE_URL:
        "http://user-canary:password-canary@127.0.0.1:1/root-canary/v1?token=query-canary",
      OPENAI_API_KEY: "fixture-key-canary",
      OPENAI_MODEL: "fixture",
    };
    let rejected = false;
    try {
      const running = await startChild(join(dir, "config.sqlite"), randomUUID(), badEnv);
      await stopChild(running.child);
    } catch (error) {
      rejected = true;
      assert(Number.isInteger(error.code) && error.code !== 0, "expected nonzero exit");
      const log = `${error.stdout}\n${error.stderr}`;
      assert(!log.includes("-canary"), "child must never log raw credentials or API key");
      assert(error.stderr.includes("OPENAI_BASE_URL"), "stderr must identify OPENAI_BASE_URL");
    }
    assert.equal(rejected, true, "server process must fail fast on invalid model config");

    const v2DbPath = join(dir, "incompatible-v2.sqlite");
    const db = new DatabaseSync(v2DbPath);
    try {
      db.exec(
        "CREATE TABLE external_notes (id INTEGER PRIMARY KEY, text TEXT NOT NULL) STRICT; " +
          "INSERT INTO external_notes (text) VALUES ('记录 📌'); " +
          "PRAGMA user_version = 2;",
      );
    } finally {
      db.close();
    }
    const shaBefore = createHash("sha256")
      .update(await readFile(v2DbPath))
      .digest("hex");
    const inherited = Object.fromEntries(
      Object.entries(process.env).filter(([key]) =>
        /^(systemroot|windir|path|tmp|temp|tmpdir)$/i.test(key),
      ),
    );
    const child = spawn(process.execPath, ["dist/server/http/server.js"], {
      cwd: fileURLToPath(ROOT_URL),
      env: {
        ...inherited,
        ...TEST_LIVE_ENV,
        PORT: "0",
        DB_PATH: v2DbPath,
        ACCESS_TOKEN: "schema-version-fixture-credential",
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8").on("data", (c) => {
      stdout += c;
    });
    child.stderr.setEncoding("utf8").on("data", (c) => {
      stderr += c;
    });
    const [code, signal] = await once(child, "close");
    const shaAfter = createHash("sha256")
      .update(await readFile(v2DbPath))
      .digest("hex");

    assert.equal(signal, null);
    assert.notEqual(code, 0);
    assert.equal(stdout, "");
    assert(stderr.includes("删除数据库文件"));
    assert.match(stderr, /数据库版本 2 不兼容（需要 1）/);
    assert.equal(shaAfter, shaBefore);
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
}
