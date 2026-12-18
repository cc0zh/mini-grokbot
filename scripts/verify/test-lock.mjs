import { mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

// SQLite holds the OS file lock for the process. A crash releases it without
// leaving a stale owner to reclaim. This file never contains application data.
export async function withFullTestLock(run) {
  const dir = process.env.MGB_TEST_LOCK_DIR ?? join(tmpdir(), "mini-grokbot-full-test-lock");
  mkdirSync(dir, { recursive: true });
  const lock = new DatabaseSync(join(dir, "suite.sqlite"));
  try {
    lock.exec("PRAGMA busy_timeout = 600000; BEGIN EXCLUSIVE");
    return await run();
  } finally {
    lock.close();
  }
}
