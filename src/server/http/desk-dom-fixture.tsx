import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { onTestFinished } from "vitest";
import { type DeskSendMessageBody, httpEndpoints as ep } from "../../shared/http.js";
import { CommandDeskApp } from "../../web/desk-app.js";
import { type DomHarness, mountDom } from "../../web/dom-test-fixture.js";
import { insertCheckpoint, prepareCheckpointDiffAssets } from "../workspace/checkpoints.js";
import { scanWorkspaceManifest, writeWorkspaceFile } from "../workspace/workspace-fs.js";
import { serveCompletions, sseText } from "./openai-stream-fixture.js";
import { createService } from "./service.js";

export function createDeskFixture(
  options: {
    reply?: string;
    vision?: boolean;
    contextWindow?: number;
    skills?: Record<string, string>;
  } = {},
) {
  const root = mkdtempSync(join(tmpdir(), "mgb-desk-dom-"));
  const workspace = join(root, "project");
  const skills = join(root, "skills");
  const globalMemoryDir = join(root, "global-memory");
  mkdirSync(workspace);
  for (const [name, description] of Object.entries(options.skills ?? {})) {
    const dir = join(skills, name);
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      join(dir, "SKILL.md"),
      `---\nname: ${name}\ndescription: ${description}\n---\n${description}\n`,
    );
  }
  const token = "test-desk-token";
  const reply = options.reply;
  const upstream = reply ? serveCompletions((model) => sseText(reply, model)) : null;
  const svc = createService({
    dbPath: ":memory:",
    accessToken: token,
    env: {
      ...(upstream ? { ...upstream.env, OPENAI_MODEL: "desk-vision" } : { AI_MODE: "disabled" }),
      DESK_DISABLE_SCHEDULE_RUNNER: "1",
      DESK_DISABLE_WATCHDOG: "1",
      DESK_DISABLE_MEMORY_COMPACTION: "1",
      DESK_OPEN_DRY_RUN: "1",
      DESK_GLOBAL_MEMORY_DIR: globalMemoryDir,
      DESK_WORKSPACES_DIR: join(root, "workspaces"),
      DESK_BROWSE_ROOTS: root,
      DESK_SANDBOX_ROOT: join(root, "sandboxes"),
      OPENAI_CONTEXT_WINDOW: options.contextWindow?.toString(),
      OPENAI_SUPPORTS_VISION: options.vision ? "1" : "0",
    },
    globalSkillsDir: skills,
    builtinSkillsDir: null,
  });
  const { desk, app } = svc;
  const { store, events } = desk;
  const db = store.executor.db;
  let dom: DomHarness | undefined;
  onTestFinished(async () => {
    try {
      await dom?.cleanup();
    } finally {
      svc.close();
      rmSync(root, { recursive: true, force: true, maxRetries: 5 });
    }
  });

  const requests: { url: URL; method: string; body: unknown; status: number }[] = [];
  const sentMessages: (DeskSendMessageBody & { threadId: string })[] = [];
  let busy = false;
  const request: typeof fetch = async (input, init) => {
    const url = new URL(
      typeof input === "string" || input instanceof URL ? input : input.url,
      "http://localhost",
    );
    const method = init?.method ?? "GET";
    const body: unknown = typeof init?.body === "string" ? JSON.parse(init.body) : null;
    if (method === "POST" && url.pathname.endsWith("/messages")) {
      const threadId = decodeURIComponent(url.pathname.split("/").at(-2) ?? "");
      sentMessages.push({ threadId, ...ep.deskSendMessage.request.body.parse(body) });
      if (busy) {
        busy = false;
        return Response.json({ error: { code: "thread_busy" } }, { status: 409 });
      }
    }
    const response = await app.request(url.href, init);
    requests.push({ url, method, body, status: response.status });
    return response;
  };
  const posted = (path: string) =>
    requests.filter((r) => r.method === "POST" && r.url.pathname === path).map((r) => r.body);
  return {
    root,
    workspace,
    globalMemoryDir,
    store,
    db,
    desk,
    events,
    request,
    token,
    requests,
    sentMessages,
    posted,
    get actions() {
      return posted(ep.deskAction.path);
    },
    rejectNextSendAsBusy() {
      busy = true;
    },
    async mount(initialNav?: Record<string, unknown>) {
      dom = await mountDom(
        <CommandDeskApp request={request} credential={token} />,
        initialNav ? { initialNav } : {},
      );
      return dom;
    },
    seedTopic(title = "核心重构") {
      return desk.createTopic({
        title,
        workspacePath: workspace,
        capabilityPackIds: ["project_fs", "project_exec", "topic_memory"],
        autoDispatch: false,
      });
    },
    seedTurn(threadId: string, userText: string, replyText: string, thinkingText?: string) {
      const { runId, inputMessage } = store.startRun({
        threadId,
        submissionId: randomUUID(),
        userText,
        ownerKind: "human",
      });
      const reply = store.completeRun({
        threadId,
        runId,
        replyText,
        thinkingText: thinkingText ?? null,
      });
      return { runId, inputMessage, reply };
    },
  };
}

export type DeskFixture = ReturnType<typeof createDeskFixture>;

export function seedFileTurn(fx: DeskFixture, topicId: string) {
  const { workspace, store, db } = fx;
  const { id: threadId } = store.createWorkerSession({
    id: "w-1",
    name: "重构同事",
    topicId,
    workerState: "done",
  });
  const baselineManifest = scanWorkspaceManifest(workspace);
  writeWorkspaceFile(workspace, "src/app.ts", "export const value = 42;\n");
  const turn = fx.seedTurn(
    threadId,
    "更新模块",
    "已修改 `src/app.ts#L1` 并生成存档点。",
    "检查 src/app.ts",
  );
  const checkpoint = insertCheckpoint(
    db,
    prepareCheckpointDiffAssets({
      topicId,
      taskId: threadId,
      workspacePath: workspace,
      baselineManifest,
      kind: "task_complete",
      intentSummary: "更新 src/app.ts",
      originMessageId: turn.reply.id,
      transcript: { messages: store.listMessages(threadId) },
    }),
  );
  store.tasks.ensure({ taskId: threadId });
  store.tasks.update([], threadId, { checkpointId: checkpoint.id, markDone: true });
  return { ...turn, threadId, checkpoint };
}
