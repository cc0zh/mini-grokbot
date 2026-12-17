import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startChild, stopChild, TEST_LIVE_ENV } from "../server-process.mjs";

export default async function verifyLiveConfig() {
  const dir = await mkdtemp(join(tmpdir(), "mini-grokbot-live-config-"));
  const dbPath = join(dir, "config.sqlite");
  const token = randomUUID();
  const root = "http://127.0.0.1:1/root-canary/v1";
  const key = "fixture-key-canary";
  const valid = {
    AI_MODE: "live",
    OPENAI_BASE_URL: root,
    OPENAI_API_KEY: key,
    OPENAI_MODEL: "fixture",
  };
  const cases = [
    ["disabled mock mode", "AI_MODE", { ...valid, AI_MODE: "mock" }],
    ["invalid AI_MODE value", "AI_MODE", { ...valid, AI_MODE: "invalid" }],
    ...Object.entries({
      AI_API_KEY: key,
      AI_BASE_URL: root,
      AI_MODEL: "fixture",
    }).flatMap(([legacy, value]) => {
      const field = `OPEN${legacy}`;
      const env = { ...valid };
      delete env[field];
      return [
        [`missing ${field}`, field, env],
        [`only legacy ${legacy}`, field, { ...env, [legacy]: value }],
      ];
    }),
    ...["not-a-number", "0", "-1", "10.5", "", "9007199254740992"].map((value) => [
      `invalid live window: ${JSON.stringify(value)}`,
      "OPENAI_CONTEXT_WINDOW",
      { ...valid, OPENAI_CONTEXT_WINDOW: value },
    ]),
    ...[
      ["endpoint suffix", `${root}/chat/completions`],
      ["mixed-case endpoint suffix", "HTTPS://h/CHAT/completions"],
      ["non-HTTP scheme", root.replace("http:", "ftp:")],
      ["credentials", root.replace("//", "//user-canary:password-canary@")],
      ["query", `${root}?token=query-canary`],
      ["fragment", `${root}#hash-canary`],
    ].map(([label, url]) => [label, "OPENAI_BASE_URL", { ...valid, OPENAI_BASE_URL: url }]),
  ];
  try {
    const liveOk = await startChild(dbPath, token, TEST_LIVE_ENV);
    await stopChild(liveOk.child);

    const failures = [];
    for (const [label, field, env] of cases) {
      try {
        const running = await startChild(dbPath, token, env);
        await stopChild(running.child);
        failures.push(`${label}: reached ready with invalid model config`);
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
      `live-config: valid live config ready; mock mode and ${cases.length - 1} invalid configurations rejected before ready`,
    );
  } finally {
    await rm(dir, {
      recursive: true,
      force: true,
      maxRetries: 5,
      retryDelay: 50,
    });
  }
}
