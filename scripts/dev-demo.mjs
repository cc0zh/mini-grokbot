import { spawn, spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

const rootDir = fileURLToPath(new URL("../", import.meta.url));
const dbPath = resolve(rootDir, process.env.DB_PATH ?? "./mini-grokbot-demo.sqlite");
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

if (
  !existsSync(resolve(rootDir, "dist/transport/server.js")) ||
  !existsSync(resolve(rootDir, "dist/web-ui/index.html"))
) {
  console.log("[dev:demo] Building dist/ first...");
  const build = spawnSync("pnpm", ["run", "build"], {
    cwd: rootDir,
    shell: true,
    stdio: "inherit",
  });
  if (build.status !== 0) process.exit(build.status ?? 1);
}

const { openDatabase } = await import("../dist/state/db.js");
const { CommandDeskStore } = await import("../dist/state/command-desk.js");
const { commitPageForTopic, listPagesByTopic } = await import("../dist/state/pages.js");
const { V1_CAPABILITY_PACK_IDS } = await import("../dist/contracts/index.js");

const db = openDatabase(dbPath);
try {
  const store = new CommandDeskStore(db);
  store.transaction(() => {
    store.ensureSecretarySession();
    store.ensureSystemBot({
      id: "desk-worker",
      name: "DeskWorker",
      color: "teal",
      roleSummary: "主题 Worker：在隔离 Topic 内调用挂载的能力包产出或更新活 Page。",
      instructions:
        "你是独立主题 Worker。只能在当前 Topic 内读取资料、联网调研并原地更新活 Page，绝不跨 Topic 访问。",
      allowedTools: ["write_page", "write_memory"],
    });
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
          "调研主题：个人 AI 指挥台架构（三栏主题隔离 + 后台 Worker 静默产 Page + 唯一唤醒队列降噪）。关注本地 SQLite STRICT 与 SSE 断线重连。",
      },
    ];
    for (const demo of demoTopics) {
      if (!store.getTopic(demo.id)) {
        store.createTopic({
          id: demo.id,
          title: demo.title,
          capabilityPackIds: [...V1_CAPABILITY_PACK_IDS],
          autoDispatch: false,
          memoryDoc: demo.memoryDoc,
        });
      }
    }

    if (listPagesByTopic(db, "topic-interview").length === 0) {
      const worker = store.createWorkerSession({
        id: "worker-interview-demo",
        topicId: "topic-interview",
        name: "岗位面试准备-Worker",
        parentThreadId: "secretary",
        workerState: "done",
      });
      const started = store.startDeskRun({
        threadId: worker.id,
        botId: "desk-worker",
        submissionId: "demo-seed-interview-v1",
        userText: "整理 AI Agent 与后端系统设计面试冲刺活 Page",
      });
      const created = commitPageForTopic(db, {
        actorTopicId: "topic-interview",
        threadId: worker.id,
        runId: started.runId,
        change: {
          operation: "create",
          blocks: [
            "岗位面试准备 · 后端与 Agent 系统设计冲刺页\n聚焦高并发限流、分布式幂等状态机与 AI 指挥台控制面边界。",
            "高频架构追问要点\n1. 限流与背压：令牌桶、漏桶与滑动窗口在突发流量下的取舍。\n2. 状态一致性：SQLite STRICT 乐观锁（version 校验）防止并发静默覆盖。",
            "- [ ] 整理高并发限流与熔断降级对比卡片（含压测指标）",
            "- [ ] 复盘幂等提交（submission_id）与单活串行锁实现细节",
            "- [ ] 准备 ToolGate 控制面/执行面隔离与防间接提示注入问答",
          ],
        },
      });
      store.completeDeskRun({
        threadId: worker.id,
        runId: started.runId,
        botId: "desk-worker",
        replyText: "已生成「岗位面试准备」预置活 Page（包含正文要点与 3 条可勾选冲刺清单）。",
      });
      if (created.ok) {
        store.saveWorkerReceipt(
          worker.id,
          {
            status: "done",
            summary:
              "已产出「后端与 Agent 系统设计冲刺页」（含 3 条可勾选清单），可直接勾选或留批注。",
            page_id: created.page.id,
          },
          "done",
        );
      }
    }
  });
} finally {
  db.close();
}

const child = spawn(process.execPath, ["--env-file-if-exists=.env", "dist/transport/server.js"], {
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
      console.log("3-Step Walkthrough:");
      console.log(
        "  1. 确认右栏空白；点开预置 Page 卡片全宽视图，勾选 1-2 条清单项并刷新浏览器验证勾选 100% 保持",
      );
      console.log(
        "  2. 对正文块留一条批注后点「交给秘书修订」→ 前往秘书点「同意派发」并回看原 Page",
      );
      console.log(
        "  3. 观察 Page 原地无闪烁刷新到新版：先前勾选 100% 保留、修订块轻量高亮，点「已知晓 / 清除高亮」并验收后右栏恢复空白",
      );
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
