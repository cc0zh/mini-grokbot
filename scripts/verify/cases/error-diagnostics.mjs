import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { createApi } from "../../../dist/web/api.js";
import { createWorkbench } from "../../../dist/web/workbench.js";
import { startChild, stopChild } from "../server-process.mjs";
import { expectT2Json } from "../service.mjs";
import { readEvents } from "../shared.mjs";

const key = "sk-Qfixture-secret-canary-zXyW5aGe";
const leakedVariants = [
  key,
  `${key.slice(0, 4)}****${key.slice(-4)}`,
  `****${key.slice(-4)}`,
  key.slice(-6),
  key.slice(0, 8),
  key.slice(-8),
  key.slice(0, 4),
  key.slice(-4),
];
const liveEnv = {
  AI_MODE: "live",
  OPENAI_MODEL: "fixture-chat-model",
  OPENAI_API_KEY: key,
  OPENAI_CONTEXT_WINDOW: "128000",
};

export default async function verifyErrorDiagnostics() {
  const dir = await mkdtemp(join(tmpdir(), "mini-grokbot-diagnostics-"));
  let status = 401;
  let authEcho = key;
  let badRequestMessage;
  const upstream = createServer(async (_request, response) => {
    const payload =
      status === 401 || status === 403
        ? {
            error: {
              message: `Your api key: ${authEcho} is invalid`,
              type: "authentication_error",
              code: "invalid_api_key",
            },
          }
        : status === 400
          ? {
              error: {
                message:
                  badRequestMessage ??
                  "The model 'missing-model' does not exist; available models: fixture-chat-model",
                type: "invalid_request_error",
                code: badRequestMessage ? "invalid_request_error" : "model_not_found",
              },
            }
          : {
              error: {
                message: "temporary upstream failure",
                type: "server_error",
                code: "temporary",
              },
            };
    response.writeHead(status, { "Content-Type": "application/json" });
    response.end(JSON.stringify(payload));
  });
  upstream.listen(0, "127.0.0.1");
  await once(upstream, "listening");
  try {
    await verifyStartupAndSchema(dir);
    await withLiveChild(dir, "upstream", upstream.address().port, async (runFailure) => {
      for (const [code, expected, echo, message] of [
        ...leakedVariants.slice(0, 4).map((echo) => [401, "model_config", echo]),
        [403, "model_config", leakedVariants[1]],
        [400, "model_config"],
        [500, "model_error"],
        [429, "model_error"],
        [
          400,
          "model_config",
          undefined,
          "The supported API model names are deepseek-flash, deepseek-v4-pro, but you passed xxx.",
        ],
        [
          400,
          "model_config",
          undefined,
          "The supported API MODEL NAMES  are deepseek-v4.1, but  you passed other-model.",
        ],
        [400, "model_error", undefined, "Invalid request: temperature must be a number."],
      ]) {
        status = code;
        authEcho = echo;
        badRequestMessage = message;
        await runFailure(expected, code, message);
      }
    });
    for (const port of [401, 403, 404, 400]) {
      await assert.rejects(
        async () => {
          const socket = connect({ host: "127.0.0.1", port });
          try {
            await once(socket, "connect", { signal: AbortSignal.timeout(2_000) });
          } finally {
            socket.destroy();
          }
        },
        { code: "ECONNREFUSED" },
        `fixture requires a refused loopback connection on port ${port}`,
      );
      await withLiveChild(dir, `refused-${port}`, port, (runFailure) => runFailure("model_error"));
    }
  } finally {
    await new Promise((resolve) => upstream.close(resolve));
    await rm(dir, { recursive: true, force: true });
  }
}

function assertNoKey(output, surface) {
  for (const [index, variant] of leakedVariants.entries()) {
    assert(!output.includes(variant), `API key variant #${index + 1} leaked in ${surface}`);
  }
}

async function withLiveChild(dir, label, upstreamPort, verify) {
  const dbPath = join(dir, `${label}.sqlite`);
  const token = "diagnostics-smoke-access";
  const { child, origin, stdout, stderr } = await startChild(dbPath, token, {
    ...liveEnv,
    OPENAI_BASE_URL: `http://127.0.0.1:${upstreamPort}`,
  });
  const closed = once(child, "close");
  const request = (path, options = {}) => {
    const headers = new Headers(options.headers);
    headers.set("Authorization", `Bearer ${token}`);
    return fetch(`${origin}${path}`, { signal: AbortSignal.timeout(12_000), ...options, headers });
  };
  const runs = [];
  try {
    const { groups } = await expectT2Json(await request("/api/v1/workspace"), 200);
    const thread = `/api/v1/threads/${encodeURIComponent(groups[0].id)}`;
    await verify(async (expected, code, fixtureMessage) => {
      const before = await expectT2Json(await request(thread), 200);
      const { run } = await expectT2Json(
        await request(`${thread}/runs`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ submissionId: `${label}-${runs.length}`, text: "@统筹 请处理" }),
        }),
        202,
      );
      const sse = await request(`${thread}/events`, {
        headers: {
          Accept: "text/event-stream",
          "Last-Event-ID": `${before.eventEpoch}:${before.eventCursor}`,
        },
      });
      assert.equal(sse.status, 200);
      const accepted = [];
      let terminal;
      for await (const { event, data } of readEvents(sse.body)) {
        assertNoKey(data, "SSE data");
        if (event === "run.accepted") accepted.push(JSON.parse(data).run.id);
        if (event === "run.failed") {
          terminal = JSON.parse(data);
          break;
        }
        assert.notEqual(event, "run.completed", `${label}: expected a failed Run`);
      }
      assert.deepEqual(accepted, [run.id], "exactly one accepted Run");
      assert.equal(terminal?.id, run.id, `${label}: terminal Run ID`);
      assert.equal(
        terminal.reason,
        expected,
        `${label}: HTTP ${code ?? "unavailable"} failure reason${fixtureMessage ? ` (${fixtureMessage})` : ""}`,
      );
      assertNoKey(await (await request(thread)).text(), "API snapshot");
      const workbench = createWorkbench(createApi(request));
      try {
        await workbench.open();
        const view = workbench.getSnapshot();
        assertNoKey(JSON.stringify(view), "UI snapshot");
        assert.equal(
          view.notice.detail,
          expected === "model_config"
            ? "模型连不上：请检查 API 地址、密钥和模型名。材料已保留。"
            : "接力提前停下了。材料已保留。",
        );
        assert.equal(view.notice.action?.[0] === "重试", expected !== "model_config");
      } finally {
        workbench.close();
      }
      runs.push({ run, expected, code });
    });
  } finally {
    await stopChild(child);
    await closed;
  }
  assertNoKey(stdout(), "stdout");
  assertNoKey(stderr(), "stderr");
  for (const name of [dbPath, `${dbPath}-wal`]) {
    const bytes = await readFile(name).catch((error) => {
      if (name !== dbPath && error.code === "ENOENT") return Buffer.alloc(0);
      throw error;
    });
    assertNoKey(bytes, "SQLite database");
  }
  const records = stdout()
    .split(/\r?\n/)
    .filter((line) => line.startsWith("{"))
    .map((line) => JSON.parse(line));
  for (const { run, expected, code } of runs) {
    const turns = records.filter((entry) => entry.type === "bot_turn" && entry.runId === run.id);
    assert.equal(turns.length, 1, "one structured line per failed Bot turn");
    const [record] = turns;
    for (const field of [
      "runId",
      "threadId",
      "botId",
      "durationMs",
      "result",
      "promptLength",
      "replyLength",
    ])
      assert(Object.hasOwn(record, field), `missing ${field}`);
    assert.equal(record.upstreamStatus, code);
    assert.equal(record.result, expected);
    if (code !== undefined) {
      assert(Object.hasOwn(record, "upstreamStatus"));
      assert.equal(typeof record.upstreamType, "string");
      assert.equal(typeof record.upstreamCode, "string");
    }
    if (code === 401 || code === 403) {
      assert.equal(record.upstreamType, "authentication_error");
      assert.equal(record.upstreamCode, "invalid_api_key");
      assert.equal(record.message, "Upstream authentication or authorization failed");
    }
    assert.equal(
      records.filter((entry) => entry.type === "run_summary" && entry.runId === run.id).length,
      1,
      "one Run summary line",
    );
  }
}

async function verifyStartupAndSchema(dir) {
  const mock = await startChild(join(dir, "mock.sqlite"), "banner-mock-token", { AI_MODE: "mock" });
  try {
    assert.match(mock.stdout(), /mode=mock/);
    assert.doesNotMatch(mock.stdout(), /model=|host=|banner-mock-token/);
  } finally {
    await stopChild(mock.child);
  }

  const live = await startChild(join(dir, "live.sqlite"), "banner-live-token", {
    AI_MODE: "live",
    OPENAI_MODEL: "fixture-model",
    OPENAI_API_KEY: "banner-live-secret",
    OPENAI_BASE_URL: "http://127.0.0.1:4321/v1",
    OPENAI_CONTEXT_WINDOW: "128000",
  });
  try {
    assert.match(live.stdout(), /mode=live model=fixture-model host=127\.0\.0\.1/);
    assert.doesNotMatch(live.stdout(), /banner-live-secret|\/v1|OPENAI_API_KEY/);
  } finally {
    await stopChild(live.child);
  }

  const freshDb = new DatabaseSync(join(dir, "mock.sqlite"), { readOnly: true });
  try {
    assert.equal(freshDb.prepare("PRAGMA user_version").get().user_version, 11);
  } finally {
    freshDb.close();
  }

  const envPath = join(dir, "bom.env");
  await writeFile(
    envPath,
    Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from("AI_MODE=mock\n")]),
  );
  const child = spawn(process.execPath, [`--env-file=${envPath}`, "dist/transport/server.js"], {
    cwd: process.cwd(),
    env: {
      PATH: process.env.PATH,
      DB_PATH: join(dir, "bom.sqlite"),
      PORT: "0",
      ACCESS_TOKEN: "bom-token",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let stdout = "";
  let stderr = "";
  child.stdout.setEncoding("utf8").on("data", (data) => {
    stdout += data;
  });
  child.stderr.setEncoding("utf8").on("data", (data) => {
    stderr += data;
  });
  const guard = setTimeout(() => child.kill("SIGKILL"), 5_000);
  const [code] = await once(child, "close");
  clearTimeout(guard);
  assert.notEqual(code, 0, "BOM env must be rejected");
  assert.match(stderr, /BOM/);
  assert.doesNotMatch(stdout, /mode=mock/);
}
