import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { TEST_LIVE_ENV } from "../server-process.mjs";

const root = new URL("../../../", import.meta.url);
const TOKEN = "schema-version-fixture-credential";

export default async function verifySchemaVersion() {
  const dir = await mkdtemp(join(tmpdir(), "mini-grokbot-schema-"));
  try {
    const dbPath = join(dir, "incompatible-v2.sqlite");
    const fixture = new DatabaseSync(dbPath);
    try {
      fixture.exec(`
        CREATE TABLE external_notes (id INTEGER PRIMARY KEY, text TEXT NOT NULL) STRICT;
        INSERT INTO external_notes (text) VALUES ('记录 📌');
        PRAGMA user_version = 2;
      `);
    } finally {
      fixture.close();
    }
    const before = createHash("sha256")
      .update(await readFile(dbPath))
      .digest("hex");
    const inherited = Object.fromEntries(
      Object.entries(process.env).filter(([key]) =>
        /^(systemroot|windir|path|tmp|temp|tmpdir)$/i.test(key),
      ),
    );
    const child = spawn(process.execPath, ["dist/transport/server.js"], {
      cwd: fileURLToPath(root),
      env: { ...inherited, ...TEST_LIVE_ENV, PORT: "0", DB_PATH: dbPath, ACCESS_TOKEN: TOKEN },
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
    const [code, signal] = await once(child, "close");
    const after = createHash("sha256")
      .update(await readFile(dbPath))
      .digest("hex");
    assert.equal(signal, null);
    assert.notEqual(code, 0);
    assert.equal(stdout, "");
    assert(stderr.includes("删除数据库文件"));
    assert.match(stderr, /数据库版本 2 不兼容（需要 1）/);
    assert.equal(after, before);
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
}
