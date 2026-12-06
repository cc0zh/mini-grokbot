import { spawn, spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

const rootDir = fileURLToPath(new URL("../", import.meta.url));
const dbPath = resolve(rootDir, process.env.DB_PATH ?? "./mini-grokbot-demo.sqlite");
const port = process.env.PORT ?? "3000";
const accessToken = process.env.ACCESS_TOKEN ?? "demo-token";
const aiMode = process.env.AI_MODE ?? "mock";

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
const { V1_CAPABILITY_PACK_IDS } = await import("../dist/contracts/index.js");

const db = openDatabase(dbPath);
try {
  const store = new CommandDeskStore(db);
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
  });
} finally {
  db.close();
}

const child = spawn(process.execPath, ["dist/transport/server.js"], {
  cwd: rootDir,
  env: {
    ...process.env,
    AI_MODE: aiMode,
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
        "  1. 确认右栏完全空白；在中栏对秘书发送任务（例如「帮我整理后端系统设计面试高频考点」），点击「同意派发」",
      );
      console.log("  2. 待中栏胶囊转为「已完成」后，点击 Page 卡片全宽阅读并关闭回到三栏");
      console.log(
        "  3. 点击左栏主题下的 Worker 发一句话切入「旁路接管中」，再点击「交回秘书」恢复托管",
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
