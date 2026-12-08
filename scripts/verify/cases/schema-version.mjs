import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { openDatabase } from "../../../dist/state/db.js";
import { TEST_LIVE_ENV } from "../server-process.mjs";

const root = new URL("../../../", import.meta.url);

const harness = `
import { serve } from ${JSON.stringify(import.meta.resolve("@hono/node-server"))};
import { createService } from ${JSON.stringify(new URL("dist/transport/service.js", root).href)};
const service = createService({
  dbPath: process.env.CASE_DB_PATH,
  accessToken: process.env.CASE_ACCESS_TOKEN,
});
const server = serve({ fetch: service.app.fetch, hostname: "127.0.0.1", port: 0 }, (info) => {
  process.stdout.write(JSON.stringify({ port: info.port }) + "\\n");
  // Unexpectedly reaching readiness is a successful exit, which the case must reject.
  server.close(() => service.close());
});
`;

const sha256 = async (path) =>
  createHash("sha256")
    .update(await readFile(path))
    .digest("hex");

async function runChild(dbPath) {
  const child = spawn(process.execPath, ["--input-type=module", "-e", harness], {
    cwd: fileURLToPath(root),
    env: {
      ...process.env,
      ...TEST_LIVE_ENV,
      CASE_DB_PATH: dbPath,
      CASE_ACCESS_TOKEN: "schema-version-fixture-credential",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let stdout = "";
  let stderr = "";
  child.stdout.setEncoding("utf8").on("data", (chunk) => {
    stdout += chunk;
  });
  child.stderr.setEncoding("utf8").on("data", (chunk) => {
    stderr += chunk;
  });
  const exited = once(child, "close");
  let timer;
  try {
    const [code, signal] = await Promise.race([
      exited,
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error("service did not exit within 15 s")), 15_000);
      }),
    ]);
    return { code, signal, stdout, stderr };
  } catch (error) {
    child.kill("SIGKILL");
    await exited;
    throw new Error(`${error.message}; stdout: ${stdout}; stderr: ${stderr}`);
  } finally {
    clearTimeout(timer);
  }
}

export default async function verifySchemaVersion() {
  const dir = await mkdtemp(join(tmpdir(), "mini-grokbot-schema-"));
  try {
    for (const version of [0, 1, 2, 3, 10, 12, 20]) {
      const dbPath = join(dir, `legacy-v${version}.sqlite`);
      const fixture = new DatabaseSync(dbPath);
      try {
        fixture.exec(`
          CREATE TABLE legacy_notes (id INTEGER PRIMARY KEY, text TEXT NOT NULL) STRICT;
          INSERT INTO legacy_notes (text) VALUES ('旧版记录 📌');
          PRAGMA user_version = ${version};
        `);
        assert.equal(fixture.prepare("PRAGMA user_version").get().user_version, version);
      } finally {
        fixture.close();
      }
      const before = await sha256(dbPath);
      const result = await runChild(dbPath);
      const after = await sha256(dbPath);
      assert.equal(result.signal, null, `service exits by itself, not by signal: ${result.stderr}`);
      assert.notEqual(result.code, 0, "incompatible DB version must exit nonzero");
      assert.equal(result.stdout, "", "service must not report listening");
      assert(
        result.stderr.includes("删除数据库文件"),
        `stderr names the remedy (删除数据库文件); got: ${result.stderr}`,
      );
      assert.match(result.stderr, new RegExp(`数据库版本 ${version} 不兼容（需要 19）`));
      assert.equal(after, before, "DB file bytes unchanged");
      const check = new DatabaseSync(dbPath, { readOnly: true });
      try {
        assert.equal(check.prepare("PRAGMA user_version").get().user_version, version);
      } finally {
        check.close();
      }
      console.log(
        `schema-version v${version}: exit ${result.code}; stderr has 删除数据库文件; unchanged sha256 ${before.slice(0, 12)}/${after.slice(0, 12)}`,
      );
    }
    const fresh = join(dir, "fresh.sqlite");
    const started = await runChild(fresh);
    assert.equal(started.code, 0, started.stderr);
    assert(JSON.parse(started.stdout).port > 0, "fresh database reaches ready");
    const check = new DatabaseSync(fresh, { readOnly: true });
    try {
      assert.equal(check.prepare("PRAGMA user_version").get().user_version, 19);
      assert.equal(
        String(check.prepare("PRAGMA journal_mode").get().journal_mode).toLowerCase(),
        "wal",
      );
    } finally {
      check.close();
    }
    const opened = openDatabase(fresh);
    try {
      assert.equal(Number(opened.prepare("PRAGMA busy_timeout").get().timeout), 5000);
    } finally {
      opened.close();
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
