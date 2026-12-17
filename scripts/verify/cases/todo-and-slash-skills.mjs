import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { CAPABILITY_PACK_IDS } from "../../../dist/contracts/tool-catalog.js";
import { createService } from "../../../dist/transport/service.js";
import {
  extractLastUserText,
  isSecretaryRequest,
  sseText,
  sseToolCalls,
  startOpenAiFixture,
} from "../openai-fixture.mjs";

const RM_OPTS = { recursive: true, force: true, maxRetries: 5, retryDelay: 50 };

function getToolNames(body) {
  return new Set(
    (Array.isArray(body?.tools) ? body.tools : [])
      .map((t) => (t?.type === "function" ? t.function?.name : t?.name))
      .filter(Boolean),
  );
}

function readMsgText(msg) {
  if (typeof msg?.content === "string") return msg.content;
  if (Array.isArray(msg?.content)) return msg.content.map((p) => p?.text ?? "").join("");
  return "";
}

async function pollUntil(label, fn, timeoutMs = 15_000, intervalMs = 30) {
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
    const rawText = await res.text();
    return { status: res.status, rawText, body: JSON.parse(rawText) };
  };
}

async function writeSkillMd(skillDir, content) {
  await mkdir(skillDir, { recursive: true });
  await writeFile(join(skillDir, "SKILL.md"), content, "utf8");
}

export default async function verifyTodoAndSlashSkillsCase() {
  const root = await mkdtemp(join(tmpdir(), "mini-grokbot-todo-slash-case-"));
  const wsDir = join(root, "workspace-alpha");
  const globalSkillsDir = join(root, "global-skills");
  const sandboxRoot = join(root, "sandboxes");
  const dbPath = join(root, "desk.sqlite");
  const token = `todo-slash-${randomUUID()}`;

  await mkdir(join(wsDir, ".agents", "skills"), { recursive: true });
  await mkdir(globalSkillsDir, { recursive: true });
  await mkdir(sandboxRoot, { recursive: true });

  await writeSkillMd(
    join(wsDir, ".agents", "skills", "repo-only"),
    [
      "---",
      "name: repo-only",
      "description: Workspace-local private skill.",
      "---",
      "# Repo Only",
      "Always mention REPO_ONLY_MARKER.",
    ].join("\n"),
  );
  await writeSkillMd(
    join(globalSkillsDir, "global-only"),
    [
      "---",
      "name: global-only",
      "description: Global user skill visible to secretary and workers.",
      "---",
      "# Global Only",
      "Always mention GLOBAL_ONLY_MARKER.",
    ].join("\n"),
  );

  let observedSecretaryTools = null;
  let observedCoworkerTools = null;
  let observedSubagentTools = null;
  let observedCoworkerPos2 = "";
  let observedHotSkillPrompt = "";

  const fixture = await startOpenAiFixture(async ({ body, res }) => {
    const model = body?.model ?? "gpt-4o-mini";
    const toolNames = getToolNames(body);
    const messages = Array.isArray(body?.messages) ? body.messages : [];
    const lastUser = extractLastUserText(body);
    const lastMsg = messages[messages.length - 1];

    if (isSecretaryRequest(body)) {
      observedSecretaryTools = toolNames;
      await sseText(res, "秘书收到。", { model });
      return;
    }

    // Detect ephemeral subagent vs resident coworker via tool surface
    const isSubagent = !toolNames.has("spawn_subagent");
    if (isSubagent) {
      observedSubagentTools = toolNames;
      await sseText(res, "子代理已完成只读检索。", { model });
      return;
    }

    observedCoworkerTools = toolNames;
    if (!observedCoworkerPos2 && messages[1]) {
      observedCoworkerPos2 = readMsgText(messages[1]);
    }

    if (lastMsg?.role === "tool") {
      if (lastUser.includes("TURN_1_UNFINISHED")) {
        await sseText(res, "已完成第一步，第二步暂未完结。", { model });
        return;
      }
      if (lastUser.includes("TURN_2_ALL_DONE")) {
        await sseText(res, "全部步骤已完成。", { model });
        return;
      }
      if (lastUser.includes("TURN_3_SPAWN_SUBAGENT")) {
        await sseText(res, "子代理已汇报完毕。", { model });
        return;
      }
      await sseText(res, "工具执行完成。", { model });
      return;
    }

    if (lastUser.includes("TURN_1_UNFINISHED")) {
      const identicalArgs = {
        todos: [
          { id: "dup", text: "第一步：读取配置", status: "completed" },
          { id: "dup", text: "   ", status: "pending" },
          { text: "第二步：实现核心逻辑", status: "in_progress" },
          { text: "第三步：运行验证", status: "in_progress" },
        ],
      };
      await sseToolCalls(
        res,
        [
          { id: "call_todo_1a", name: "todo_write", arguments: identicalArgs },
          { id: "call_todo_1b", name: "todo_write", arguments: identicalArgs },
        ],
        { model },
      );
      return;
    }

    if (lastUser.includes("TURN_2_ALL_DONE")) {
      await sseToolCalls(
        res,
        [
          {
            id: "call_todo_2",
            name: "todo_write",
            arguments: {
              todos: [
                { id: "t1", text: "第一步：读取配置", status: "done" },
                { id: "t2", text: "第二步：实现核心逻辑", status: "completed" },
              ],
            },
          },
        ],
        { model },
      );
      return;
    }

    if (lastUser.includes("TURN_3_SPAWN_SUBAGENT")) {
      await sseToolCalls(
        res,
        [
          {
            id: "call_sub_1",
            name: "spawn_subagent",
            arguments: {
              mode: "scout",
              wait: false,
              brief: "检查目录结构",
              prompt: "请检查工作区目录结构。",
            },
          },
        ],
        { model },
      );
      return;
    }

    if (lastUser.includes("HOT_ADDED_MARKER")) {
      observedHotSkillPrompt = lastUser;
      await sseText(res, "热加载技能已生效。", { model });
      return;
    }

    await sseText(res, "新回合已完成。", { model });
  });

  const service = createService({
    dbPath,
    accessToken: token,
    globalSkillsDir,
    env: {
      ...process.env,
      ...fixture.env,
      DESK_SANDBOX_ROOT: sandboxRoot,
      DESK_GLOBAL_MEMORY_DIR: join(root, "global-mem"),
      DESK_WORKSPACES_DIR: root,
      DESK_DISABLE_SCHEDULE_RUNNER: "1",
      DESK_DISABLE_WATCHDOG: "1",
    },
  });

  const api = makeApiClient(service, token);

  try {
    // 1. Create topic + resident coworker
    const topicRes = await api("/api/v1/desk/topics", {
      method: "POST",
      body: {
        title: "Alpha 项目",
        workspacePath: wsDir,
        capabilityPackIds: [...CAPABILITY_PACK_IDS],
        autoDispatch: false,
      },
    });
    assert.equal(topicRes.status, 201);
    const topic = topicRes.body;

    const workerRes = await api("/api/v1/desk/sessions", {
      method: "POST",
      body: {
        topicId: topic.id,
        name: "后端同事",
        agentType: "general",
      },
    });
    assert.equal(workerRes.status, 201);
    const workerId = workerRes.body.id;

    // 3. Secretary session snapshot: availableSkills has global + builtin ONLY, zero repo-only, zero path leakage
    const secSnap = await api("/api/v1/desk/sessions/secretary");
    assert.equal(secSnap.status, 200);
    const secSkills = secSnap.body.availableSkills;
    assert(
      Array.isArray(secSkills) && secSkills.length >= 7,
      `expected >=7 skills, got ${secSkills.length}`,
    );
    assert(secSkills.some((s) => s.name === "global-only" && s.origin === "global"));
    assert(
      secSkills.some(
        (s) => s.name === "in-your-own-words" && s.origin === "builtin" && s.manualOnly === true,
      ),
    );
    assert(
      secSkills.some(
        (s) => s.name === "daily-brief" && s.origin === "builtin" && s.manualOnly === false,
      ),
    );
    assert(
      !secSkills.some((s) => s.name === "repo-only"),
      "Secretary must NOT expose repo-only skill",
    );
    assert(!secSnap.rawText.includes("skillDir"), "HTTP response must not expose skillDir");
    assert(
      !secSnap.rawText.includes("skillFilePath"),
      "HTTP response must not expose skillFilePath",
    );
    assert(
      !secSnap.rawText.includes(globalSkillsDir),
      "HTTP response must not expose host globalSkillsDir",
    );

    // Trigger secretary once to verify its tool schema excludes todo_write
    const secMsgRes = await api("/api/v1/desk/sessions/secretary/messages", {
      method: "POST",
      body: { submissionId: randomUUID(), text: "你好秘书" },
    });
    assert.equal(secMsgRes.status, 200);
    await pollUntil("secretary idle", async () => {
      const s = await api("/api/v1/desk/sessions/secretary");
      return s.body.session.workerState !== "running" && observedSecretaryTools !== null;
    });
    assert(
      !observedSecretaryTools.has("todo_write"),
      "Secretary tool schema must not expose todo_write",
    );

    // 4. Worker session snapshot: availableSkills has repo + global + builtin, zero path leakage
    const workerSnap0 = await api(`/api/v1/desk/sessions/${encodeURIComponent(workerId)}`);
    assert.equal(workerSnap0.status, 200);
    const workerSkills0 = workerSnap0.body.availableSkills;
    assert(workerSkills0.some((s) => s.name === "repo-only" && s.origin === "repo"));
    assert(workerSkills0.some((s) => s.name === "global-only" && s.origin === "global"));
    assert(
      workerSkills0.some(
        (s) => s.name === "skill-creator" && s.origin === "builtin" && s.manualOnly === true,
      ),
    );
    assert(!workerSnap0.rawText.includes("skillDir"));
    assert(!workerSnap0.rawText.includes("skillFilePath"));

    // 5. Turn 1: coworker calls todo_write with messy input & ends with residual in_progress (honest terminal state)
    const t1Res = await api(`/api/v1/desk/sessions/${encodeURIComponent(workerId)}/messages`, {
      method: "POST",
      body: { submissionId: randomUUID(), text: "TURN_1_UNFINISHED" },
    });
    assert.equal(t1Res.status, 200);
    await pollUntil("turn 1 settled", async () => {
      const s = await api(`/api/v1/desk/sessions/${encodeURIComponent(workerId)}`);
      return (
        s.body.session.workerState !== "running" &&
        (s.body.session.taskMeta?.todos?.length ?? 0) === 3
      );
    });

    assert(observedCoworkerTools?.has("todo_write"), "Coworker tool schema must expose todo_write");
    assert(observedCoworkerPos2.includes('name="repo-only"'));
    assert(observedCoworkerPos2.includes('name="daily-brief"'));
    assert(
      !observedCoworkerPos2.includes('name="in-your-own-words"'),
      "manualOnly skill must take 0 tokens in Position 2 XML",
    );

    const snapAfterTurn1 = await api(`/api/v1/desk/sessions/${encodeURIComponent(workerId)}`);
    const todoReceiptsTurn1 = (snapAfterTurn1.body.toolReceipts ?? []).filter(
      (r) => r.toolName === "todo_write",
    );
    assert.equal(todoReceiptsTurn1.length, 2, "both identical todo_write calls must execute");
    assert(
      todoReceiptsTurn1.every((r) => r.ok === true),
      "identical todo_write calls in same run must never fail with duplicate_mutation_blocked",
    );
    const todos1 = snapAfterTurn1.body.session.taskMeta?.todos ?? [];
    assert.equal(todos1.length, 3, "blank item must be filtered");
    assert.equal(todos1[0].status, "done", "completed must map to done");
    assert.equal(todos1[1].status, "in_progress", "residual in_progress must NOT be faked to done");
    assert.equal(todos1[2].status, "pending", "second in_progress must be demoted to pending");
    assert.equal(new Set(todos1.map((t) => t.id)).size, 3, "IDs must be unique");

    // 6. Turn 2: coworker marks all todos done
    const t2Res = await api(`/api/v1/desk/sessions/${encodeURIComponent(workerId)}/messages`, {
      method: "POST",
      body: { submissionId: randomUUID(), text: "TURN_2_ALL_DONE" },
    });
    assert.equal(t2Res.status, 200);
    await pollUntil("turn 2 settled", async () => {
      const s = await api(`/api/v1/desk/sessions/${encodeURIComponent(workerId)}`);
      const todos = s.body.session.taskMeta?.todos ?? [];
      return (
        s.body.session.workerState !== "running" &&
        todos.length === 2 &&
        todos.every((t) => t.status === "done")
      );
    });

    // 7. Turn 3: new turn starts when previous todos are all done -> cross-turn auto-clear to []
    // Also spawns a scout subagent to verify subagent tool schema excludes todo_write
    const t3Res = await api(`/api/v1/desk/sessions/${encodeURIComponent(workerId)}/messages`, {
      method: "POST",
      body: { submissionId: randomUUID(), text: "TURN_3_SPAWN_SUBAGENT" },
    });
    assert.equal(t3Res.status, 200);
    await pollUntil("turn 3 + subagent callback settled", async () => {
      const s = await api(`/api/v1/desk/sessions/${encodeURIComponent(workerId)}`);
      const subs = s.body.subagents ?? [];
      return (
        s.body.session.workerState !== "running" &&
        observedSubagentTools !== null &&
        subs.length >= 1 &&
        subs.every((sub) => sub.status !== "running") &&
        (s.body.runs?.length ?? 0) >= 4
      );
    });
    const snapAfterTurn3 = await api(`/api/v1/desk/sessions/${encodeURIComponent(workerId)}`);
    assert.deepEqual(
      snapAfterTurn3.body.session.taskMeta?.todos ?? [],
      [],
      "Previous all-done todos must be deterministically cleared at new turn start",
    );
    assert(
      !observedSubagentTools.has("todo_write"),
      "Subagent/scout tool schema must NOT expose todo_write",
    );

    // 8. Hot-refresh: add a new repo skill without restarting service -> immediately visible & invocable
    await writeSkillMd(
      join(wsDir, ".agents", "skills", "hot-added-skill"),
      [
        "---",
        "name: hot-added-skill",
        "description: Dynamically created skill without server restart.",
        "---",
        "# Hot Added Skill",
        "HOT_ADDED_MARKER: verify immediate invocation.",
      ].join("\n"),
    );
    const snapHot = await api(`/api/v1/desk/sessions/${encodeURIComponent(workerId)}`);
    assert(
      snapHot.body.availableSkills.some((s) => s.name === "hot-added-skill" && s.origin === "repo"),
      "Newly created repo skill must appear in availableSkills without server restart",
    );

    const t4Res = await api(`/api/v1/desk/sessions/${encodeURIComponent(workerId)}/messages`, {
      method: "POST",
      body: { submissionId: randomUUID(), text: "/skill:hot-added-skill 请执行热加载测试" },
    });
    assert.equal(t4Res.status, 200);
    await pollUntil("hot skill invoked", async () => {
      const s = await api(`/api/v1/desk/sessions/${encodeURIComponent(workerId)}`);
      return s.body.session.workerState !== "running" && observedHotSkillPrompt.length > 0;
    });
    assert(observedHotSkillPrompt.includes("HOT_ADDED_MARKER"));

    // 9. Stale unfinished todos from Turn N must deterministically clear when Turn N+1 settles normally without touching todo_write
    const t5Res = await api(`/api/v1/desk/sessions/${encodeURIComponent(workerId)}/messages`, {
      method: "POST",
      body: { submissionId: randomUUID(), text: "TURN_1_UNFINISHED_AGAIN" },
    });
    assert.equal(t5Res.status, 200);
    await pollUntil("turn 5 unfinished settled", async () => {
      const s = await api(`/api/v1/desk/sessions/${encodeURIComponent(workerId)}`);
      return (
        s.body.session.workerState !== "running" &&
        (s.body.session.taskMeta?.todos?.length ?? 0) === 3
      );
    });

    const t6Res = await api(`/api/v1/desk/sessions/${encodeURIComponent(workerId)}/messages`, {
      method: "POST",
      body: { submissionId: randomUUID(), text: "普通问答不调todo直接完结" },
    });
    assert.equal(t6Res.status, 200);
    await pollUntil("turn 6 normal settle clears stale unfinished todos", async () => {
      const s = await api(`/api/v1/desk/sessions/${encodeURIComponent(workerId)}`);
      return (
        s.body.session.workerState !== "running" &&
        (s.body.session.taskMeta?.todos?.length ?? -1) === 0
      );
    });
    const snapAfterTurn6 = await api(`/api/v1/desk/sessions/${encodeURIComponent(workerId)}`);
    assert.deepEqual(
      snapAfterTurn6.body.session.taskMeta?.todos ?? [],
      [],
      "Untouched stale unfinished todos from prior turn must be cleared on normal turn completion",
    );
  } finally {
    await service.close();
    await fixture.close();
    await rm(root, RM_OPTS);
  }
}
