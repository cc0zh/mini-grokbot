import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startChild, stopChild } from "../server-process.mjs";

export default async function verifyLiveConfig() {
  const dir = await mkdtemp(join(tmpdir(), "mini-grokbot-live-config-"));
  const dbPath = join(dir, "config.sqlite");
  const token = randomUUID();
  const badEnv = {
    AI_MODE: "live",
    OPENAI_BASE_URL:
      "http://user-canary:password-canary@127.0.0.1:1/root-canary/v1?token=query-canary",
    OPENAI_API_KEY: "fixture-key-canary",
    OPENAI_MODEL: "fixture",
  };
  try {
    let rejected = false;
    try {
      const running = await startChild(dbPath, token, badEnv);
      await stopChild(running.child);
    } catch (error) {
      rejected = true;
      assert(
        Number.isInteger(error.code) && error.code !== 0,
        "expected nonzero exit before ready",
      );
      const log = `${error.stdout}\n${error.stderr}`;
      assert(!log.includes("-canary"), "child logged raw URL, credentials or key");
      assert(error.stderr.includes("OPENAI_BASE_URL"), "stderr must identify OPENAI_BASE_URL");
    }
    assert.equal(rejected, true, "child process must fail fast on invalid model config");
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
}
