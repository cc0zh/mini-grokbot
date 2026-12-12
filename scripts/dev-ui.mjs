import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { stripVTControlCharacters } from "node:util";
import { ensureDistBuilt } from "./verify/ensure-build.mjs";
import {
  extractLastUserText,
  handleDirectiveChatCompletion,
  isSecretaryRequest,
  sseText,
  sseToolCalls,
  startOpenAiFixture,
} from "./verify/openai-fixture.mjs";
import { startChild, stopChild } from "./verify/server-process.mjs";

const rootDir = fileURLToPath(new URL("../", import.meta.url));
const cliArgs = new Set(process.argv.slice(2));
const smokeMode = cliArgs.has("--smoke");
const skipBuild = cliArgs.has("--no-build");
const accessToken = process.env.ACCESS_TOKEN?.trim() || "dev-ui-token";

ensureDistBuilt({ rootDir, force: !skipBuild });

const { createService } = await import("../dist/transport/service.js");
const { CAPABILITY_PACK_IDS } = await import("../dist/contracts/index.js");

function hasToolResultInTurn(messages) {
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
      (Array.isArray(msg?.content) && msg.content.some((p) => p?.type === "tool_result")),
  );
}

async function waitUntil(fn, timeoutMs = 20_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const val = await fn();
    if (val) return val;
    await new Promise((r) => setTimeout(r, 60));
  }
  throw new Error("Timed out waiting for dev-ui seed state");
}

const tempDir = await mkdtemp(join(tmpdir(), "mini-grokbot-dev-ui-"));
const dbPath = join(tempDir, "dev-ui.sqlite");
const wsGateway = join(tempDir, "gateway-workspace");
const wsPipeline = join(tempDir, "pipeline-workspace");
const sandboxRoot = join(tempDir, "sandboxes");
const globalMemoryDir = join(tempDir, "global-memory");

await mkdir(join(wsGateway, "src"), { recursive: true });
await mkdir(join(wsPipeline, "src"), { recursive: true });
await mkdir(sandboxRoot, { recursive: true });
await mkdir(globalMemoryDir, { recursive: true });

await writeFile(
  join(wsGateway, "src", "app.mjs"),
  'export const strategy = "baseline";\nexport const answer = 0;\nexport const latencyMs = 120;\n',
  "utf8",
);
await writeFile(
  join(wsGateway, "src", "router.mjs"),
  "export function routeRequest(path) {\n  return { path, cache: false };\n}\n",
  "utf8",
);
await writeFile(
  join(wsGateway, "README.md"),
  "# 核心网关与缓存重构\n\n目标：在严格保持零外部状态漂移的前提下降低热路径 P99 延迟。\n",
  "utf8",
);
await writeFile(
  join(wsGateway, "metrics.csv"),
  "endpoint,p50_ms,p99_ms,hit_ratio\n/api/v1/desk,4,19,0.92\n/api/v1/sessions,6,28,0.87\n",
  "utf8",
);
await writeFile(
  join(wsGateway, "verify-arena.mjs"),
  [
    'import { answer, latencyMs, strategy } from "./src/app.mjs";',
    "if (answer !== 101 && answer !== 202) process.exit(1);",
    'console.log("VERIFY_OK strategy=" + strategy + " p99=" + latencyMs + "ms");',
    "",
  ].join("\n"),
  "utf8",
);
await writeFile(
  join(wsPipeline, "src", "ingest.mjs"),
  "export const batchSize = 250;\nexport const retryLimit = 3;\n",
  "utf8",
);

const BRANCH_A_APP =
  'export const strategy = "lru-two-queue";\nexport const answer = 101;\nexport const latencyMs = 22;\n';
const BRANCH_B_APP =
  'export const strategy = "tinylfu-window";\nexport const answer = 202;\nexport const latencyMs = 13;\nexport const hitRate = 0.97;\n';

const fixture = await startOpenAiFixture(async ({ req, res, body, model }) => {
  const lastUser = extractLastUserText(body);
  const messages = Array.isArray(body?.messages) ? body.messages : [];
  const afterTool = hasToolResultInTurn(messages);

  if (
    lastUser.includes("[[tool:") ||
    lastUser.includes("[[call:") ||
    lastUser.includes("[[reply:")
  ) {
    await handleDirectiveChatCompletion({ req, res, body, model });
    return;
  }

  if (lastUser.includes("SEED_ARENA_COMPARE")) {
    if (lastUser.includes("只读审阅当前工作区")) {
      await sseText(res, "已审阅基线：两路隔离沙箱均需通过 verify-arena 门禁。", { model });
      return;
    }
    if (lastUser.includes("方案A")) {
      if (!afterTool) {
        await sseToolCalls(
          res,
          [
            {
              name: "write_project_file",
              arguments: { path: "src/app.mjs", content: BRANCH_A_APP },
            },
            {
              name: "memory_upsert",
              arguments: {
                summary: "双队列 LRU 在突发扫描流量下扫描污染低",
                detail: "冷热队列分离避免单次全表扫描冲刷核心热点键。",
              },
            },
          ],
          { model },
        );
        return;
      }
      await sseText(res, "方案 A（LRU 双队列）已写入并完成自检，P99 降至 22ms。", {
        reasoning: "对比双队列冷热晋升阈值，确认无锁读取路径安全。",
        model,
      });
      return;
    }
    if (lastUser.includes("方案B")) {
      if (!afterTool) {
        await sseToolCalls(
          res,
          [
            {
              name: "write_project_file",
              arguments: { path: "src/app.mjs", content: BRANCH_B_APP },
            },
          ],
          { model },
        );
        return;
      }
      await sseText(res, "方案 B（TinyLFU 频率草图）已写入并完成自检，P99 降至 13ms。", {
        reasoning: "采用 Count-Min Sketch 频率估算提升高偏斜负载命中率至 97%。",
        model,
      });
      return;
    }
  }

  if (lastUser.includes("SEED_ROUTER_CHECKPOINT")) {
    if (!afterTool) {
      await sseToolCalls(
        res,
        [
          { name: "read_project_file", arguments: { path: "src/router.mjs" } },
          {
            name: "write_project_file",
            arguments: {
              path: "src/router.mjs",
              content:
                'export function routeRequest(path) {\n  const cacheable = path.startsWith("/api/v1/desk");\n  return { path, cache: cacheable, ttlMs: cacheable ? 1500 : 0 };\n}\n',
            },
          },
          {
            name: "memory_upsert",
            arguments: {
              summary: "只读快照查询路由开启 1.5s 短窗口幂等缓存",
              detail: "写操作到达时通过事件游标递增立即失效。",
            },
          },
        ],
        { model },
      );
      return;
    }
    await sseText(
      res,
      "已完成 src/router.mjs 路由幂等缓存改造并生成存档点快照，可在下方直接回退或分叉探索。",
      {
        reasoning: "先读取原始 router.mjs 结构，再注入只读端点 TTL 标记并沉淀阶段经验。",
        model,
      },
    );
    return;
  }

  if (isSecretaryRequest(body)) {
    await sseText(
      res,
      `收到指令：「${lastUser.slice(0, 60)}」。本地回环假模型已就绪（零付费 API 调用），你可以直接切换左侧同事、在下方选择双方案赛马预设、查看右侧文件因果溯源，或点击存档点测试回退与分叉。`,
      {
        reasoning: "核对当前项目上下文与活跃工作流状态，无需越权读写工作区文件，直接给出清晰简报。",
        model,
      },
    );
    return;
  }

  await sseText(res, `驻场同事已处理：「${lastUser.slice(0, 60)}」（本地全密封回环响应）。`, {
    reasoning: "在绑定项目目录与能力包边界内完成评估。",
    model,
  });
});

{
  const seed = createService({
    dbPath,
    accessToken,
    env: {
      ...fixture.env,
      DESK_SANDBOX_ROOT: sandboxRoot,
      DESK_GLOBAL_MEMORY_DIR: globalMemoryDir,
      DESK_DISABLE_SCHEDULE_RUNNER: "1",
      DESK_DISABLE_WATCHDOG: "1",
    },
  });
  try {
    seed.desk.store.transaction(() => {
      seed.desk.store.ensureSecretarySession();
      seed.desk.store.createTopic({
        id: "topic-gateway",
        title: "核心网关与缓存重构",
        workspacePath: wsGateway,
        capabilityPackIds: [...CAPABILITY_PACK_IDS],
        autoDispatch: true,
        memoryDoc: "网关热路径缓存策略演进与零漂移快照验证。",
      });
      seed.desk.store.createTopic({
        id: "topic-pipeline",
        title: "数据管线治理",
        workspacePath: wsPipeline,
        capabilityPackIds: [...CAPABILITY_PACK_IDS],
        autoDispatch: false,
        memoryDoc: "增量入库批处理吞吐调优与异常恢复。",
      });

      const unreadWorker = seed.desk.store.createWorkerSession({
        id: "worker-security-audit",
        topicId: "topic-gateway",
        name: "安全边界巡检同事",
        sessionKind: "coworker",
        agentType: "reviewer",
        parentThreadId: "secretary",
        workerState: "done",
      });
      const r1 = seed.desk.store.startRun({
        threadId: unreadWorker.id,
        submissionId: "seed-unread-1",
        ownerKind: "secretary",
        senderKind: "secretary",
        userText: "核查所有外部路径入参是否经过沙箱目录逃逸校验",
      });
      seed.desk.store.completeRun({
        threadId: unreadWorker.id,
        runId: r1.runId,
        senderKind: "coworker",
        thinkingText: "逐一核对路径规范化与符号链接逃逸拦截分支。",
        replyText:
          "已完成路径边界核查，未发现目录穿越风险（切入本会话后左栏未读蓝点将自动静默消除，无强制审批卡）。",
      });
      seed.desk.store.createAttentionItem({
        type: "READY_FOR_REVIEW",
        topicId: "topic-gateway",
        workerSessionId: unreadWorker.id,
        payload: { status: "done", summary: "路径逃逸静态审计已完成" },
      });

      const askWorker = seed.desk.store.createWorkerSession({
        id: "worker-pipeline-ask",
        topicId: "topic-pipeline",
        name: "批处理调优同事",
        sessionKind: "coworker",
        agentType: "worker",
        parentThreadId: "secretary",
        workerState: "waiting_user",
      });
      const r2 = seed.desk.store.startRun({
        threadId: askWorker.id,
        submissionId: "seed-ask-1",
        ownerKind: "secretary",
        senderKind: "secretary",
        userText: "重构死信队列重试退避策略",
      });
      seed.desk.store.completeRun({
        threadId: askWorker.id,
        runId: r2.runId,
        senderKind: "coworker",
        thinkingText: "评估指数退避抖动窗口与本地持久化队列存储格式。",
        replyText:
          "死信队列存储介质存在两种落地方案，请拍板（可点选卡片，也可直接在底部输入框打字按回车自动答复收起）。",
      });
      seed.desk.store.createAttentionItem({
        type: "NEED_DECISION",
        topicId: "topic-pipeline",
        workerSessionId: askWorker.id,
        payload: {
          kind: "user_decision",
          status: "waiting_user",
          needs_user_input: "死信重试队列采用哪种本地持久化方式？",
          options: [
            "复用现有 SQLite STRICT 事务表（零额外部署依赖）",
            "独立追加写 JSONL 分段日志（顺序吞吐更高）",
          ],
          summary: "死信重试队列持久化介质二选一",
        },
      });
      seed.desk.store.createAttentionItem({
        type: "STALLED_OR_ERROR",
        topicId: "topic-pipeline",
        workerSessionId: askWorker.id,
        payload: {
          status: "stalled",
          summary: "上游采样数据源连接超时（503），可一键重试或忽略",
        },
      });
    });
  } finally {
    seed.close();
  }
}

const desiredPort = Number(process.env.PORT ?? 0);
const backend = await startChild(
  dbPath,
  accessToken,
  {
    ...fixture.env,
    DESK_SANDBOX_ROOT: sandboxRoot,
    DESK_GLOBAL_MEMORY_DIR: globalMemoryDir,
  },
  { port: desiredPort },
);

const authHeaders = {
  authorization: `Bearer ${accessToken}`,
  "content-type": "application/json",
};

async function apiPost(path, body) {
  const res = await fetch(`${backend.origin}${path}`, {
    method: "POST",
    headers: authHeaders,
    body: JSON.stringify(body),
  });
  assert(res.ok, `Seed POST ${path} failed with ${res.status}`);
  return res.json();
}

await apiPost("/api/v1/desk/memory", {
  action: "create",
  scope: "global",
  kind: "rule",
  summary: "严禁在生产源码引入任何假数据分支或第三方重型 UI 组件库",
  detail: "所有跨层契约统一走 src/contracts 单一事实源，回退存档点时永久保留人类硬规矩。",
});
await apiPost("/api/v1/desk/memory", {
  action: "create",
  scope: "topic",
  topicId: "topic-gateway",
  kind: "rule",
  summary: "网关缓存变更必须附带 verify-arena 门禁实测数据",
  detail: "未通过实测校验的候选分支不得合入主工作区。",
});

const routerWorker = await apiPost("/api/v1/desk/sessions", {
  topicId: "topic-gateway",
  name: "路由缓存实作同事",
  agentType: "worker",
});
await apiPost(`/api/v1/desk/sessions/${encodeURIComponent(routerWorker.id)}/messages`, {
  submissionId: "seed-router-cp-turn",
  text: "SEED_ROUTER_CHECKPOINT 请为只读查询路由补充短窗口幂等缓存标记并记录经验",
});

await apiPost("/api/v1/desk/schedules", {
  action: "create",
  topicId: "topic-gateway",
  kind: "recurring",
  cronExpr: "0 9 * * *",
  taskPrompt: "巡检网关 P99 延迟指标漂移与快照孤儿清理情况",
});

const wfStarted = await apiPost("/api/v1/desk/actions", {
  action: "dispatch_workflow",
  topicId: "topic-gateway",
  presetId: "arena-compare",
  title: "网关热点缓存策略双沙箱赛马",
  prompt: "SEED_ARENA_COMPARE 对比 LRU 双队列（方案A）与 TinyLFU 频率草图（方案B）的延迟与命中率",
  verifyCommand: "node verify-arena.mjs",
});

await waitUntil(async () => {
  const res = await fetch(`${backend.origin}/api/v1/desk/projects/topic-gateway?view=workflows`, {
    headers: { authorization: `Bearer ${accessToken}` },
  });
  if (!res.ok) return false;
  const data = await res.json();
  const run = data.workflowRuns?.find((w) => w.id === wfStarted.workflowRun.id);
  return run?.status === "waiting_human" ? run : false;
});

const backendPort = new URL(backend.origin).port;
const viteBin = join(rootDir, "node_modules", "vite", "bin", "vite.js");
const vitePort = process.env.VITE_PORT?.trim() || "5173";

const viteProc = spawn(process.execPath, [viteBin, "--host", "127.0.0.1", "--port", vitePort], {
  cwd: rootDir,
  env: { ...process.env, PORT: backendPort },
  stdio: ["ignore", "pipe", "pipe"],
});

let viteOrigin = "";
await new Promise((resolveReady, rejectReady) => {
  const timer = setTimeout(
    () => rejectReady(new Error("Vite HMR server startup timeout")),
    15_000,
  ).unref();
  viteProc.stdout.setEncoding("utf8").on("data", (chunk) => {
    if (!smokeMode) process.stdout.write(chunk);
    const cleaned = stripVTControlCharacters(chunk);
    const m = /(http:\/\/127\.0\.0\.1:\d+)/.exec(cleaned);
    if (m && !viteOrigin) {
      viteOrigin = m[1];
      clearTimeout(timer);
      resolveReady();
    }
  });
  viteProc.stderr.setEncoding("utf8").on("data", (chunk) => {
    if (!smokeMode) process.stderr.write(chunk);
  });
  viteProc.once("exit", (code) => {
    if (!viteOrigin) {
      clearTimeout(timer);
      rejectReady(new Error(`Vite exited early with code ${code}`));
    }
  });
});

const launchUrl = `${viteOrigin}/#token=${encodeURIComponent(accessToken)}`;

async function cleanup() {
  if (viteProc.exitCode === null) viteProc.kill("SIGTERM");
  await stopChild(backend.child).catch(() => {});
  await fixture.close().catch(() => {});
  await rm(tempDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 60 }).catch(
    () => {},
  );
}

if (smokeMode) {
  try {
    const htmlRes = await fetch(`${viteOrigin}/`);
    assert.equal(htmlRes.status, 200);
    const html = await htmlRes.text();
    assert(html.includes('<div id="root"></div>'), "Vite index.html served");

    const proxiedDesk = await fetch(`${viteOrigin}/api/v1/desk`, {
      headers: { authorization: `Bearer ${accessToken}` },
    });
    assert.equal(proxiedDesk.status, 200);
    const deskSnap = await proxiedDesk.json();
    assert.equal(deskSnap.topics.length, 2, "2 seeded projects available through Vite proxy");
    assert(
      deskSnap.topics[0].workflowRuns.some((w) => w.status === "waiting_human"),
      "waiting_human arena-compare workflow seeded",
    );
    console.log(
      `[dev:ui --smoke] OK · Vite=${viteOrigin} · Backend=${backend.origin} · 0 paid API calls`,
    );
  } finally {
    await cleanup();
  }
  process.exit(0);
}

console.log("");
console.log("==================================================================");
console.log(" Mini-Grokbot Hermetic UI HMR Sandbox (Zero Paid LLM API)");
console.log(`  HMR Desk URL : ${launchUrl}`);
console.log(`  Backend API  : ${backend.origin} (SQLite: ${dbPath})`);
console.log(`  Loopback LLM : ${fixture.origin} (model: ${fixture.model})`);
console.log("  Pre-seeded   : 2 projects, 2-branch waiting_human workflow diff,");
console.log("                 checkpoint #1 rewind/fork, provenance, 3 memory");
console.log("                 kinds, unread dot auto-clear, NEED_DECISION & retry");
console.log("==================================================================");
console.log("");

let shuttingDown = false;
const handleSignal = async () => {
  if (shuttingDown) return;
  shuttingDown = true;
  await cleanup();
  process.exit(0);
};
process.once("SIGINT", () => void handleSignal());
process.once("SIGTERM", () => void handleSignal());
