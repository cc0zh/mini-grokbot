import { spawn, spawnSync } from "node:child_process";
import { existsSync, rmSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

const args = new Set(process.argv.slice(2));
const resetDb = args.has("--reset");
const skipBuild = args.has("--no-build");

const rootDir = fileURLToPath(new URL("../", import.meta.url));
const dbPath = resolve(rootDir, process.env.DB_PATH?.trim() || "./.desk/mini-grokbot-demo.sqlite");
const port = process.env.PORT ?? "3000";
const accessToken = process.env.ACCESS_TOKEN ?? "demo-token";
const missingLiveVars = ["OPENAI_BASE_URL", "OPENAI_API_KEY", "OPENAI_MODEL"].filter(
  (key) => !process.env[key]?.trim(),
);
if (missingLiveVars.length > 0 && !existsSync(resolve(rootDir, ".env"))) {
  console.error(
    `[dev:demo] Missing required live model config (${missingLiveVars.join(", ")}); copy .env.example to .env first.`,
  );
  process.exit(1);
}

const distMissing =
  !existsSync(resolve(rootDir, "dist/server/http/server.js")) ||
  !existsSync(resolve(rootDir, "dist/web-ui/index.html"));
if (!skipBuild || distMissing) {
  console.log("[dev:demo] Building latest dist/ (pass --no-build to skip)...");
  const build = spawnSync("pnpm", ["run", "build"], {
    cwd: rootDir,
    shell: true,
    stdio: "inherit",
  });
  if (build.status !== 0) process.exit(build.status ?? 1);
}

if (resetDb) {
  for (const suffix of ["", "-wal", "-shm"]) {
    const target = `${dbPath}${suffix}`;
    if (existsSync(target)) rmSync(target, { force: true });
  }
  console.log(`[dev:demo] Reset demo database: ${dbPath}`);
}

await import("../dist/server/memory/memory.js");
await import("../dist/server/schedule/schedule-store.js");
await import("../dist/server/workspace/snapshot-store.js");
await import("../dist/server/workflow/workflow-store.js");
const { openDatabase } = await import("../dist/server/infra/sqlite-executor.js");
const { createSessionStore } = await import("../dist/server/session/session-store.js");
const { CAPABILITY_PACK_IDS } = await import("../dist/shared/agent-primitives.js");

const db = openDatabase(dbPath);
try {
  const store = createSessionStore(db);
  store.transaction(() => {
    store.ensureSecretarySession();
    const demoTopics = [
      {
        id: "topic-interview",
        title: "岗位面试准备",
        memoryDoc:
          "目标岗位：AI Agent / 后端高级工程师。重点梳理高并发限流、幂等提交状态机、ToolGate 越权拦截设计与核心项目量化复盘。",
      },
      {
        id: "topic-research",
        title: "个人项目调研",
        memoryDoc:
          "调研主题：个人 AI 指挥台架构（三栏主题隔离 + 后台 Worker 静默执行 + 唯一唤醒队列降噪）。关注本地 SQLite STRICT 与 SSE 断线重连。",
      },
    ];
    for (const demo of demoTopics) {
      if (!store.getTopic(demo.id)) {
        store.createTopic({
          id: demo.id,
          title: demo.title,
          capabilityPackIds: [...CAPABILITY_PACK_IDS],
          autoDispatch: false,
          memoryDoc: demo.memoryDoc,
        });
      }
    }

    if (store.listWorkerSessions("topic-interview").length === 0) {
      const worker = store.createWorkerSession({
        id: "worker-interview-demo",
        topicId: "topic-interview",
        name: "岗位面试准备-驻场同事",
        sessionKind: "coworker",
        agentType: "general",
        parentThreadId: "secretary",
        workerState: "done",
      });
      const started = store.startRun({
        threadId: worker.id,
        submissionId: "demo-seed-interview-v1",
        ownerKind: "secretary",
        senderKind: "secretary",
        userText: "整理 AI Agent 与后端系统设计面试冲刺要点",
      });
      store.completeRun({
        threadId: worker.id,
        runId: started.runId,
        senderKind: "coworker",
        thinkingText: "梳理高并发限流、幂等提交状态机与 ToolGate 物理拦截要点。",
        replyText: "已生成「岗位面试准备」冲刺要点总结。",
      });
      store.saveWorkerReceipt(
        worker.id,
        {
          status: "done",
          summary: "已产出「后端与 Agent 系统设计冲刺总结」，可在对话或右侧列表查看。",
        },
        "done",
      );
    }
  });
} finally {
  db.close();
}

const child = spawn(process.execPath, ["--env-file-if-exists=.env", "dist/server/http/server.js"], {
  cwd: rootDir,
  env: {
    ...process.env,
    AI_MODE: "live",
    PORT: port,
    DB_PATH: dbPath,
    ACCESS_TOKEN: accessToken,
  },
  stdio: ["inherit", "pipe", "inherit"],
});

let printedBanner = false;
child.stdout.setEncoding("utf8").on("data", (chunk) => {
  process.stdout.write(chunk);
  if (!printedBanner) {
    const match = /Mini-Grokbot ready at (http:\/\/127\.0\.0\.1:\d+)/.exec(chunk);
    if (match) {
      printedBanner = true;
      const origin = match[1];
      console.log("");
      console.log(`Command Desk Demo URL: ${origin}/#token=${encodeURIComponent(accessToken)}`);
      console.log(`Database: ${dbPath}`);
      console.log("Demo Walkthrough:");
      console.log("  1. 在秘书会话输入任务并选择目标 Topic 派发");
      console.log("  2. 切换至 Worker 会话直接续跑或人工接管后再交回");
      console.log("");
    }
  }
});

const forwardSignal = (sig) => {
  if (child.exitCode === null && child.signalCode === null) child.kill(sig);
};
process.once("SIGINT", () => forwardSignal("SIGINT"));
process.once("SIGTERM", () => forwardSignal("SIGTERM"));

child.once("exit", (code) => {
  process.exit(code ?? 0);
});
