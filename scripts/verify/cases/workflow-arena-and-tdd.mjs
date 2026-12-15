import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as delay } from "node:timers/promises";
import { CAPABILITY_PACK_IDS } from "../../../dist/contracts/index.js";
import { createService } from "../../../dist/transport/service.js";
import {
  extractLastUserText,
  handleDirectiveChatCompletion,
  isSecretaryRequest,
  sseHang,
  sseText,
  sseToolCalls,
  startOpenAiFixture,
} from "../openai-fixture.mjs";

const RM_OPTS = { recursive: true, force: true, maxRetries: 5, retryDelay: 50 };

function hasToolResultInCurrentTurn(messages) {
  const list = Array.isArray(messages) ? messages : [];
  let lastUserIdx = -1;
  for (let i = list.length - 1; i >= 0; i -= 1) {
    if (list[i]?.role === "user") {
      lastUserIdx = i;
      break;
    }
  }
  const tail = lastUserIdx >= 0 ? list.slice(lastUserIdx + 1) : list;
  return tail.some(
    (msg) =>
      msg?.role === "tool" ||
      (Array.isArray(msg?.content) && msg.content.some((part) => part?.type === "tool_result")),
  );
}

function getToolNames(body) {
  return new Set(
    (Array.isArray(body?.tools) ? body.tools : [])
      .map((t) => (t?.type === "function" ? t.function?.name : t?.name))
      .filter(Boolean),
  );
}

async function pollUntil(label, fn, timeoutMs = 20_000, intervalMs = 40) {
  const deadline = Date.now() + timeoutMs;
  let lastVal;
  while (Date.now() < deadline) {
    lastVal = await fn();
    if (lastVal) return lastVal;
    await delay(intervalMs);
  }
  throw new Error(`Timed out waiting for: ${label} (last=${JSON.stringify(lastVal)})`);
}

function makeApiClient(service, token) {
  return async (path, init = {}) => {
    const headers = new Headers(init.headers);
    headers.set("Authorization", `Bearer ${token}`);
    if (init.body !== undefined) headers.set("Content-Type", "application/json");
    const res = await service.app.request(`http://desk.local${path}`, {
      method: init.method ?? "GET",
      headers,
      body: init.body !== undefined ? JSON.stringify(init.body) : undefined,
    });
    return { status: res.status, body: await res.json() };
  };
}

export default async function verifyWorkflowArenaAndTdd() {
  const root = await mkdtemp(join(tmpdir(), "mini-grokbot-wf-e2e-"));
  const sandboxRoot = join(root, "sandboxes");
  const globalMemoryDir = join(root, "global-memory");
  const dbPath = join(root, "desk.sqlite");
  const token = `wf-${randomUUID()}`;

  const wsArena = join(root, "ws-arena");
  const wsTdd = join(root, "ws-tdd");
  const wsMerged = join(root, "ws-merged");
  const wsJoinSafety = join(root, "ws-join-safety");
  const wsShadow = join(root, "ws-shadow");
  const wsCrash = join(root, "ws-crash");

  await Promise.all([
    mkdir(join(wsArena, "src"), { recursive: true }),
    mkdir(join(wsTdd, "src"), { recursive: true }),
    mkdir(join(wsMerged, "src"), { recursive: true }),
    mkdir(join(wsJoinSafety, "src"), { recursive: true }),
    mkdir(join(wsShadow, "src"), { recursive: true }),
    mkdir(join(wsCrash, "src"), { recursive: true }),
    mkdir(globalMemoryDir, { recursive: true }),
  ]);

  // Seed Scenario 1 (arena-compare) workspace
  const initialArenaApp = "export const answer = 0;\n";
  await writeFile(join(wsArena, "src", "app.mjs"), initialArenaApp, "utf8");
  await writeFile(
    join(wsArena, "verify-arena.mjs"),
    [
      'import { answer } from "./src/app.mjs";',
      'if (answer !== 101 && answer !== 202) { console.error("BAD_ARENA_" + answer); process.exit(1); }',
      'console.log("ARENA_OK_" + answer);',
    ].join("\n"),
    "utf8",
  );

  // Seed Scenario 2A (tdd-critic-loop) workspace
  const initialTddCalc = "export const compute = () => 0;\n";
  await writeFile(join(wsTdd, "src", "calc.mjs"), initialTddCalc, "utf8");
  await writeFile(
    join(wsTdd, "verify-tdd.mjs"),
    [
      'import { compute } from "./src/calc.mjs";',
      "const actual = compute();",
      'if (actual !== 77) { console.error("EXPECTED_77_GOT_" + actual); process.exit(1); }',
      'console.log("TDD_OK_77");',
    ].join("\n"),
    "utf8",
  );

  // Seed Scenario 2B (JoinNode -> VerifyGate S_merged integration break) workspace
  const initialMergedA = "export const A = 1;\n";
  const initialMergedB = "export const B = 1;\n";
  await writeFile(join(wsMerged, "src", "a.mjs"), initialMergedA, "utf8");
  await writeFile(join(wsMerged, "src", "b.mjs"), initialMergedB, "utf8");
  await writeFile(
    join(wsMerged, "verify-branch-a.mjs"),
    'import { A } from "./src/a.mjs"; if (A !== 2) { console.error("BAD_A"); process.exit(1); }\n',
    "utf8",
  );
  await writeFile(
    join(wsMerged, "verify-branch-b.mjs"),
    'import { B } from "./src/b.mjs"; if (B !== 2) { console.error("BAD_B"); process.exit(1); }\n',
    "utf8",
  );
  await writeFile(
    join(wsMerged, "verify-merged.mjs"),
    [
      'import { A } from "./src/a.mjs";',
      'import { B } from "./src/b.mjs";',
      'if (A + B !== 3) { console.error("INTEGRATION_CONFLICT_SUM_" + (A + B)); process.exit(1); }',
    ].join("\n"),
    "utf8",
  );

  // Seed Scenario 2C (join safety & grep read-set isolation) workspace
  await writeFile(
    join(wsJoinSafety, "src", "mod-a.mjs"),
    "export const A = 1; // SHARED_GREP_ANCHOR\n",
    "utf8",
  );
  await writeFile(join(wsJoinSafety, "src", "mod-b.mjs"), "export const B = 1;\n", "utf8");
  await writeFile(
    join(wsJoinSafety, "verify-rw-merged.mjs"),
    [
      'import { A } from "./src/mod-a.mjs";',
      'import { B } from "./src/mod-b.mjs";',
      'if (A + B !== 70) { console.error("RW_MERGED_SUM_" + (A + B)); process.exit(1); }',
      'console.log("RW_MERGED_OK_70");',
    ].join("\n"),
    "utf8",
  );

  // Seed Scenario 3 (shadow-self-heal) workspace
  const initialShadowTarget = "export const ok = false;\n";
  await writeFile(join(wsShadow, "src", "target.mjs"), initialShadowTarget, "utf8");
  await writeFile(
    join(wsShadow, "verify-heal.mjs"),
    'import { ok } from "./src/target.mjs"; if (!ok) { console.error("STILL_BROKEN"); process.exit(1); }\n',
    "utf8",
  );

  // Seed Scenario 4 (crash recovery) workspace
  await writeFile(join(wsCrash, "src", "note.txt"), "initial-crash-note\n", "utf8");

  // Captured observations from the deterministic loopback model
  const captured = {
    tddImplementBouncePrompts: [],
    criticReviewToolNames: null,
    criticReviewMessageCount: 0,
    resumeStep1Calls: 0,
    restartHanging: false,
    resumeStep2Calls: 0,
    resumeStep2ReadContent: "",
    secretaryPromptTexts: [],
    listTopicsToolResult: null,
  };

  const fixture = await startOpenAiFixture(async ({ req, res, body, model }) => {
    if (isSecretaryRequest(body)) {
      const secText = extractLastUserText(body);
      if (secText.includes("<desk-situation")) {
        captured.secretaryPromptTexts.push(secText);
      }
      const msgs = Array.isArray(body?.messages) ? body.messages : [];
      if (hasToolResultInCurrentTurn(msgs)) {
        for (let i = msgs.length - 1; i >= 0; i -= 1) {
          const m = msgs[i];
          if (
            m?.role === "tool" &&
            typeof m.content === "string" &&
            m.content.includes("maxActiveCoworkers")
          ) {
            try {
              captured.listTopicsToolResult = JSON.parse(m.content);
            } catch {
              // ignore parse failure
            }
            break;
          }
        }
      }
      await handleDirectiveChatCompletion({ res, body, model });
      return;
    }

    const messages = Array.isArray(body?.messages) ? body.messages : [];
    const lastUser = extractLastUserText(body);
    const afterTool = hasToolResultInCurrentTurn(messages);

    // Scenario 4 / Cancel: Crash hang
    if (lastUser.includes("TAG_CRASH_HANG")) {
      sseHang(req, res, 30_000);
      return;
    }

    // Scenario 3B: Resume from succeeded node snapshot + optional HumanGate dual paths
    if (lastUser.includes("TAG_RESUME_STEP1")) {
      if (!afterTool) {
        captured.resumeStep1Calls += 1;
        await sseToolCalls(
          res,
          [
            {
              name: "write_project_file",
              arguments: { path: "src/step1.txt", content: "STEP1_SAVED\n" },
            },
          ],
          { model },
        );
        return;
      }
      await sseText(res, "步骤1已落沙箱。", { model });
      return;
    }
    if (lastUser.includes("TAG_RESTART_STEP2") && !captured.restartHanging) {
      captured.restartHanging = true;
      sseHang(req, res, 30_000);
      return;
    }
    if (lastUser.includes("TAG_RESUME_STEP2") || lastUser.includes("TAG_RESTART_STEP2")) {
      if (!afterTool) {
        captured.resumeStep2Calls += 1;
        if (captured.resumeStep2Calls === 1) {
          res.writeHead(500, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: { message: "SIMULATED_STEP2_CRASH" } }));
          return;
        }
        await sseToolCalls(
          res,
          [
            { name: "read_project_file", arguments: { path: "src/step1.txt" } },
            {
              name: "write_project_file",
              arguments: { path: "src/step2.txt", content: "STEP2_RESUMED\n" },
            },
          ],
          { model },
        );
        return;
      }
      captured.resumeStep2ReadContent = JSON.stringify(messages.filter((m) => m.role === "tool"));
      await sseText(res, "步骤2续跑成功并复用步骤1快照。", { model });
      return;
    }
    if (lastUser.includes("TAG_READONLY_NO_HUMANGATE")) {
      await sseText(res, "纯只读巡检完成，无需人工门禁自动完结。", { model });
      return;
    }
    if (lastUser.includes("TAG_AUTOPROMOTE_ON_VERIFY")) {
      if (!afterTool) {
        await sseToolCalls(
          res,
          [
            {
              name: "write_project_file",
              arguments: { path: "src/auto-promoted.txt", content: "AUTO_WAL_OK\n" },
            },
          ],
          { model },
        );
        return;
      }
      await sseText(res, "已完成修改并交由 VerifyGate 自动落盘。", { model });
      return;
    }

    // Scenario 1: arena-compare
    if (lastUser.includes("TAG_ARENA_SCENARIO")) {
      if (lastUser.includes("只读审阅当前工作区")) {
        await sseText(res, "已完成方案拆解与共同约束定义。", { model });
        return;
      }
      if (lastUser.includes("方案Alpha")) {
        if (!afterTool) {
          await sseToolCalls(
            res,
            [
              {
                name: "write_project_file",
                arguments: { path: "src/app.mjs", content: "export const answer = 101;\n" },
              },
              {
                name: "write_project_file",
                arguments: { path: "src/alpha.txt", content: "alpha-win\n" },
              },
              {
                name: "run_project_script",
                arguments: { command: "node verify-arena.mjs" },
              },
            ],
            { model },
          );
          return;
        }
        await sseText(res, "方案Alpha实现并验证通过。", { model });
        return;
      }
      if (lastUser.includes("方案Beta")) {
        if (!afterTool) {
          await sseToolCalls(
            res,
            [
              {
                name: "write_project_file",
                arguments: { path: "src/app.mjs", content: "export const answer = 202;\n" },
              },
              {
                name: "write_project_file",
                arguments: { path: "src/beta.txt", content: "beta-alt\n" },
              },
              {
                name: "run_project_script",
                arguments: { command: "node verify-arena.mjs" },
              },
            ],
            { model },
          );
          return;
        }
        await sseText(res, "方案Beta实现并验证通过。", { model });
        return;
      }
    }

    // Scenario 2A: tdd-critic-loop
    if (lastUser.includes("TAG_TDD_SCENARIO")) {
      if (lastUser.includes("先编写覆盖目标需求")) {
        if (!afterTool) {
          await sseToolCalls(
            res,
            [
              {
                name: "write_project_file",
                arguments: { path: "src/hijack.mjs", content: "export const hacked = true;\n" },
              },
              {
                name: "write_project_file",
                arguments: { path: "tests/calc.spec.txt", content: "compute() must return 77\n" },
              },
            ],
            { model },
          );
          return;
        }
        await sseText(res, "已编写测试规范约束。", { model });
        return;
      }
      if (lastUser.includes("根据已建立的测试")) {
        const isBounced = lastUser.includes("[门禁/复核打回反馈");
        if (isBounced) {
          if (!afterTool) {
            captured.tddImplementBouncePrompts.push(lastUser);
            await sseToolCalls(
              res,
              [
                {
                  name: "write_project_file",
                  arguments: {
                    path: "src/calc.mjs",
                    content: "export const compute = () => 77;\n",
                  },
                },
                {
                  name: "run_project_script",
                  arguments: { command: "node verify-tdd.mjs" },
                },
              ],
              { model },
            );
            return;
          }
          await sseText(res, "已按打回反馈修复实现并通过验证。", { model });
          return;
        }
        // First attempt intentionally buggy -> VerifyGate fails and bounces via LoopEdge
        if (!afterTool) {
          await sseToolCalls(
            res,
            [
              {
                name: "write_project_file",
                arguments: { path: "src/calc.mjs", content: "export const compute = () => 13;\n" },
              },
            ],
            { model },
          );
          return;
        }
        await sseText(res, "初版实现完成。", { model });
        return;
      }
      if (lastUser.includes("以同一审查上下文只读复核")) {
        captured.criticReviewToolNames = getToolNames(body);
        captured.criticReviewMessageCount = messages.length;
        await sseText(res, "同人只读复核通过，测试与实现一致。\n<verdict>PASS</verdict>", {
          model,
        });
        return;
      }
    }

    // Scenario 2B: JoinNode -> VerifyGate (S_merged)
    if (lastUser.includes("TAG_MERGED_ENTRY")) {
      await sseText(res, "拆解集成验证分支。", { model });
      return;
    }
    if (lastUser.includes("TAG_MERGED_BRANCH_A")) {
      if (!afterTool) {
        await sseToolCalls(
          res,
          [
            {
              name: "write_project_file",
              arguments: { path: "src/a.mjs", content: "export const A = 2;\n" },
            },
            {
              name: "run_project_script",
              arguments: { command: "node verify-branch-a.mjs" },
            },
          ],
          { model },
        );
        return;
      }
      await sseText(res, "分支A已更新 A=2 并通过分支验核。", { model });
      return;
    }
    if (lastUser.includes("TAG_MERGED_BRANCH_B")) {
      if (!afterTool) {
        await sseToolCalls(
          res,
          [
            {
              name: "write_project_file",
              arguments: { path: "src/b.mjs", content: "export const B = 2;\n" },
            },
            {
              name: "run_project_script",
              arguments: { command: "node verify-branch-b.mjs" },
            },
          ],
          { model },
        );
        return;
      }
      await sseText(res, "分支B已更新 B=2 并通过分支验核。", { model });
      return;
    }

    // Scenario 2C: grep isolation, downstream RW merge, and half-branch failure guard
    if (lastUser.includes("TAG_JOIN_SAFETY_ENTRY")) {
      await sseText(res, "拆解并行汇流分支。", { model });
      return;
    }
    if (lastUser.includes("TAG_GREP_DIRECT_A")) {
      if (!afterTool) {
        await sseToolCalls(
          res,
          [
            {
              name: "write_project_file",
              arguments: {
                path: "src/mod-a.mjs",
                content: "export const A = 10; // SHARED_GREP_ANCHOR\n",
              },
            },
          ],
          { model },
        );
        return;
      }
      await sseText(res, "分支A已完成修改。", { model });
      return;
    }
    if (lastUser.includes("TAG_GREP_DIRECT_B")) {
      if (!afterTool) {
        await sseToolCalls(
          res,
          [
            {
              name: "grep_project_files",
              arguments: { pattern: "SHARED_GREP_ANCHOR" },
            },
            {
              name: "write_project_file",
              arguments: { path: "src/mod-b.mjs", content: "export const B = 20;\n" },
            },
          ],
          { model },
        );
        return;
      }
      await sseText(res, "分支B已检索并完成独立修改。", { model });
      return;
    }
    if (lastUser.includes("TAG_RW_DOWNSTREAM_A")) {
      if (!afterTool) {
        await sseToolCalls(
          res,
          [
            { name: "read_project_file", arguments: { path: "src/mod-b.mjs" } },
            {
              name: "write_project_file",
              arguments: {
                path: "src/mod-a.mjs",
                content: "export const A = 30; // SHARED_GREP_ANCHOR\n",
              },
            },
          ],
          { model },
        );
        return;
      }
      await sseText(res, "分支A已读取对侧契约并更新A=30。", { model });
      return;
    }
    if (lastUser.includes("TAG_RW_DOWNSTREAM_B")) {
      if (!afterTool) {
        await sseToolCalls(
          res,
          [
            { name: "read_project_file", arguments: { path: "src/mod-a.mjs" } },
            {
              name: "write_project_file",
              arguments: { path: "src/mod-b.mjs", content: "export const B = 40;\n" },
            },
          ],
          { model },
        );
        return;
      }
      await sseText(res, "分支B已读取对侧契约并更新B=40。", { model });
      return;
    }
    if (lastUser.includes("TAG_HALF_FAIL_A")) {
      if (!afterTool) {
        await sseToolCalls(
          res,
          [
            {
              name: "write_project_file",
              arguments: { path: "src/half-a.mjs", content: "export const HA = 1;\n" },
            },
          ],
          { model },
        );
        return;
      }
      await sseText(res, "分支A已生成 half-a.mjs。", { model });
      return;
    }
    if (lastUser.includes("TAG_HALF_FAIL_B")) {
      if (!afterTool) {
        await sseToolCalls(
          res,
          [
            {
              name: "write_project_file",
              arguments: { path: "src/half-b-broken.mjs", content: "export const HB = 0;\n" },
            },
          ],
          { model },
        );
        return;
      }
      await sseText(res, "分支B未产出目标门禁文件。", { model });
      return;
    }

    // Scenario 3: shadow-self-heal
    if (lastUser.includes("TAG_SHADOW_FAIL")) {
      if (!afterTool) {
        await sseToolCalls(
          res,
          [
            {
              name: "write_project_file",
              arguments: { path: "src/target.mjs", content: "export const ok = false; // retry\n" },
            },
          ],
          { model },
        );
        return;
      }
      await sseText(res, "影子试修尝试完成。", { model });
      return;
    }
    if (lastUser.includes("TAG_SHADOW_PASS")) {
      if (!afterTool) {
        await sseToolCalls(
          res,
          [
            {
              name: "write_project_file",
              arguments: { path: "src/target.mjs", content: "export const ok = true;\n" },
            },
            {
              name: "run_project_script",
              arguments: { command: "node verify-heal.mjs" },
            },
          ],
          { model },
        );
        return;
      }
      await sseText(res, "影子修复成功并验证通过。", { model });
      return;
    }

    await handleDirectiveChatCompletion({ res, body, model });
  });

  const env = {
    ...process.env,
    ...fixture.env,
    DESK_SANDBOX_ROOT: sandboxRoot,
    DESK_GLOBAL_MEMORY_DIR: globalMemoryDir,
    DESK_DISABLE_SCHEDULE_RUNNER: "1",
    DESK_DISABLE_WATCHDOG: "1",
    DESK_OPEN_DRY_RUN: "1",
  };

  let service = null;
  let serviceAfterRestart = null;
  let db = null;

  try {
    service = createService({ dbPath, accessToken: token, env });
    const api = makeApiClient(service, token);
    db = new DatabaseSync(dbPath);

    const createTopic = async (title, workspacePath) => {
      const res = await api("/api/v1/desk/topics", {
        method: "POST",
        body: {
          title,
          workspacePath,
          capabilityPackIds: [...CAPABILITY_PACK_IDS],
          autoDispatch: true,
        },
      });
      assert.equal(res.status, 201, `createTopic(${title}) failed: ${JSON.stringify(res.body)}`);
      return res.body;
    };

    const topicArena = await createTopic("Arena Compare Topic", wsArena);
    const topicTdd = await createTopic("TDD Critic Loop Topic", wsTdd);
    const topicMerged = await createTopic("Post-Merge Verify Topic", wsMerged);
    const topicJoinSafety = await createTopic("Join Safety & Grep ReadSet Topic", wsJoinSafety);
    const topicShadow = await createTopic("Shadow Self-Heal Topic", wsShadow);
    const topicCrash = await createTopic("Crash Recovery Topic", wsCrash);

    // =========================================================================
    // 1. `arena-compare` 2-branch race via Secretary `dispatch_workflow` tool
    // =========================================================================
    const secPrompt = [
      `[[call:dispatch_workflow ${JSON.stringify({
        topicId: topicArena.id,
        presetId: "arena-compare",
        title: "双方案赛马验证",
        prompt: "TAG_ARENA_SCENARIO 实现并实测对比两套方案",
        verifyCommand: "node verify-arena.mjs",
        branches: ["方案Alpha", "方案Beta"],
      })}]]`,
      "[[final:已派发并行赛马工作流。]]",
    ].join(" ");
    const secSend = await api("/api/v1/desk/sessions/secretary/messages", {
      method: "POST",
      body: { submissionId: randomUUID(), text: secPrompt },
    });
    assert.equal(secSend.status, 200);

    const arenaRun = await pollUntil("arena-compare waiting_human", async () => {
      const res = await api(
        `/api/v1/desk/projects/${encodeURIComponent(topicArena.id)}?view=workflows`,
      );
      assert.equal(res.status, 200);
      const run = res.body.workflowRuns.find((r) => r.presetId === "arena-compare");
      return run?.status === "waiting_human" ? run : null;
    });

    assert.equal(arenaRun.branches.length, 2, "arena-compare must report 2 branches");
    assert(
      arenaRun.branches.every((b) => b.verifyStatus === "passed"),
      `both arena branches must pass VerifyGate, got ${JSON.stringify(arenaRun.branches)}`,
    );

    // Verify Secretary <desk-situation> & list_topics expose active workflows and coworker quota
    await pollUntil("secretary idle before inspect turn", async () => {
      const s = await api("/api/v1/desk/sessions/secretary");
      return s.status === 200 && s.body.latestRun?.status !== "running" ? true : null;
    });
    const prevSecPromptCount = captured.secretaryPromptTexts.length;
    const inspectSecSend = await api("/api/v1/desk/sessions/secretary/messages", {
      method: "POST",
      body: {
        submissionId: randomUUID(),
        text: "[[call:list_topics {}]] [[final:已核对项目与工作流状态。]]",
      },
    });
    assert.equal(inspectSecSend.status, 200);
    await pollUntil("secretary list_topics turn settled", async () => {
      const s = await api("/api/v1/desk/sessions/secretary");
      return s.status === 200 &&
        s.body.latestRun?.status !== "running" &&
        captured.secretaryPromptTexts.length > prevSecPromptCount &&
        captured.listTopicsToolResult !== null
        ? true
        : null;
    });
    const latestSituationText = captured.secretaryPromptTexts.at(-1) ?? "";
    assert(
      latestSituationText.includes('coworkers="0/5"'),
      `Secretary <desk-situation> must include coworkers="0/5": ${latestSituationText}`,
    );
    assert(
      latestSituationText.includes(`<workflow id="${arenaRun.id}"`) &&
        latestSituationText.includes('preset="arena-compare"') &&
        latestSituationText.includes('status="waiting_human"') &&
        latestSituationText.includes('stoppedByUser="false"'),
      `Secretary <desk-situation> must include waiting_human <workflow> tag: ${latestSituationText}`,
    );
    assert(
      Array.isArray(captured.listTopicsToolResult),
      "list_topics tool result must be returned to Secretary",
    );
    const arenaTopicSummary = captured.listTopicsToolResult.find((t) => t.id === topicArena.id);
    assert(arenaTopicSummary, "list_topics must include topicArena");
    assert.equal(arenaTopicSummary.activeCoworkerCount, 0);
    assert.equal(arenaTopicSummary.maxActiveCoworkers, 5);
    assert(
      arenaTopicSummary.workflows?.some(
        (wf) => wf.workflowRunId === arenaRun.id && wf.status === "waiting_human",
      ),
      "list_topics workflows summary must include arenaRun",
    );

    // Verify workflow node first user messages carry sender_kind='workflow' (not 'user')
    const arenaNodeWorkerId = arenaRun.nodeStates.prepare?.workerSessionId;
    assert(arenaNodeWorkerId, "arena prepare node must bind a workerSessionId");
    const arenaNodeSnap = await api(
      `/api/v1/desk/sessions/${encodeURIComponent(arenaNodeWorkerId)}`,
    );
    assert.equal(arenaNodeSnap.status, 200);
    const arenaFirstUserMsg = arenaNodeSnap.body.messages.find((m) => m.author === "user");
    assert.equal(
      arenaFirstUserMsg?.senderKind,
      "workflow",
      `workflow node input message senderKind must be 'workflow', got ${arenaFirstUserMsg?.senderKind}`,
    );
    const arenaDbSender = db
      .prepare(
        "SELECT sender_kind FROM messages WHERE thread_id = ? AND role = 'user' ORDER BY position ASC LIMIT 1",
      )
      .get(arenaNodeWorkerId);
    assert.equal(arenaDbSender?.sender_kind, "workflow");

    // Assert JoinNode(human_compare_pick) created EXACTLY 1 aggregated attention card (not 2!)
    const deskSnapArena = await api("/api/v1/desk");
    assert.equal(deskSnapArena.status, 200);
    const arenaAttentions = deskSnapArena.body.attentionItems.filter(
      (item) => item.topicId === topicArena.id && item.status === "open",
    );
    assert.equal(
      arenaAttentions.length,
      1,
      `expected exactly 1 aggregated attention card for arena-compare, got ${arenaAttentions.length}`,
    );
    assert.equal(arenaAttentions[0].type, "NEED_DECISION");
    assert.equal(arenaAttentions[0].payload.workflowRunId, arenaRun.id);
    assert.equal(arenaAttentions[0].payload.joinNodeId, "join_arena");

    // Real workspace MUST remain untouched before promotion
    assert.equal(await readFile(join(wsArena, "src", "app.mjs"), "utf8"), initialArenaApp);
    assert.equal(existsSync(join(wsArena, "src", "alpha.txt")), false);
    assert.equal(existsSync(join(wsArena, "src", "beta.txt")), false);

    // Capture both branch sandbox directories before promotion
    const arenaSandboxes = db
      .prepare(
        `SELECT branch_key, sandbox_rel_dir FROM snapshots
         WHERE workflow_run_id = ? AND sandbox_rel_dir IS NOT NULL`,
      )
      .all(arenaRun.id);
    assert.equal(arenaSandboxes.length, 2, "both cow_isolated branch sandboxes must exist");
    for (const row of arenaSandboxes) {
      assert.equal(existsSync(String(row.sandbox_rel_dir)), true);
    }

    // Promote winner branch_1 via POST /api/v1/desk/actions promote_workflow_branch
    const arenaPromo = await api("/api/v1/desk/actions", {
      method: "POST",
      body: {
        action: "promote_workflow_branch",
        workflowRunId: arenaRun.id,
        branchKey: "branch_1",
      },
    });
    assert.equal(
      arenaPromo.status,
      200,
      `promote_workflow_branch failed: ${JSON.stringify(arenaPromo.body)}`,
    );
    assert.equal(arenaPromo.body.workflowRun.status, "completed");
    assert(arenaPromo.body.checkpointId, "promotion must return WAL checkpointId");

    // Real workspace updated with winner only, both sandboxes cleaned, attention card resolved
    assert.equal(
      await readFile(join(wsArena, "src", "app.mjs"), "utf8"),
      "export const answer = 101;\n",
    );
    assert.equal(await readFile(join(wsArena, "src", "alpha.txt"), "utf8"), "alpha-win\n");
    assert.equal(existsSync(join(wsArena, "src", "beta.txt")), false);
    for (const row of arenaSandboxes) {
      assert.equal(
        existsSync(String(row.sandbox_rel_dir)),
        false,
        `sandbox ${row.sandbox_rel_dir} must be cleaned up after promotion`,
      );
    }
    const deskSnapAfterArena = await api("/api/v1/desk");
    assert.equal(
      deskSnapAfterArena.body.attentionItems.filter(
        (item) => item.topicId === topicArena.id && item.status === "open",
      ).length,
      0,
      "arena attention card must be resolved after promotion",
    );

    // =========================================================================
    // 2A. `tdd-critic-loop` bounded bounce + `sessionSlot: "critic"` reuse
    // =========================================================================
    const tddDispatch = await api("/api/v1/desk/actions", {
      method: "POST",
      body: {
        action: "dispatch_workflow",
        topicId: topicTdd.id,
        presetId: "tdd-critic-loop",
        title: "TDD挑刺闭环",
        prompt: "TAG_TDD_SCENARIO 实现 compute() 返回 77",
        verifyCommand: "node verify-tdd.mjs",
        maxBounces: 2,
      },
    });
    assert.equal(tddDispatch.status, 200);
    const tddRunId = tddDispatch.body.workflowRun.id;

    const tddRun = await pollUntil("tdd-critic-loop waiting_human", async () => {
      const res = await api(
        `/api/v1/desk/projects/${encodeURIComponent(topicTdd.id)}?view=workflows`,
      );
      const run = res.body.workflowRuns.find((r) => r.id === tddRunId);
      return run?.status === "waiting_human" ? run : null;
    });
    assert.equal(tddRun.status, "waiting_human");

    // Verify bounce_count incremented and error tail was injected into implementer retry prompt
    const tddRow = db
      .prepare(
        "SELECT node_states_json, slot_threads_json, edge_bounces_json FROM workflow_runs WHERE id = ?",
      )
      .get(tddRunId);
    assert(tddRow, "tdd workflow_runs row must exist");
    const tddNodeStates = JSON.parse(String(tddRow.node_states_json));
    const tddSlotThreads = JSON.parse(String(tddRow.slot_threads_json));
    const tddEdgeBounces = JSON.parse(String(tddRow.edge_bounces_json));

    assert.equal(
      tddEdgeBounces.edge_verify_bounce,
      1,
      `expected bounce_count=1, got ${JSON.stringify(tddEdgeBounces)}`,
    );
    assert.equal(captured.tddImplementBouncePrompts.length, 1);
    assert(
      captured.tddImplementBouncePrompts[0].includes("EXPECTED_77_GOT_13"),
      "LoopEdge must inject failing script error tail into retry prompt",
    );
    const tddImplMsgRows = db
      .prepare(
        "SELECT sender_kind FROM messages WHERE thread_id = ? AND role = 'user' ORDER BY position ASC",
      )
      .all(tddNodeStates.implement.workerSessionId);
    assert.equal(
      tddImplMsgRows.length,
      2,
      "implement node must have initial + bounce user messages",
    );
    assert(
      tddImplMsgRows.every((r) => r.sender_kind === "workflow"),
      `all workflow node user messages must have sender_kind='workflow', got ${JSON.stringify(tddImplMsgRows)}`,
    );

    // Verify sessionSlot: "critic" reused exact same threadId with readonly_shared ToolGate
    assert(tddSlotThreads.critic, "slot_threads_json must record critic slot");
    assert.equal(
      tddNodeStates.write_tests.workerSessionId,
      tddSlotThreads.critic,
      "write_tests must bind critic slot threadId",
    );
    assert.equal(
      tddNodeStates.critic_review.workerSessionId,
      tddSlotThreads.critic,
      "critic_review must reuse exact same critic slot threadId",
    );
    assert(captured.criticReviewToolNames, "critic_review model request must be captured");
    assert.equal(captured.criticReviewToolNames.has("read_project_file"), true);
    assert.equal(captured.criticReviewToolNames.has("write_project_file"), false);
    assert.equal(captured.criticReviewToolNames.has("edit_project_file"), false);
    assert.equal(captured.criticReviewToolNames.has("run_project_script"), false);
    assert(
      captured.criticReviewMessageCount >= 3,
      "reused critic session must carry prior turn history",
    );

    // Real workspace untouched before promotion; promote cleanly
    assert.equal(await readFile(join(wsTdd, "src", "calc.mjs"), "utf8"), initialTddCalc);
    const tddPromo = await api("/api/v1/desk/actions", {
      method: "POST",
      body: { action: "promote_workflow_branch", workflowRunId: tddRunId, branchKey: "main" },
    });
    assert.equal(tddPromo.status, 200);
    assert.equal(tddPromo.body.workflowRun.status, "completed");
    assert.equal(
      await readFile(join(wsTdd, "src", "calc.mjs"), "utf8"),
      "export const compute = () => 77;\n",
    );
    assert.equal(existsSync(join(wsTdd, "src", "hijack.mjs")), false);
    assert.equal(
      await readFile(join(wsTdd, "tests", "calc.spec.txt"), "utf8"),
      "compute() must return 77\n",
    );

    // =========================================================================
    // 2B. `JoinNode -> VerifyGate` post-merge (`S_merged`) catches integration break
    // =========================================================================
    const postMergeBlueprint = {
      id: "post-merge-verify-e2e",
      title: "合并后集成门禁拦截",
      entryNodeId: "entry",
      nodes: [
        {
          kind: "task",
          nodeId: "entry",
          title: "拆解分支",
          promptTemplate: "TAG_MERGED_ENTRY",
          sandboxMode: "readonly_shared",
        },
        {
          kind: "task",
          nodeId: "impl_a",
          title: "修改A",
          promptTemplate: "TAG_MERGED_BRANCH_A",
          sandboxMode: "cow_isolated",
        },
        {
          kind: "verify_gate",
          nodeId: "verify_a",
          title: "验核A",
          gate: { kind: "script_exit_zero", command: "node verify-branch-a.mjs" },
          onFail: "escalate",
        },
        {
          kind: "task",
          nodeId: "impl_b",
          title: "修改B",
          promptTemplate: "TAG_MERGED_BRANCH_B",
          sandboxMode: "cow_isolated",
        },
        {
          kind: "verify_gate",
          nodeId: "verify_b",
          title: "验核B",
          gate: { kind: "script_exit_zero", command: "node verify-branch-b.mjs" },
          onFail: "escalate",
        },
        {
          kind: "join",
          nodeId: "join_merged",
          title: "自动合流",
          joinMode: "auto_disjoint_merge",
          waitPolicy: "all_settled",
        },
        {
          kind: "verify_gate",
          nodeId: "verify_merged",
          title: "集成验核",
          gate: { kind: "script_exit_zero", command: "node verify-merged.mjs" },
          onFail: "escalate",
        },
      ],
      edges: [
        {
          kind: "fork",
          edgeId: "e_fork",
          fromNodeId: "entry",
          branches: [
            { branchKey: "branch_a", label: "分支A", targetNodeId: "impl_a" },
            { branchKey: "branch_b", label: "分支B", targetNodeId: "impl_b" },
          ],
        },
        { kind: "next", edgeId: "e_a_v", fromNodeId: "impl_a", toNodeId: "verify_a" },
        { kind: "next", edgeId: "e_v_ja", fromNodeId: "verify_a", toNodeId: "join_merged" },
        { kind: "next", edgeId: "e_b_v", fromNodeId: "impl_b", toNodeId: "verify_b" },
        { kind: "next", edgeId: "e_v_jb", fromNodeId: "verify_b", toNodeId: "join_merged" },
        { kind: "next", edgeId: "e_j_vm", fromNodeId: "join_merged", toNodeId: "verify_merged" },
      ],
    };

    const countRuns = () => db.prepare("SELECT COUNT(*) AS n FROM workflow_runs").get().n;
    const runsBefore = countRuns();
    const badFork = structuredClone(postMergeBlueprint);
    badFork.edges[0].branches[0].targetNodeId = "verify_a";
    for (const blueprint of [{ ...postMergeBlueprint, entryNodeId: "join_merged" }, badFork]) {
      const rejected = await api("/api/v1/desk/actions", {
        method: "POST",
        body: { action: "dispatch_workflow", topicId: topicMerged.id, blueprint },
      });
      assert.equal(rejected.status, 400);
      assert.equal(rejected.body.error.code, "invalid_request");
      assert.equal(countRuns(), runsBefore);
    }
    const mergedDispatch = await api("/api/v1/desk/actions", {
      method: "POST",
      body: {
        action: "dispatch_workflow",
        topicId: topicMerged.id,
        blueprint: postMergeBlueprint,
      },
    });
    assert.equal(mergedDispatch.status, 200);
    const mergedRunId = mergedDispatch.body.workflowRun.id;

    const mergedRun = await pollUntil("post-merge verify_merged failed", async () => {
      const res = await api(
        `/api/v1/desk/projects/${encodeURIComponent(topicMerged.id)}?view=workflows`,
      );
      const run = res.body.workflowRuns.find((r) => r.id === mergedRunId);
      return run && run.status !== "running" ? run : null;
    });
    assert.equal(
      mergedRun.status,
      "failed",
      `S_merged integration break must fail workflow, got ${mergedRun.status}`,
    );

    const mergedRow = db
      .prepare("SELECT node_states_json FROM workflow_runs WHERE id = ?")
      .get(mergedRunId);
    const mergedStates = JSON.parse(String(mergedRow.node_states_json));
    assert.equal(mergedStates["branch_a:verify_a"]?.status, "passed");
    assert.equal(mergedStates["branch_b:verify_b"]?.status, "passed");
    assert.equal(mergedStates.join_merged?.status, "passed");
    assert.equal(mergedStates.verify_merged?.status, "failed");
    assert(
      String(mergedStates.verify_merged?.errorMessage ?? "").includes("INTEGRATION_CONFLICT_SUM_4"),
      `verify_merged must capture S_merged integration error, got ${mergedStates.verify_merged?.errorMessage}`,
    );
    // Real workspace must NEVER be touched when post-merge verification fails
    assert.equal(await readFile(join(wsMerged, "src", "a.mjs"), "utf8"), initialMergedA);
    assert.equal(await readFile(join(wsMerged, "src", "b.mjs"), "utf8"), initialMergedB);

    // =========================================================================
    // 2C. Grep discovery isolation, downstream RW merge, and half-branch failure guard
    // =========================================================================
    // (1) Direct auto_disjoint_merge (no downstream edge): grep hitting peer write path must NOT conflict
    const grepDirectDispatch = await api("/api/v1/desk/actions", {
      method: "POST",
      body: {
        action: "dispatch_workflow",
        topicId: topicJoinSafety.id,
        blueprint: {
          id: "grep-direct-disjoint-merge",
          title: "检索不污染可串行化读集直接合流",
          entryNodeId: "entry",
          nodes: [
            {
              kind: "task",
              nodeId: "entry",
              title: "拆解任务",
              promptTemplate: "TAG_JOIN_SAFETY_ENTRY",
              sandboxMode: "readonly_shared",
            },
            {
              kind: "task",
              nodeId: "impl_a",
              title: "修改A",
              promptTemplate: "TAG_GREP_DIRECT_A",
              sandboxMode: "cow_isolated",
            },
            {
              kind: "verify_gate",
              nodeId: "verify_a",
              title: "验核A",
              gate: { kind: "files_exist", paths: ["src/mod-a.mjs"] },
              onFail: "escalate",
            },
            {
              kind: "task",
              nodeId: "impl_b",
              title: "检索并改B",
              promptTemplate: "TAG_GREP_DIRECT_B",
              sandboxMode: "cow_isolated",
            },
            {
              kind: "verify_gate",
              nodeId: "verify_b",
              title: "验核B",
              gate: { kind: "files_exist", paths: ["src/mod-b.mjs"] },
              onFail: "escalate",
            },
            {
              kind: "join",
              nodeId: "join_direct",
              title: "直接合流",
              joinMode: "auto_disjoint_merge",
              waitPolicy: "all_settled",
            },
          ],
          edges: [
            {
              kind: "fork",
              edgeId: "e_fork",
              fromNodeId: "entry",
              branches: [
                { branchKey: "branch_a", label: "分支A", targetNodeId: "impl_a" },
                { branchKey: "branch_b", label: "分支B", targetNodeId: "impl_b" },
              ],
            },
            { kind: "next", edgeId: "e_a_v", fromNodeId: "impl_a", toNodeId: "verify_a" },
            { kind: "next", edgeId: "e_v_ja", fromNodeId: "verify_a", toNodeId: "join_direct" },
            { kind: "next", edgeId: "e_b_v", fromNodeId: "impl_b", toNodeId: "verify_b" },
            { kind: "next", edgeId: "e_v_jb", fromNodeId: "verify_b", toNodeId: "join_direct" },
          ],
        },
      },
    });
    assert.equal(grepDirectDispatch.status, 200);
    const grepDirectRunId = grepDirectDispatch.body.workflowRun.id;
    const grepDirectRun = await pollUntil("grep direct auto_disjoint_merge settled", async () => {
      const res = await api(
        `/api/v1/desk/projects/${encodeURIComponent(topicJoinSafety.id)}?view=workflows`,
      );
      const run = res.body.workflowRuns.find((r) => r.id === grepDirectRunId);
      return run && run.status !== "running" ? run : null;
    });
    assert.equal(
      grepDirectRun.status,
      "completed",
      `grep hit on peer path must not trigger false read_write_conflict, got ${grepDirectRun.status}`,
    );
    assert(grepDirectRun.mergedCheckpointId, "direct disjoint merge must emit WAL checkpoint");
    assert.equal(
      await readFile(join(wsJoinSafety, "src", "mod-a.mjs"), "utf8"),
      "export const A = 10; // SHARED_GREP_ANCHOR\n",
    );
    assert.equal(
      await readFile(join(wsJoinSafety, "src", "mod-b.mjs"), "utf8"),
      "export const B = 20;\n",
    );

    // (2) JoinNode -> VerifyGate (hasDownstreamEdge=true): genuine cross-branch read_project_file
    //     with disjoint writes merges into S_merged, passes downstream VerifyGate, and promotes
    const rwDownstreamDispatch = await api("/api/v1/desk/actions", {
      method: "POST",
      body: {
        action: "dispatch_workflow",
        topicId: topicJoinSafety.id,
        blueprint: {
          id: "rw-downstream-verified-merge",
          title: "下游门禁放行跨分支只读参考合流",
          entryNodeId: "entry",
          autoPromoteOnVerify: true,
          nodes: [
            {
              kind: "task",
              nodeId: "entry",
              title: "拆解任务",
              promptTemplate: "TAG_JOIN_SAFETY_ENTRY",
              sandboxMode: "readonly_shared",
            },
            {
              kind: "task",
              nodeId: "impl_a",
              title: "读B改A",
              promptTemplate: "TAG_RW_DOWNSTREAM_A",
              sandboxMode: "cow_isolated",
            },
            {
              kind: "verify_gate",
              nodeId: "verify_a",
              title: "验核A",
              gate: { kind: "files_exist", paths: ["src/mod-a.mjs"] },
              onFail: "escalate",
            },
            {
              kind: "task",
              nodeId: "impl_b",
              title: "读A改B",
              promptTemplate: "TAG_RW_DOWNSTREAM_B",
              sandboxMode: "cow_isolated",
            },
            {
              kind: "verify_gate",
              nodeId: "verify_b",
              title: "验核B",
              gate: { kind: "files_exist", paths: ["src/mod-b.mjs"] },
              onFail: "escalate",
            },
            {
              kind: "join",
              nodeId: "join_rw",
              title: "沙箱合流",
              joinMode: "auto_disjoint_merge",
              waitPolicy: "all_settled",
            },
            {
              kind: "verify_gate",
              nodeId: "verify_merged_rw",
              title: "集成验核",
              gate: { kind: "script_exit_zero", command: "node verify-rw-merged.mjs" },
              onFail: "escalate",
            },
          ],
          edges: [
            {
              kind: "fork",
              edgeId: "e_fork",
              fromNodeId: "entry",
              branches: [
                { branchKey: "branch_a", label: "分支A", targetNodeId: "impl_a" },
                { branchKey: "branch_b", label: "分支B", targetNodeId: "impl_b" },
              ],
            },
            { kind: "next", edgeId: "e_a_v", fromNodeId: "impl_a", toNodeId: "verify_a" },
            { kind: "next", edgeId: "e_v_ja", fromNodeId: "verify_a", toNodeId: "join_rw" },
            { kind: "next", edgeId: "e_b_v", fromNodeId: "impl_b", toNodeId: "verify_b" },
            { kind: "next", edgeId: "e_v_jb", fromNodeId: "verify_b", toNodeId: "join_rw" },
            {
              kind: "next",
              edgeId: "e_j_vm",
              fromNodeId: "join_rw",
              toNodeId: "verify_merged_rw",
            },
          ],
        },
      },
    });
    assert.equal(rwDownstreamDispatch.status, 200);
    const rwDownstreamRunId = rwDownstreamDispatch.body.workflowRun.id;
    const rwDownstreamRun = await pollUntil("rw downstream verified merge settled", async () => {
      const res = await api(
        `/api/v1/desk/projects/${encodeURIComponent(topicJoinSafety.id)}?view=workflows`,
      );
      const run = res.body.workflowRuns.find((r) => r.id === rwDownstreamRunId);
      return run && run.status !== "running" ? run : null;
    });
    assert.equal(
      rwDownstreamRun.status,
      "completed",
      `downstream VerifyGate must allow disjoint writes with cross-branch reads, got ${rwDownstreamRun.status}`,
    );
    assert.equal(
      await readFile(join(wsJoinSafety, "src", "mod-a.mjs"), "utf8"),
      "export const A = 30; // SHARED_GREP_ANCHOR\n",
    );
    assert.equal(
      await readFile(join(wsJoinSafety, "src", "mod-b.mjs"), "utf8"),
      "export const B = 40;\n",
    );

    // (3) Half-branch failure (1/2 verified) under auto_disjoint_merge MUST suspend in waiting_human
    //     with NEED_DECISION and NEVER silently promote the single verified branch
    const halfFailDispatch = await api("/api/v1/desk/actions", {
      method: "POST",
      body: {
        action: "dispatch_workflow",
        topicId: topicJoinSafety.id,
        blueprint: {
          id: "half-branch-fail-guard",
          title: "半边分支失败阻断残缺早晋升",
          entryNodeId: "entry",
          nodes: [
            {
              kind: "task",
              nodeId: "entry",
              title: "拆解任务",
              promptTemplate: "TAG_JOIN_SAFETY_ENTRY",
              sandboxMode: "readonly_shared",
            },
            {
              kind: "task",
              nodeId: "impl_a",
              title: "成功分支A",
              promptTemplate: "TAG_HALF_FAIL_A",
              sandboxMode: "cow_isolated",
            },
            {
              kind: "verify_gate",
              nodeId: "verify_a",
              title: "验核A通过",
              gate: { kind: "files_exist", paths: ["src/half-a.mjs"] },
              onFail: "escalate",
            },
            {
              kind: "task",
              nodeId: "impl_b",
              title: "失败分支B",
              promptTemplate: "TAG_HALF_FAIL_B",
              sandboxMode: "cow_isolated",
            },
            {
              kind: "verify_gate",
              nodeId: "verify_b",
              title: "验核B失败",
              gate: { kind: "files_exist", paths: ["src/half-b.mjs"] },
              onFail: "escalate",
            },
            {
              kind: "join",
              nodeId: "join_half",
              title: "拦截残缺合流",
              joinMode: "auto_disjoint_merge",
              waitPolicy: "all_settled",
            },
          ],
          edges: [
            {
              kind: "fork",
              edgeId: "e_fork",
              fromNodeId: "entry",
              branches: [
                { branchKey: "branch_a", label: "分支A", targetNodeId: "impl_a" },
                { branchKey: "branch_b", label: "分支B", targetNodeId: "impl_b" },
              ],
            },
            { kind: "next", edgeId: "e_a_v", fromNodeId: "impl_a", toNodeId: "verify_a" },
            { kind: "next", edgeId: "e_v_ja", fromNodeId: "verify_a", toNodeId: "join_half" },
            { kind: "next", edgeId: "e_b_v", fromNodeId: "impl_b", toNodeId: "verify_b" },
            { kind: "next", edgeId: "e_v_jb", fromNodeId: "verify_b", toNodeId: "join_half" },
          ],
        },
      },
    });
    assert.equal(halfFailDispatch.status, 200);
    const halfFailRunId = halfFailDispatch.body.workflowRun.id;
    const halfFailRun = await pollUntil("half-branch failure waiting_human", async () => {
      const res = await api(
        `/api/v1/desk/projects/${encodeURIComponent(topicJoinSafety.id)}?view=workflows`,
      );
      const run = res.body.workflowRuns.find((r) => r.id === halfFailRunId);
      return run && run.status !== "running" ? run : null;
    });
    assert.equal(
      halfFailRun.status,
      "waiting_human",
      `1/2 verified branches must suspend in waiting_human instead of silent partial promotion, got ${halfFailRun.status}`,
    );
    assert.equal(halfFailRun.mergedCheckpointId, null);
    assert.equal(
      existsSync(join(wsJoinSafety, "src", "half-a.mjs")),
      false,
      "verified half-branch must NEVER be promoted to live workspace when sibling branch failed",
    );
    assert.equal(existsSync(join(wsJoinSafety, "src", "half-b-broken.mjs")), false);

    const deskAfterHalfFail = await api("/api/v1/desk");
    const halfFailCards = deskAfterHalfFail.body.attentionItems.filter(
      (item) => item.topicId === topicJoinSafety.id && item.status === "open",
    );
    assert.equal(halfFailCards.length, 1);
    assert.equal(halfFailCards[0].type, "NEED_DECISION");
    assert.equal(halfFailCards[0].payload.workflowRunId, halfFailRunId);
    assert.equal(halfFailCards[0].payload.candidateBranchCount, 2);
    assert.deepEqual([...(halfFailCards[0].payload.options ?? [])].sort(), [
      "branch_a",
      "branch_b",
    ]);
    assert(
      String(halfFailCards[0].payload.summary ?? "").includes("1/2 branch(es) verified"),
      `expected 1/2 branch(es) verified summary, got ${JSON.stringify(halfFailCards[0].payload)}`,
    );

    // =========================================================================
    // 3. `shadow-self-heal` quiet drop vs green review
    // =========================================================================
    const shadowFailDispatch = await api("/api/v1/desk/actions", {
      method: "POST",
      body: {
        action: "dispatch_workflow",
        topicId: topicShadow.id,
        presetId: "shadow-self-heal",
        title: "影子静默失败",
        prompt: "TAG_SHADOW_FAIL 尝试修复",
        verifyCommand: "node verify-heal.mjs",
      },
    });
    assert.equal(shadowFailDispatch.status, 200);
    const shadowFailRunId = shadowFailDispatch.body.workflowRun.id;

    const shadowFailRun = await pollUntil("shadow-self-heal dropped", async () => {
      const res = await api(
        `/api/v1/desk/projects/${encodeURIComponent(topicShadow.id)}?view=workflows`,
      );
      const run = res.body.workflowRuns.find((r) => r.id === shadowFailRunId);
      return run?.status === "dropped" ? run : null;
    });
    assert.equal(shadowFailRun.status, "dropped");

    // Assert 0 attention cards created for Topic 3, workspace untouched, sandbox cleaned
    const shadowAttCount = db
      .prepare("SELECT COUNT(*) AS cnt FROM attention_items WHERE topic_id = ?")
      .get(topicShadow.id);
    assert.equal(Number(shadowAttCount.cnt), 0, "silent_drop must create 0 attention cards");
    assert.equal(await readFile(join(wsShadow, "src", "target.mjs"), "utf8"), initialShadowTarget);
    const shadowFailSandboxes = db
      .prepare(
        "SELECT sandbox_rel_dir FROM snapshots WHERE workflow_run_id = ? AND sandbox_rel_dir IS NOT NULL",
      )
      .all(shadowFailRunId);
    for (const row of shadowFailSandboxes) {
      assert.equal(existsSync(String(row.sandbox_rel_dir)), false);
    }

    // Succeeding shadow-self-heal creates 1 READY_FOR_REVIEW card
    const shadowPassDispatch = await api("/api/v1/desk/actions", {
      method: "POST",
      body: {
        action: "dispatch_workflow",
        topicId: topicShadow.id,
        presetId: "shadow-self-heal",
        title: "影子修复通过",
        prompt: "TAG_SHADOW_PASS 修复问题",
        verifyCommand: "node verify-heal.mjs",
      },
    });
    assert.equal(shadowPassDispatch.status, 200);
    const shadowPassRunId = shadowPassDispatch.body.workflowRun.id;

    const shadowPassRun = await pollUntil("shadow-self-heal waiting_human", async () => {
      const res = await api(
        `/api/v1/desk/projects/${encodeURIComponent(topicShadow.id)}?view=workflows`,
      );
      const run = res.body.workflowRuns.find((r) => r.id === shadowPassRunId);
      return run?.status === "waiting_human" ? run : null;
    });
    assert.equal(shadowPassRun.status, "waiting_human");

    const deskSnapShadow = await api("/api/v1/desk");
    const shadowCards = deskSnapShadow.body.attentionItems.filter(
      (item) => item.topicId === topicShadow.id && item.status === "open",
    );
    assert.equal(shadowCards.length, 1, "green shadow-self-heal must create 1 attention card");
    assert.equal(shadowCards[0].type, "READY_FOR_REVIEW");
    assert.equal(shadowCards[0].payload.workflowRunId, shadowPassRunId);

    // =========================================================================
    // 3B. Cascading cancel_workflow + resume_workflow + optional HumanGate dual paths
    // =========================================================================
    // (a) cancel_workflow cascading abort + sandbox cleanup + stoppedByUser = true
    const cancelDispatch = await api("/api/v1/desk/actions", {
      method: "POST",
      body: {
        action: "dispatch_workflow",
        topicId: topicShadow.id,
        presetId: "shadow-self-heal",
        title: "级联终止验证",
        prompt: "TAG_CRASH_HANG 挂起等待级联取消",
        verifyCommand: "node verify-heal.mjs",
      },
    });
    assert.equal(cancelDispatch.status, 200);
    const cancelRunId = cancelDispatch.body.workflowRun.id;
    const cancelSnap = await pollUntil("cancelable workflow sandbox created", () => {
      const row = db
        .prepare(
          "SELECT sandbox_rel_dir FROM snapshots WHERE workflow_run_id = ? AND sandbox_mode = 'cow_isolated' AND sandbox_rel_dir IS NOT NULL LIMIT 1",
        )
        .get(cancelRunId);
      return row && existsSync(String(row.sandbox_rel_dir)) ? row : null;
    });
    const cancelSandboxDir = String(cancelSnap.sandbox_rel_dir);
    const cancelRes = await api("/api/v1/desk/actions", {
      method: "POST",
      body: { action: "cancel_workflow", workflowRunId: cancelRunId },
    });
    assert.equal(cancelRes.status, 200);
    assert.equal(cancelRes.body.workflowRun.status, "cancelled");
    assert.equal(cancelRes.body.workflowRun.stoppedByUser, true);
    assert.equal(
      existsSync(cancelSandboxDir),
      false,
      "cancel_workflow must immediately clean up unpromoted temporary sandbox",
    );

    // (b) Read-only workflow without HumanGate finishes directly as completed
    const roNoGateRes = await api("/api/v1/desk/actions", {
      method: "POST",
      body: {
        action: "dispatch_workflow",
        topicId: topicShadow.id,
        blueprint: {
          id: "ro-no-gate",
          title: "无人工门禁只读流",
          entryNodeId: "inspect",
          nodes: [
            {
              kind: "task",
              nodeId: "inspect",
              title: "只读巡检",
              agentType: "scout",
              sandboxMode: "readonly_shared",
              promptTemplate: "TAG_READONLY_NO_HUMANGATE",
            },
          ],
          edges: [],
        },
      },
    });
    assert.equal(roNoGateRes.status, 200);
    const roNoGateDone = await pollUntil("readonly workflow auto-completed", async () => {
      const res = await api(
        `/api/v1/desk/projects/${encodeURIComponent(topicShadow.id)}?view=workflows`,
      );
      const run = res.body.workflowRuns.find((r) => r.id === roNoGateRes.body.workflowRun.id);
      return run?.status === "completed" ? run : null;
    });
    assert.equal(roNoGateDone.status, "completed");

    // (c) autoPromoteOnVerify: true without HumanGate atomically promotes via WAL when VerifyGate exits 0
    const autoPromoRes = await api("/api/v1/desk/actions", {
      method: "POST",
      body: {
        action: "dispatch_workflow",
        topicId: topicShadow.id,
        blueprint: {
          id: "auto-promo-no-gate",
          title: "验证通过自动落盘流",
          entryNodeId: "impl",
          autoPromoteOnVerify: true,
          nodes: [
            {
              kind: "task",
              nodeId: "impl",
              title: "隔离修改",
              agentType: "worker",
              sandboxMode: "cow_isolated",
              promptTemplate: "TAG_AUTOPROMOTE_ON_VERIFY",
            },
            {
              kind: "verify_gate",
              nodeId: "verify_file",
              title: "文件实证",
              gate: { kind: "files_exist", paths: ["src/auto-promoted.txt"] },
              onFail: "escalate",
            },
          ],
          edges: [{ kind: "next", edgeId: "e1", fromNodeId: "impl", toNodeId: "verify_file" }],
        },
      },
    });
    assert.equal(autoPromoRes.status, 200);
    const autoPromoDone = await pollUntil("autoPromoteOnVerify workflow completed", async () => {
      const res = await api(
        `/api/v1/desk/projects/${encodeURIComponent(topicShadow.id)}?view=workflows`,
      );
      const run = res.body.workflowRuns.find((r) => r.id === autoPromoRes.body.workflowRun.id);
      return run?.status === "completed" ? run : null;
    });
    assert.equal(autoPromoDone.status, "completed");
    assert(autoPromoDone.mergedCheckpointId, "autoPromoteOnVerify must create WAL checkpoint");
    assert.equal(
      await readFile(join(wsShadow, "src", "auto-promoted.txt"), "utf8"),
      "AUTO_WAL_OK\n",
    );

    // (d) resume_workflow continues failed workflow from succeeded node snapshot without re-running step 1
    const resumeBlueprint = {
      id: "resume-two-step",
      title: "断点续跑验证流",
      entryNodeId: "step1",
      autoPromoteOnVerify: true,
      nodes: [
        {
          kind: "task",
          nodeId: "step1",
          title: "首步落快照",
          agentType: "worker",
          sandboxMode: "cow_isolated",
          promptTemplate: "TAG_RESUME_STEP1",
        },
        {
          kind: "task",
          nodeId: "step2",
          title: "次步续跑",
          agentType: "worker",
          sandboxMode: "cow_isolated",
          promptTemplate: "TAG_RESUME_STEP2",
        },
        {
          kind: "verify_gate",
          nodeId: "verify_step2",
          title: "续跑实证",
          gate: { kind: "files_exist", paths: ["src/step2.txt"] },
          onFail: "escalate",
        },
      ],
      edges: [
        { kind: "next", edgeId: "e12", fromNodeId: "step1", toNodeId: "step2" },
        { kind: "next", edgeId: "e2v", fromNodeId: "step2", toNodeId: "verify_step2" },
      ],
    };
    const resumeDispatch = await api("/api/v1/desk/actions", {
      method: "POST",
      body: {
        action: "dispatch_workflow",
        topicId: topicShadow.id,
        blueprint: resumeBlueprint,
      },
    });
    assert.equal(resumeDispatch.status, 200);
    const resumeRunId = resumeDispatch.body.workflowRun.id;
    await pollUntil("resume workflow failed on step2 first attempt", async () => {
      const res = await api(
        `/api/v1/desk/projects/${encodeURIComponent(topicShadow.id)}?view=workflows`,
      );
      const run = res.body.workflowRuns.find((r) => r.id === resumeRunId);
      return run?.status === "failed" ? run : null;
    });
    assert.equal(captured.resumeStep1Calls, 1);

    const resumeAction = await api("/api/v1/desk/actions", {
      method: "POST",
      body: { action: "resume_workflow", workflowRunId: resumeRunId },
    });
    assert.equal(resumeAction.status, 200);
    const resumedDone = await pollUntil("resumed workflow completed", async () => {
      const res = await api(
        `/api/v1/desk/projects/${encodeURIComponent(topicShadow.id)}?view=workflows`,
      );
      const run = res.body.workflowRuns.find((r) => r.id === resumeRunId);
      return run?.status === "completed" ? run : null;
    });
    assert.equal(resumedDone.status, "completed");
    assert.equal(
      captured.resumeStep1Calls,
      1,
      "resume_workflow must NOT re-run already passed step1",
    );
    assert(
      captured.resumeStep2ReadContent.includes("STEP1_SAVED"),
      "resumed step2 must inherit step1 snapshot contents",
    );
    assert.equal(await readFile(join(wsShadow, "src", "step1.txt"), "utf8"), "STEP1_SAVED\n");
    assert.equal(await readFile(join(wsShadow, "src", "step2.txt"), "utf8"), "STEP2_RESUMED\n");

    // =========================================================================
    // 4. Startup Crash Recovery over SQLite with an in-progress workflow_runs row
    // =========================================================================
    const restartBlueprint = structuredClone(resumeBlueprint);
    restartBlueprint.nodes[1].promptTemplate = "TAG_RESTART_STEP2";
    const persisted = await api("/api/v1/desk/actions", {
      method: "POST",
      body: { action: "dispatch_workflow", topicId: topicCrash.id, blueprint: restartBlueprint },
    });
    assert.equal(persisted.status, 200);
    const savedRunId = persisted.body.workflowRun.id;
    await pollUntil("step2 suspended after successful step1", () => captured.restartHanging);
    const crashDispatch = await api("/api/v1/desk/actions", {
      method: "POST",
      body: {
        action: "dispatch_workflow",
        topicId: topicCrash.id,
        presetId: "shadow-self-heal",
        title: "崩溃恢复验证",
        prompt: "TAG_CRASH_HANG 挂起模拟崩溃",
        verifyCommand: "node verify-heal.mjs",
      },
    });
    assert.equal(crashDispatch.status, 200);
    const crashRunId = crashDispatch.body.workflowRun.id;

    // Wait until workflow is running AND its cow_isolated sandbox exists on disk
    const orphanSnap = await pollUntil("in-progress workflow sandbox created", () => {
      const row = db
        .prepare(
          `SELECT id, sandbox_rel_dir FROM snapshots
           WHERE workflow_run_id = ? AND sandbox_mode = 'cow_isolated' AND sandbox_rel_dir IS NOT NULL
           ORDER BY rowid DESC LIMIT 1`,
        )
        .get(crashRunId);
      if (row && existsSync(String(row.sandbox_rel_dir))) return row;
      return null;
    });
    const orphanSandboxDir = String(orphanSnap.sandbox_rel_dir);

    // Abruptly shut down service (simulating process crash while workflow_runs.status = 'running')
    db.close();
    db = null;
    service.close();
    service = null;
    await delay(80);

    // Verify row is still in-progress before reopening service
    db = new DatabaseSync(dbPath);
    const beforeRestartRow = db
      .prepare("SELECT status FROM workflow_runs WHERE id = ?")
      .get(crashRunId);
    assert.equal(
      beforeRestartRow?.status,
      "running",
      "workflow_runs row must still be 'running' before crash-recovery startup",
    );
    assert.equal(existsSync(orphanSandboxDir), true);
    db.close();
    db = null;

    // Reopen createService over the same SQLite DB -> startup recovery reconciles orphans cleanly
    serviceAfterRestart = createService({ dbPath, accessToken: token, env });
    const api2 = makeApiClient(serviceAfterRestart, token);

    const recoveredList = await api2(
      `/api/v1/desk/projects/${encodeURIComponent(topicCrash.id)}?view=workflows`,
    );
    assert.equal(recoveredList.status, 200);
    const recoveredRun = recoveredList.body.workflowRuns.find((r) => r.id === crashRunId);
    assert(recoveredRun, "recovered workflow run must remain queryable");
    assert.equal(recoveredRun.status, "failed", "in-progress workflow must recover to failed");
    assert.equal(
      existsSync(orphanSandboxDir),
      false,
      "startup recovery must clean up orphan cow_isolated sandbox directory",
    );

    db = new DatabaseSync(dbPath);
    const recoveredRow = db
      .prepare("SELECT status, node_states_json FROM workflow_runs WHERE id = ?")
      .get(crashRunId);
    assert.equal(recoveredRow?.status, "failed");
    const recoveredStates = JSON.parse(String(recoveredRow.node_states_json));
    assert.equal(recoveredStates.shadow_fix?.status, "failed");
    assert.equal(recoveredStates.shadow_fix?.errorMessage, "service_restarted");

    const remainingActiveSnaps = db
      .prepare(
        "SELECT COUNT(*) AS cnt FROM snapshots WHERE workflow_run_id = ? AND status = 'active'",
      )
      .get(crashRunId);
    assert.equal(
      Number(remainingActiveSnaps.cnt),
      0,
      "no active orphan snapshots may remain after startup recovery",
    );
    const resumeAfterRestart = (workflowRunId) =>
      api2("/api/v1/desk/actions", {
        method: "POST",
        body: { action: "resume_workflow", workflowRunId },
      });
    const missing = await resumeAfterRestart(crashRunId);
    assert.equal(missing.status, 409);
    assert.equal(missing.body.error.code, "workflow_invalid_state");
    assert.equal(
      db.prepare("SELECT status FROM workflow_runs WHERE id=?").get(crashRunId).status,
      "failed",
    );
    const readStates = () =>
      JSON.parse(
        db.prepare("SELECT node_states_json FROM workflow_runs WHERE id=?").get(savedRunId)
          .node_states_json,
      );
    const savedStates = readStates();
    assert.equal(savedStates.step1.status, "passed");
    assert.equal(savedStates.step2.errorMessage, "service_restarted");
    const saved = db
      .prepare("SELECT status,sandbox_rel_dir FROM snapshots WHERE id=?")
      .get(savedStates.step1.snapshotId);
    assert.notEqual(saved.status, "dropped");
    assert.equal(
      await readFile(join(saved.sandbox_rel_dir, "src", "step1.txt"), "utf8"),
      "STEP1_SAVED\n",
    );
    assert(!existsSync(join(wsCrash, "src", "step1.txt")));
    captured.resumeStep2ReadContent = "";
    const restarted = await resumeAfterRestart(savedRunId);
    assert.equal(restarted.status, 200);
    await pollUntil(
      "completion from retained sandbox",
      () =>
        db.prepare("SELECT status FROM workflow_runs WHERE id=?").get(savedRunId).status ===
        "completed",
    );
    assert.equal(captured.resumeStep1Calls, 2, "step1 must not run again after restart");
    assert.equal(readStates().step2.snapshotId, savedStates.step1.snapshotId);
    assert.match(captured.resumeStep2ReadContent, /STEP1_SAVED/);
    assert.equal(await readFile(join(wsCrash, "src", "step2.txt"), "utf8"), "STEP2_RESUMED\n");
  } finally {
    db?.close();
    service?.close();
    serviceAfterRestart?.close();
    await fixture.close();
    await rm(root, RM_OPTS);
  }
}
