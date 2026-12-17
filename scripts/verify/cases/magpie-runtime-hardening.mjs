import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CAPABILITY_PACK_IDS } from "../../../dist/contracts/tool-catalog.js";
import { createService } from "../../../dist/transport/service.js";
import {
  extractLastUserText,
  isSecretaryRequest,
  sseText,
  sseToolCalls,
  startOpenAiFixture,
} from "../openai-fixture.mjs";

function readMsgText(msg) {
  if (!msg) return "";
  if (typeof msg.content === "string") return msg.content;
  if (Array.isArray(msg.content)) {
    return msg.content.map((p) => (typeof p?.text === "string" ? p.text : "")).join("");
  }
  return String(msg.content ?? "");
}

async function waitUntil(fn, timeoutMs = 15_000, intervalMs = 30) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const val = await fn();
    if (val) return val;
    await new Promise((r) => setTimeout(r, intervalMs).unref());
  }
  return null;
}

export default async function verifyMagpieRuntimeHardening() {
  const root = await mkdtemp(join(tmpdir(), "mgb-magpie-hardening-"));
  const wsDir = join(root, "workspace");
  const subAppDir = join(wsDir, "packages", "app");
  const dbPath = join(root, "desk.sqlite");
  const traceDir = `${dbPath}.traces`;
  const envFilePath = join(root, ".env.hot");
  const token = `magpie-token-${randomUUID()}`;

  await mkdir(subAppDir, { recursive: true });
  await writeFile(
    join(subAppDir, "subcheck.mjs"),
    'console.log("SUB_CWD=" + process.cwd());\n',
    "utf8",
  );
  await writeFile(
    join(wsDir, "pipe-leak.mjs"),
    [
      'import { spawn } from "node:child_process";',
      'const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 12000)"], {',
      '  detached: true, stdio: ["ignore", "inherit", "inherit"], windowsHide: true',
      "});",
      "child.unref();",
      'console.log("PARENT_EXITED");',
    ].join("\n"),
    "utf8",
  );
  await writeFile(join(wsDir, "hang.mjs"), "setInterval(() => {}, 1000);\n", "utf8");
  await writeFile(
    join(wsDir, "check-fail.mjs"),
    'console.error("UNIT_TEST_FAILED_BUG"); process.exit(1);\n',
    "utf8",
  );
  await writeFile(join(wsDir, "check-ok.mjs"), 'console.log("TESTS_OK");\n', "utf8");
  await writeFile(join(wsDir, "aba.txt"), "version=0\n", "utf8");

  await writeFile(
    envFilePath,
    [
      "OPENAI_MODEL=magpie-v1",
      "OPENAI_BACKGROUND_MODEL=magpie-bg-v1",
      "OPENAI_SUPPORTS_VISION=false",
    ].join("\n"),
    "utf8",
  );

  const state = {
    verifWorkerId: null,
    verifDispatches: 0,
    loopSteerObservedBeforeTurn4: false,
    loopLlmTurns: 0,
    winCwdRejectedInvalidPath: false,
    winPipeDrainDurationMs: null,
    winHangTimedOut: false,
    abaStaleInjected: false,
    abaStaleWriteBlocked: false,
    abaCtxRewindClearedStale: false,
    wfCriticCallCount: 0,
    compactionCalls: 0,
    compactionModels: [],
    compactionRetryFeedbacks: 0,
    compactionSubagentHeaders: [],
    watchdogLongScriptReturned: false,
  };

  let wfTopicId = null;
  let winTopicId = null;

  const fixture = await startOpenAiFixture(async ({ req, res, body }) => {
    const model = String(body?.model ?? "unknown");
    const messages = Array.isArray(body?.messages) ? body.messages : [];
    const lastMsg = messages.at(-1);
    const fullMsgsText = messages.map(readMsgText).join("\n");
    const lastUserText = extractLastUserText(body);
    const headerSession = String(req.headers["x-magpie-session"] ?? "");
    const headerSubagent = req.headers["x-magpie-subagent"]
      ? String(req.headers["x-magpie-subagent"])
      : null;

    // 7. Memory compaction distiller (429 transient backoff + background model + poison-pill retries)
    if (fullMsgsText.includes("<memory-compaction-input")) {
      state.compactionCalls += 1;
      state.compactionModels.push(model);
      if (headerSubagent) state.compactionSubagentHeaders.push(headerSubagent);
      assert(
        headerSession.startsWith("desk:compaction:"),
        `bad compaction header: ${headerSession}`,
      );
      if (fullMsgsText.includes("<previous-output-error")) {
        state.compactionRetryFeedbacks += 1;
      }
      if (state.compactionCalls === 1) {
        res.writeHead(429, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: { message: "429 rate_limit exceeded" } }));
        return;
      }
      if (state.compactionCalls === 2) {
        await sseText(res, "{not-valid-json", { model });
        return;
      }
      if (state.compactionCalls === 3) {
        await sseText(res, '{"wrong_schema": true}', { model });
        return;
      }
      await sseText(res, '{"unclosed_final": ', { model });
      return;
    }

    // 1. Secretary turns (Headers, usage, hot-reload, dispatch verif worker, callback k=2, workflow)
    if (isSecretaryRequest(body)) {
      assert.equal(headerSession, "desk:secretary");
      assert.equal(headerSubagent, null);

      if (
        lastUserText.includes("<desk-updates") &&
        state.verifWorkerId &&
        lastUserText.includes(state.verifWorkerId)
      ) {
        if (lastMsg?.role === "tool") {
          await sseText(res, "已跟进验证失败回调。", { model });
          return;
        }
        const canRetry = state.verifDispatches < 3 && lastUserText.includes('retryBudget="1"');
        if (canRetry) {
          state.verifDispatches += 1;
          await sseToolCalls(
            res,
            [
              {
                name: "dispatch_worker",
                arguments: {
                  topicId: winTopicId,
                  workerSessionId: state.verifWorkerId,
                  brief: "修复验证失败",
                  prompt: "VERIF_K2_TASK",
                },
              },
            ],
            { model },
          );
          return;
        }
        await sseText(res, "验证重派预算已耗尽，停止重派并报告阻塞。", {
          model,
        });
        return;
      }

      if (lastUserText.includes("PING_HOT_1")) {
        await sseText(res, "PONG_HOT_1", {
          model,
          usage: {
            prompt_tokens: 1500,
            completion_tokens: 120,
            prompt_tokens_details: { cached_tokens: 1200 },
            cache_creation_input_tokens: 45,
          },
        });
        return;
      }
      if (lastUserText.includes("PING_HOT_2")) {
        await sseText(res, `PONG_HOT_2_${model}`, { model });
        return;
      }
      if (lastUserText.includes("EXPLICIT_OVERRIDE_PING")) {
        await sseText(res, `EXPLICIT_${model}`, { model });
        return;
      }
      if (lastUserText.includes("DISPATCH_FAIL_VERIF")) {
        if (lastMsg?.role === "tool") {
          const out = JSON.parse(readMsgText(lastMsg));
          state.verifWorkerId = out.workerSessionId ?? out.workerSession?.id ?? state.verifWorkerId;
          await sseText(res, "已派发验证失败排查任务。", { model });
          return;
        }
        state.verifDispatches = 1;
        await sseToolCalls(
          res,
          [
            {
              name: "dispatch_worker",
              arguments: {
                topicId: winTopicId,
                brief: "执行测试并修复",
                prompt: "VERIF_K2_TASK",
              },
            },
          ],
          { model },
        );
        return;
      }
      if (lastUserText.includes("WF_VERDICT_START")) {
        if (lastMsg?.role === "tool") {
          await sseText(res, "已启动评审工作流。", { model });
          return;
        }
        await sseToolCalls(
          res,
          [
            {
              name: "dispatch_workflow",
              arguments: {
                topicId: wfTopicId,
                presetId: "tdd-critic-loop",
                title: "Verdict FailClosed Test",
                prompt: "TAG_WF_VERDICT",
                verifyCommand: "node check-ok.mjs",
              },
            },
          ],
          { model },
        );
        return;
      }
      await sseText(res, "秘书收到。", { model });
      return;
    }

    // Subagent/Workflow header assertion
    if (lastUserText.includes("TAG_WF_VERDICT")) {
      assert(
        headerSession.startsWith("desk:subagent:"),
        `expected subagent header, got ${headerSession}`,
      );
      assert(
        headerSubagent && headerSubagent.length > 0,
        "X-Magpie-Subagent must be sent for workflow node",
      );
      if (lastUserText.includes("以同一审查上下文只读复核")) {
        state.wfCriticCallCount += 1;
        if (state.wfCriticCallCount === 1) {
          // Deliberately emit misleading natural language WITHOUT <verdict> tag -> Fail-Closed must REJECT!
          await sseText(res, "无需打回，无不通过项。", { model });
          return;
        }
        await sseText(res, "复核确认通过，无需打回。\n<verdict>PASS</verdict>", { model });
        return;
      }
      if (lastUserText.includes("编写或更新失败回归测试")) {
        if (lastMsg?.role === "tool") {
          await sseText(res, "已准备好规范测试。", { model });
          return;
        }
        await sseToolCalls(
          res,
          [
            {
              name: "write_project_file",
              arguments: { path: "spec-wf.txt", content: "expected ok\n" },
            },
          ],
          { model },
        );
        return;
      }
      if (lastMsg?.role === "tool") {
        await sseText(res, "实现与校验脚本完成。", { model });
        return;
      }
      await sseToolCalls(
        res,
        [
          {
            name: "write_project_file",
            arguments: {
              path: "impl-wf.mjs",
              content: "export const ok = true;\n",
            },
          },
          {
            name: "run_project_script",
            arguments: { command: "node", args: ["check-ok.mjs"] },
          },
        ],
        { model },
      );
      return;
    }

    // Worker turns must carry coworker session affinity header
    assert(
      headerSession.startsWith("desk:coworker:"),
      `expected coworker header, got ${headerSession}`,
    );

    // 2. Windows cwd + pipe drain + timeout
    if (lastUserText.includes("WIN_EXEC_TEST")) {
      const toolMsgs = messages.filter((m) => m.role === "tool").map(readMsgText);
      if (toolMsgs.length === 0) {
        await sseToolCalls(
          res,
          [
            {
              name: "run_project_script",
              arguments: {
                command: "node",
                args: ["subcheck.mjs"],
                cwd: "packages/app",
              },
            },
          ],
          { model },
        );
        return;
      }
      if (toolMsgs.length === 1) {
        assert(toolMsgs[0].includes("SUB_CWD="), `expected SUB_CWD output, got ${toolMsgs[0]}`);
        assert(toolMsgs[0].includes("packages") && toolMsgs[0].includes("app"));
        await sseToolCalls(
          res,
          [
            {
              name: "run_project_script",
              arguments: {
                command: "node",
                args: ["subcheck.mjs"],
                cwd: "../outside",
              },
            },
          ],
          { model },
        );
        return;
      }
      if (toolMsgs.length === 2) {
        const resOutside = JSON.parse(toolMsgs[1]);
        assert.equal(resOutside.ok, false);
        assert.equal(resOutside.code, "invalid_path");
        state.winCwdRejectedInvalidPath = true;
        await sseToolCalls(
          res,
          [
            {
              name: "run_project_script",
              arguments: { command: "node", args: ["pipe-leak.mjs"] },
            },
          ],
          { model },
        );
        return;
      }
      if (toolMsgs.length === 3) {
        const drainRes = JSON.parse(toolMsgs[2]);
        state.winPipeDrainDurationMs = drainRes.durationMs;
        assert.equal(drainRes.ok, true);
        assert(drainRes.stdout.includes("PARENT_EXITED"));
        await sseToolCalls(
          res,
          [
            {
              name: "run_project_script",
              arguments: {
                command: "node",
                args: ["hang.mjs"],
                timeoutMs: 1_000,
              },
            },
          ],
          { model },
        );
        return;
      }
      const hangRes = JSON.parse(toolMsgs[3]);
      state.winHangTimedOut = hangRes.timedOut === true && hangRes.ok === false;
      await sseText(res, "Windows 执行与管道回收验证完毕。", { model });
      return;
    }

    // 3. Parallel error coalescing (2 errors in Turn 1 = streak 1) -> Steer on 3 -> Abort on 4
    if (fullMsgsText.includes("LOOP_GUARD_TEST")) {
      state.loopLlmTurns += 1;
      if (state.loopLlmTurns === 1) {
        await sseToolCalls(
          res,
          [
            { name: "read_project_file", arguments: { path: "missing-a.txt" } },
            { name: "read_project_file", arguments: { path: "missing-b.txt" } },
          ],
          { model },
        );
        return;
      }
      if (state.loopLlmTurns === 2) {
        await sseToolCalls(
          res,
          [{ name: "read_project_file", arguments: { path: "missing-c.txt" } }],
          { model },
        );
        return;
      }
      if (state.loopLlmTurns === 3) {
        await sseToolCalls(
          res,
          [{ name: "read_project_file", arguments: { path: "missing-d.txt" } }],
          { model },
        );
        return;
      }
      if (fullMsgsText.includes("系统防空转纠偏")) {
        state.loopSteerObservedBeforeTurn4 = true;
      }
      await sseToolCalls(
        res,
        [{ name: "read_project_file", arguments: { path: "missing-e.txt" } }],
        { model },
      );
      return;
    }

    // 4. Verification failed -> never washed clean, callback k=2
    if (fullMsgsText.includes("VERIF_K2_TASK")) {
      if (lastMsg?.role === "tool") {
        await sseText(res, "已修改并运行测试脚本，当前输出供审阅。", { model });
        return;
      }
      await sseToolCalls(
        res,
        [
          {
            name: "write_project_file",
            arguments: {
              path: "verif-target.mjs",
              content: `export const run = ${state.verifDispatches};\n`,
            },
          },
          {
            name: "run_project_script",
            arguments: { command: "node", args: ["check-fail.mjs"] },
          },
        ],
        { model },
      );
      return;
    }

    // 5. files_only ABA guard
    if (lastUserText.includes("ABA_STEP_1")) {
      if (lastMsg?.role === "tool") {
        await sseText(res, "ABA Step 1 V1 saved.", { model });
        return;
      }
      await sseToolCalls(
        res,
        [
          {
            name: "write_project_file",
            arguments: { path: "aba.txt", content: "version=1\n" },
          },
          {
            name: "run_project_script",
            arguments: { command: "node", args: ["check-ok.mjs"] },
          },
        ],
        { model },
      );
      return;
    }
    if (lastUserText.includes("ABA_STEP_2")) {
      if (lastMsg?.role === "tool") {
        await sseText(res, "ABA Step 2 V2 saved.", { model });
        return;
      }
      await sseToolCalls(
        res,
        [
          {
            name: "write_project_file",
            arguments: { path: "aba.txt", content: "version=2\n" },
          },
          {
            name: "run_project_script",
            arguments: { command: "node", args: ["check-ok.mjs"] },
          },
        ],
        { model },
      );
      return;
    }
    if (lastUserText.includes("ABA_STEP_3")) {
      if (fullMsgsText.includes("<stale-reads>") && fullMsgsText.includes("aba.txt")) {
        state.abaStaleInjected = true;
      }
      const toolMsgs = messages.filter((m) => m.role === "tool").map(readMsgText);
      const stepTools = toolMsgs.slice(4); // After Step 1 (2 tools) & Step 2 (2 tools) in untouched history!
      if (stepTools.length === 0) {
        await sseToolCalls(
          res,
          [
            {
              name: "edit_project_file",
              arguments: {
                path: "aba.txt",
                oldText: "version=1",
                newText: "version=3",
              },
            },
          ],
          { model },
        );
        return;
      }
      if (stepTools.length === 1) {
        const blk = JSON.parse(stepTools[0]);
        assert.equal(blk.ok, false);
        assert.equal(blk.code, "stale_file_write_blocked");
        state.abaStaleWriteBlocked = true;
        await sseToolCalls(res, [{ name: "read_project_file", arguments: { path: "aba.txt" } }], {
          model,
        });
        return;
      }
      if (stepTools.length === 2) {
        await sseToolCalls(
          res,
          [
            {
              name: "edit_project_file",
              arguments: {
                path: "aba.txt",
                oldText: "version=1",
                newText: "version=3",
              },
            },
            {
              name: "run_project_script",
              arguments: { command: "node", args: ["check-ok.mjs"] },
            },
          ],
          { model },
        );
        return;
      }
      await sseText(res, "重读后已安全更新至 version=3。", { model });
      return;
    }
    if (lastUserText.includes("WATCHDOG_SSE_KEEPALIVE_SURVIVES")) {
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      res.flushHeaders();
      await new Promise((r) => setTimeout(r, 140).unref());
      if (res.writableEnded || res.destroyed) return;
      res.write(": keepalive\n\n");
      await new Promise((r) => setTimeout(r, 140).unref());
      if (res.writableEnded || res.destroyed) return;
      const chunk = (delta, finishReason = null) =>
        `data: ${JSON.stringify({
          id: "chatcmpl-ka",
          object: "chat.completion.chunk",
          created: 1,
          model,
          choices: [{ index: 0, delta, finish_reason: finishReason }],
        })}\n\n`;
      res.write(chunk({ role: "assistant" }));
      res.write(chunk({ content: "KEEPALIVE_STREAM_SURVIVED_OK" }));
      res.write(chunk({}, "stop"));
      res.write("data: [DONE]\n\n");
      res.end();
      return;
    }
    if (lastUserText.includes("WATCHDOG_LONG_EXEC_SILENCE")) {
      const toolMsgs = messages.filter((m) => m.role === "tool").map(readMsgText);
      if (toolMsgs.length === 0) {
        await sseToolCalls(
          res,
          [
            {
              name: "run_project_script",
              arguments: { command: "node", args: ["sleep-320.mjs"] },
            },
          ],
          { model },
        );
        return;
      }
      const parsed = JSON.parse(toolMsgs[0]);
      assert.equal(parsed.ok, true);
      assert(parsed.stdout.includes("LONG_SCRIPT_OK"));
      state.watchdogLongScriptReturned = true;
      await new Promise((resolve) => {
        req.once("close", resolve);
        res.once("close", resolve);
        setTimeout(resolve, 4_000).unref();
      });
      return;
    }

    if (lastUserText.includes("ABA_STEP_4_CTX")) {
      const staleInCurrent = lastUserText.includes("<stale-reads>");
      state.abaCtxRewindClearedStale = !staleInCurrent;
      await sseText(res, "files_and_context 回滚后基线已清空。", { model });
      return;
    }

    await sseText(res, "已完成记录，无额外工具。", { model });
  });

  const cleanEnv = { ...process.env };
  delete cleanEnv.OPENAI_MODEL;
  delete cleanEnv.OPENAI_BACKGROUND_MODEL;
  delete cleanEnv.OPENAI_SUPPORTS_VISION;

  const baseEnv = {
    ...cleanEnv,
    AI_MODE: "live",
    OPENAI_BASE_URL: fixture.baseUrl,
    OPENAI_API_KEY: fixture.apiKey,
    DESK_ENV_FILE: envFilePath,
    DESK_SANDBOX_ROOT: join(root, "sandboxes"),
    DESK_GLOBAL_MEMORY_DIR: join(root, "global-mem"),
    DESK_DISABLE_SCHEDULE_RUNNER: "1",
    DESK_DISABLE_WATCHDOG: "1",
    DESK_OPEN_DRY_RUN: "1",
    DESK_MEMORY_COMPACTION_TURNS: "2",
    DESK_MEMORY_COMPACTION_IDLE_MS: "60000",
    DESK_MEMORY_COMPACTION_POLL_MS: "60000",
    DESK_COMPACTION_TRANSIENT_BACKOFF_MS: "20",
    DESK_VERIFICATION_RETRY_BUDGET: "2",
  };

  let service = null;
  let ovService = null;
  let wdService = null;
  try {
    service = createService({ dbPath, accessToken: token, env: baseEnv });
    const authed = async (path, init = {}) => {
      const res = await service.app.request(`http://desk.local${path}`, {
        ...init,
        headers: {
          authorization: `Bearer ${token}`,
          "content-type": "application/json",
          ...(init.headers ?? {}),
        },
      });
      return { status: res.status, json: await res.json() };
    };

    const topicRes = await authed("/api/v1/desk/topics", {
      method: "POST",
      body: JSON.stringify({
        title: "Magpie Hardening Topic",
        workspacePath: wsDir,
        capabilityPackIds: [...CAPABILITY_PACK_IDS],
        autoDispatch: true,
      }),
    });
    assert.equal(topicRes.status, 201);
    winTopicId = topicRes.json.id;

    // 1. Secretary PING_HOT_1 -> usage persisted + CLI replay-trace inspect + .env mtime hot-reload
    await authed("/api/v1/desk/sessions/secretary/messages", {
      method: "POST",
      body: JSON.stringify({ submissionId: randomUUID(), text: "PING_HOT_1" }),
    });
    const secRun1 = await waitUntil(() => {
      const r = service.desk.store.getLatestRun("secretary");
      return r && r.status !== "running" ? r : null;
    });
    assert(secRun1?.usage, "runs table must store raw upstream usage");
    assert.deepEqual(secRun1.usage, {
      inputTokens: 1500,
      outputTokens: 120,
      cacheReadTokens: 1200,
      cacheWriteTokens: 45,
    });
    const inspectOut = execFileSync(
      process.execPath,
      ["scripts/replay-trace.mjs", "inspect", secRun1.id],
      { encoding: "utf8", env: { ...process.env, DESK_TRACE_DIR: traceDir } },
    );
    assert(
      inspectOut.includes("cacheRead=1200") && inspectOut.includes("hitRate=80.0%"),
      `replay-trace inspect must report upstream cacheRead & hitRate, got:\n${inspectOut}`,
    );

    await writeFile(
      envFilePath,
      [
        "OPENAI_MODEL=magpie-v2",
        "OPENAI_BACKGROUND_MODEL=magpie-bg-v1",
        "OPENAI_SUPPORTS_VISION=false",
      ].join("\n"),
      "utf8",
    );
    const future = new Date(Date.now() + 5_000);
    await utimes(envFilePath, future, future);
    await authed("/api/v1/desk/sessions/secretary/messages", {
      method: "POST",
      body: JSON.stringify({ submissionId: randomUUID(), text: "PING_HOT_2" }),
    });
    await waitUntil(() =>
      service.desk.store
        .listMessages("secretary")
        .some((m) => m.author === "assistant" && m.text.includes("PONG_HOT_2_magpie-v2")),
    );

    // Explicit env override takes precedence over .env file
    ovService = createService({
      dbPath: ":memory:",
      accessToken: "ov",
      env: { ...baseEnv, OPENAI_MODEL: "explicit-override-model" },
    });
    await ovService.app.request("http://desk.local/api/v1/desk/sessions/secretary/messages", {
      method: "POST",
      headers: {
        authorization: "Bearer ov",
        "content-type": "application/json",
      },
      body: JSON.stringify({
        submissionId: randomUUID(),
        text: "EXPLICIT_OVERRIDE_PING",
      }),
    });
    await waitUntil(() =>
      ovService.desk.store
        .listMessages("secretary")
        .some(
          (m) => m.author === "assistant" && m.text.includes("EXPLICIT_explicit-override-model"),
        ),
    );
    await ovService.close();
    ovService = null;

    // 2. Windows cwd + pipe leak drain + timeout
    const wWin = service.desk.store.createWorkerSession({
      topicId: winTopicId,
      name: "win-runner",
    });
    await authed(`/api/v1/desk/sessions/${wWin.id}/messages`, {
      method: "POST",
      body: JSON.stringify({
        submissionId: randomUUID(),
        text: "WIN_EXEC_TEST",
      }),
    });
    await waitUntil(() => {
      const w = service.desk.store.getWorkerSession(wWin.id);
      return w && w.workerState !== "running" && state.winHangTimedOut ? w : null;
    });
    assert.equal(state.winCwdRejectedInvalidPath, true);
    assert(
      state.winPipeDrainDurationMs !== null && state.winPipeDrainDurationMs < 4_000,
      `leaked stdio grandchild must settle via 250ms idle grace quickly (got ${state.winPipeDrainDurationMs}ms)`,
    );
    assert.equal(state.winHangTimedOut, true);

    // 3. Parallel errors coalesced -> steer at 3 -> abort at 4
    const wLoop = service.desk.store.createWorkerSession({
      topicId: winTopicId,
      name: "loop-guard",
    });
    await authed(`/api/v1/desk/sessions/${wLoop.id}/messages`, {
      method: "POST",
      body: JSON.stringify({
        submissionId: randomUUID(),
        text: "LOOP_GUARD_TEST",
      }),
    });
    const loopRun = await waitUntil(() => {
      const r = service.desk.store.getLatestRun(wLoop.id);
      return r && r.status !== "running" ? r : null;
    });
    assert.equal(
      state.loopLlmTurns,
      4,
      "2 parallel errors in Turn 1 must coalesce so abort triggers on Turn 4",
    );
    assert.equal(
      state.loopSteerObservedBeforeTurn4,
      true,
      "streak=3 must inject steer notice before Turn 4",
    );
    assert.equal(loopRun.status, "failed");

    // 4. Verification failed never washed clean -> k=2 Secretary callbacks then stopped in error
    await authed("/api/v1/desk/sessions/secretary/messages", {
      method: "POST",
      body: JSON.stringify({
        submissionId: randomUUID(),
        text: "DISPATCH_FAIL_VERIF",
      }),
    });
    const verifSettled = await waitUntil(() => {
      if (!state.verifWorkerId) return null;
      const w = service.desk.store.getWorkerSession(state.verifWorkerId);
      const sec = service.desk.store.getLatestRun("secretary");
      const doneTexts = service.desk.store
        .listMessages("secretary")
        .some((m) => m.author === "assistant" && m.text.includes("验证重派预算已耗尽"));
      return w && w.workerState !== "running" && sec?.status !== "running" && doneTexts ? w : null;
    }, 20_000);
    assert(verifSettled, "k=2 verification retry loop must terminate");
    assert.equal(
      verifSettled.workerState,
      "stalled",
      "exhausted failed verification must stay stalled/error (never done)",
    );
    assert.equal(verifSettled.lastReceipt?.status, "error");
    assert.equal(verifSettled.lastReceipt?.verificationStatus, "failed");
    assert.equal(verifSettled.lastReceipt?.blocker, "verification_failed");
    assert(Boolean(verifSettled.lastReceipt?.unverified));
    assert.equal(state.verifDispatches, 3, "initial dispatch + k=2 retries = 3 dispatches");

    // 5. files_only ABA guard + files_and_context rewind clears baseline
    const wAba = service.desk.store.createWorkerSession({
      topicId: winTopicId,
      name: "aba-worker",
    });
    const sendAbaWait = async (text) => {
      const prevRunId = service.desk.store.getLatestRun(wAba.id)?.id ?? null;
      await authed(`/api/v1/desk/sessions/${wAba.id}/messages`, {
        method: "POST",
        body: JSON.stringify({ submissionId: randomUUID(), text }),
      });
      return await waitUntil(() => {
        const w = service.desk.store.getWorkerSession(wAba.id);
        const r = service.desk.store.getLatestRun(wAba.id);
        return w && w.workerState !== "running" && r && r.id !== prevRunId && r.status !== "running"
          ? w
          : null;
      });
    };
    await sendAbaWait("ABA_STEP_1");
    const cpsRes = await authed(`/api/v1/desk/projects/${winTopicId}?view=checkpoints`);
    assert.equal(cpsRes.status, 200);
    const cpV1 = cpsRes.json.checkpoints.find((c) => c.taskId === wAba.id);
    assert(cpV1);
    await sendAbaWait("ABA_STEP_2");
    assert.equal(await readFile(join(wsDir, "aba.txt"), "utf8"), "version=2\n");
    const msgLenBeforeRewind = service.desk.store.listMessages(wAba.id).length;

    const rwFilesOnly = await authed("/api/v1/desk/actions", {
      method: "POST",
      body: JSON.stringify({
        action: "rewind_checkpoint",
        checkpointId: cpV1.id,
        mode: "files_only",
      }),
    });
    assert.equal(rwFilesOnly.status, 200);
    assert.equal(await readFile(join(wsDir, "aba.txt"), "utf8"), "version=1\n");
    assert.equal(
      service.desk.store.listMessages(wAba.id).length,
      msgLenBeforeRewind,
      "files_only rewind must not mutate persisted history messages",
    );

    await sendAbaWait("ABA_STEP_3");
    assert.equal(
      state.abaStaleInjected,
      true,
      "Position-3 must inject <stale-reads> after files_only rewind",
    );
    assert.equal(
      state.abaStaleWriteBlocked,
      true,
      "edit without re-read must hit stale_file_write_blocked",
    );
    assert.equal(await readFile(join(wsDir, "aba.txt"), "utf8"), "version=3\n");

    const rwCtx = await authed("/api/v1/desk/actions", {
      method: "POST",
      body: JSON.stringify({
        action: "rewind_checkpoint",
        checkpointId: cpV1.id,
        mode: "files_and_context",
      }),
    });
    assert.equal(rwCtx.status, 200);
    await sendAbaWait("ABA_STEP_4_CTX");
    assert.equal(
      state.abaCtxRewindClearedStale,
      true,
      "files_and_context rewind must reset file baselines",
    );

    // 6. Workflow Fail-Closed <verdict> on separate clean topic
    const wfWsDir = join(root, "ws-wf");
    await mkdir(wfWsDir, { recursive: true });
    await writeFile(join(wfWsDir, "check-ok.mjs"), 'console.log("WF_OK");\n', "utf8");
    const wfTopicRes = await authed("/api/v1/desk/topics", {
      method: "POST",
      body: JSON.stringify({
        title: "WF Verdict Topic",
        workspacePath: wfWsDir,
        capabilityPackIds: [...CAPABILITY_PACK_IDS],
        autoDispatch: true,
      }),
    });
    wfTopicId = wfTopicRes.json.id;
    await authed("/api/v1/desk/sessions/secretary/messages", {
      method: "POST",
      body: JSON.stringify({
        submissionId: randomUUID(),
        text: "WF_VERDICT_START",
      }),
    });
    const wfDone = await waitUntil(() => {
      const runs = service.desk.store.workflows.listSummariesByTopic(wfTopicId);
      const r = runs[0];
      return r && r.status === "waiting_human" ? r : null;
    }, 20_000);
    assert(
      wfDone,
      "workflow must reject missing <verdict>, bounce once, then pass with <verdict>PASS</verdict>",
    );
    assert.equal(state.wfCriticCallCount, 2);

    // 7. Memory Compaction: 429 backoff + background model + 2 parse retries -> atomic DLQ + watermark advance
    const memWsDir = join(root, "ws-mem");
    await mkdir(memWsDir, { recursive: true });
    const memTopicRes = await authed("/api/v1/desk/topics", {
      method: "POST",
      body: JSON.stringify({
        title: "Mem DLQ Topic",
        workspacePath: memWsDir,
        capabilityPackIds: [...CAPABILITY_PACK_IDS],
        autoDispatch: true,
      }),
    });
    const memTopicId = memTopicRes.json.id;
    const wMem = service.desk.store.createWorkerSession({
      topicId: memTopicId,
      name: "mem-worker",
    });
    for (const label of ["第一条真实工程约束总结", "第二条接口参数校验规律"]) {
      const prevId = service.desk.store.getLatestRun(wMem.id)?.id ?? null;
      await authed(`/api/v1/desk/sessions/${wMem.id}/messages`, {
        method: "POST",
        body: JSON.stringify({
          submissionId: randomUUID(),
          text: `请落定架构规范：${label}`,
        }),
      });
      await waitUntil(() => {
        const w = service.desk.store.getWorkerSession(wMem.id);
        const r = service.desk.store.getLatestRun(wMem.id);
        return w && w.workerState !== "running" && r && r.id !== prevId && r.status !== "running"
          ? w
          : null;
      });
    }
    const wmBefore = service.desk.store.memory.getWatermark(memTopicId);
    assert(wmBefore.unmergedTurns >= 2);
    const compactOut = await service.desk.compactTopicMemory(memTopicId, {
      force: true,
    });
    assert.equal(compactOut.executed, false);
    assert.equal(compactOut.reason, "poison_pill_dead_lettered");
    assert.equal(
      state.compactionCalls,
      4,
      "1 transient 429 + 1 initial parse failure + 2 retries = 4 calls",
    );
    assert.equal(state.compactionRetryFeedbacks, 2);
    assert(state.compactionModels.every((m) => m === "magpie-bg-v1"));
    assert.equal(state.compactionSubagentHeaders.length, 4);

    const dlqs = service.desk.store.memory.listCompactionDeadLetters(memTopicId);
    assert.equal(dlqs.length, 1);
    assert.equal(dlqs[0].attempts, 3);
    const wmAfter = service.desk.store.memory.getWatermark(memTopicId);
    assert(
      wmAfter.compactedMessageRowid > wmBefore.compactedMessageRowid,
      "watermark must advance past dead-lettered interval",
    );
    assert.equal(wmAfter.unmergedTurns, 0);

    // 8. A08-01: Long script exceeding idle_tool window extends watchdog instead of disposing it,
    //    so post-script model silence still triggers watchdog_idle_model.
    await writeFile(
      join(wsDir, "sleep-320.mjs"),
      'setTimeout(() => { console.log("LONG_SCRIPT_OK"); }, 320);\n',
      "utf8",
    );
    wdService = createService({
      dbPath: ":memory:",
      accessToken: "wd",
      env: {
        ...baseEnv,
        DESK_WORKER_IDLE_MS: "220",
        DESK_WORKER_HARD_TIMEOUT_MS: "5000",
      },
    });
    const wdTopicRes = await wdService.app.request("http://desk.local/api/v1/desk/topics", {
      method: "POST",
      headers: {
        authorization: "Bearer wd",
        "content-type": "application/json",
      },
      body: JSON.stringify({
        title: "Watchdog Deferral Topic",
        workspacePath: wsDir,
        capabilityPackIds: [...CAPABILITY_PACK_IDS],
      }),
    });
    assert.equal(wdTopicRes.status, 201);
    const wdTopic = await wdTopicRes.json();

    // 8a. SSE ": keepalive" frames refresh idle_model past 220ms window (~280ms total pre-token wait)
    const wKeepalive = wdService.desk.store.createWorkerSession({
      topicId: wdTopic.id,
      name: "wd-keepalive-worker",
    });
    await wdService.app.request(
      `http://desk.local/api/v1/desk/sessions/${wKeepalive.id}/messages`,
      {
        method: "POST",
        headers: {
          authorization: "Bearer wd",
          "content-type": "application/json",
        },
        body: JSON.stringify({
          submissionId: randomUUID(),
          text: "WATCHDOG_SSE_KEEPALIVE_SURVIVES",
        }),
      },
    );
    const kaRun = await waitUntil(() => {
      const r = wdService.desk.store.getLatestRun(wKeepalive.id);
      return r && r.status !== "running" ? r : null;
    }, 3_500);
    assert(kaRun, "SSE : keepalive turn must settle cleanly");
    assert.equal(kaRun.status, "completed");
    assert(
      wdService.desk.store
        .listMessages(wKeepalive.id)
        .some((m) => m.author === "assistant" && m.text.includes("KEEPALIVE_STREAM_SURVIVED_OK")),
      "assistant reply after SSE : keepalive heartbeat must be committed",
    );

    const wWatchdog = wdService.desk.store.createWorkerSession({
      topicId: wdTopic.id,
      name: "wd-worker",
    });
    await wdService.app.request(`http://desk.local/api/v1/desk/sessions/${wWatchdog.id}/messages`, {
      method: "POST",
      headers: {
        authorization: "Bearer wd",
        "content-type": "application/json",
      },
      body: JSON.stringify({
        submissionId: randomUUID(),
        text: "WATCHDOG_LONG_EXEC_SILENCE",
      }),
    });
    const wdRun = await waitUntil(() => {
      const r = wdService.desk.store.getLatestRun(wWatchdog.id);
      return r && r.status !== "running" ? r : null;
    }, 3_500);
    assert(wdRun, "post-script model silence must be aborted by watchdog_idle_model, not hang");
    assert.equal(state.watchdogLongScriptReturned, true);
    assert.equal(wdRun.status, "failed");
    assert.equal(wdRun.reason, "timeout");
    await waitUntil(
      () => wdService.desk.store.getWorkerSession(wWatchdog.id)?.workerState !== "running",
      1_000,
    );
    await new Promise((r) => setTimeout(r, 30));
  } finally {
    if (wdService) await wdService.close();
    if (ovService) await ovService.close();
    if (service) await service.close();
    await fixture.close();
    await rm(root, {
      recursive: true,
      force: true,
      maxRetries: 10,
      retryDelay: 100,
    });
  }
}
