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
  const root = "http://127.0.0.1:1/root-canary/v1";
  const key = "fixture-key-canary";
  const valid = { AI_MODE: "live", AI_BASE_URL: root, AI_API_KEY: key, AI_MODEL: "fixture" };
  const cases = [
    ...["AI_API_KEY", "AI_BASE_URL", "AI_MODEL"].map((field) => {
      const env = { ...valid };
      delete env[field];
      return [`missing ${field}`, field, env];
    }),
    ...[
      ["endpoint suffix", `${root}/chat/completions`],
      ["mixed-case endpoint suffix", "HTTPS://h/CHAT/completions"],
      ["non-HTTP scheme", root.replace("http:", "ftp:")],
      ["credentials", root.replace("//", "//user-canary:password-canary@")],
      ["query", `${root}?token=query-canary`],
      ["fragment", `${root}#hash-canary`],
    ].map(([label, url]) => [label, "AI_BASE_URL", { ...valid, AI_BASE_URL: url }]),
  ];
  try {
    const mock = await startChild(dbPath, token, { AI_MODE: "mock" });
    await stopChild(mock.child);

    const failures = [];
    for (const [label, field, env] of cases) {
      try {
        const running = await startChild(dbPath, token, env);
        await stopChild(running.child);
        failures.push(`${label}: reached ready with invalid live config`);
      } catch (error) {
        assert(
          Number.isInteger(error.code) && error.code !== 0,
          `${label}: expected nonzero exit before ready`,
        );
        const log = `${error.stdout}\n${error.stderr}`;
        assert(!log.includes("-canary"), `${label}: child logged raw URL, credentials or key`);
        if (!error.stderr.includes(field))
          failures.push(`${label}: exit ${error.code} did not identify ${field} in stderr`);
      }
    }
    assert.equal(failures.length, 0, failures.join("; "));
    console.log(
      `live-config: mock ready without live settings; ${cases.length} invalid configurations rejected before ready`,
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
