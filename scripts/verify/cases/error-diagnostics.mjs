import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { createRelay } from "../../../dist/runtime/relay.js";
import { createApi } from "../../../dist/web/api.js";
import { createWorkbench } from "../../../dist/web/workbench.js";
import { startChild, stopChild } from "../server-process.mjs";
import { expectT2Json, finishT2Run, withT2Service } from "../service.mjs";

const key = "fixture-secret-canary-0123456789";

export default async function verifyErrorDiagnostics() {
  const dir = await mkdtemp(join(tmpdir(), "mini-grokbot-diagnostics-"));
  await verifyStartupAndSchema(dir);
  let status = 401;
  const upstream = createServer(async (_request, response) => {
    const payload =
      status === 401
        ? {
            error: {
              message: `Invalid API key ${key}`,
              type: "authentication_error",
              code: "invalid_api_key",
            },
          }
        : status === 400
          ? {
              error: {
                message:
                  "The model 'missing-model' does not exist; available models: fixture-chat-model",
                type: "invalid_request_error",
                code: "model_not_found",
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
  const logs = [];
  const originalLog = console.log;
  const originalError = console.error;
  console.log = (...values) => logs.push(values.join(" "));
  console.error = (...values) => logs.push(values.join(" "));
  try {
    await withT2Service(async (api) => {
      await api.startRelay(
        await createRelay({
          env: {
            AI_MODE: "live",
            OPENAI_MODEL: "fixture-chat-model",
            OPENAI_API_KEY: key,
            OPENAI_BASE_URL: `http://127.0.0.1:${upstream.address().port}`,
            OPENAI_CONTEXT_WINDOW: "128000",
          },
        }),
      );
      for (const [code, expected] of [
        [401, "model_config"],
        [400, "model_config"],
        [500, "model_error"],
        [429, "model_error"],
      ]) {
        status = code;
        logs.length = 0;
        const before = await api.snapshot();
        const { run } = await expectT2Json(
          await api.submit({ submissionId: `upstream-${code}`, text: "@统筹 请处理" }),
          202,
        );
        const { terminal } = await finishT2Run(api, before.eventCursor, run.id, "run.failed");
        assert.equal(terminal.reason, expected);
        const output = logs.join("\n");
        assert(!output.includes(key), "no API key in stdout");
        assert(
          !output.includes(key.slice(0, 8)) && !output.includes(key.slice(-8)),
          "no key fragments in stdout",
        );
        const turns = output.split("\n").filter((line) => JSON.parse(line).type === "bot_turn");
        assert.equal(turns.length, 1, "one structured line per failed Bot turn");
        const record = JSON.parse(turns[0]);
        for (const field of [
          "runId",
          "threadId",
          "botId",
          "durationMs",
          "result",
          "upstreamStatus",
          "promptLength",
          "replyLength",
        ])
          assert(Object.hasOwn(record, field), `missing ${field}`);
        assert.equal(record.upstreamStatus, code);
        assert.equal(record.result, expected);
        assert.equal(typeof record.upstreamType, "string");
        assert.equal(typeof record.upstreamCode, "string");
        assert.equal(
          output
            .split("\n")
            .map((line) => {
              try {
                return JSON.parse(line);
              } catch {
                return null;
              }
            })
            .filter((entry) => entry?.type === "run_summary").length,
          1,
          "one Run summary line",
        );
        const workbench = createWorkbench(createApi(api.request));
        try {
          await workbench.open();
          const view = workbench.getSnapshot();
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
      }
    });
  } finally {
    console.log = originalLog;
    console.error = originalError;
    await new Promise((resolve) => upstream.close(resolve));
    await rm(dir, { recursive: true, force: true });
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
    assert.equal(freshDb.prepare("PRAGMA user_version").get().user_version, 4);
  } finally {
    freshDb.close();
  }

  const envPath = join(dir, "bom.env");
  await writeFile(
    envPath,
    Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from("AI_MODE=mock\n")]),
  );
  const child = spawn(process.execPath, [`--env-file=${envPath}`, "dist/server.js"], {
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
