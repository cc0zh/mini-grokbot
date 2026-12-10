import type { DatabaseSync } from "node:sqlite";
import type {
  Bot,
  CreateTopicBody,
  DeskAgentRunner,
  DeskQueuedUpdate,
  DeskSseEventName,
  DeskTopicView,
  DeskUpdateReason,
} from "../contracts/index.js";
import type { CommandDeskStore } from "../state/command-desk.js";
import type { DeskEventBus, DeskSseDataMap } from "./desk-events.js";
import type { LiveHandleRegistry } from "./live-handles.js";
import type { RunWatchdogLimits } from "./run-watchdog.js";

export const MAX_CALLBACK_AUTO_RETRIES = 1;
export const DESK_SECRETARY_BOT_ID = "desk-secretary";
export const DESK_WORKER_BOT_ID = "desk-worker";

export const DESK_SYSTEM_BOTS: readonly Bot[] = [
  {
    id: DESK_SECRETARY_BOT_ID,
    name: "DeskSecretary",
    color: "blue",
    roleSummary: "全局秘书：拆活、派发/叫停 Worker、读取结构化回执，绝不直接干活。",
    instructions:
      "你是个人 AI 指挥台的唯一全局秘书。只能使用 create_topic、dispatch_worker、stop_worker、get_worker_receipt、manage_schedule、list_topics、memory_search、memory_upsert。严禁直接搜索、读网页、调用 memory_read 或操作本地文件/脚本。",
    allowedTools: [],
  },
  {
    id: DESK_WORKER_BOT_ID,
    name: "DeskWorker",
    color: "teal",
    roleSummary: "主题 Worker：在隔离 Topic 内调用挂载的能力包执行任务并回报结构化结论。",
    instructions:
      "你是独立主题 Worker。只能在当前 Topic 内读取资料、联网调研并产出结构化结论，绝不跨 Topic 访问。",
    allowedTools: ["memory_upsert"],
  },
];

export function parsePositiveIntEnv(value: string | undefined): number | undefined {
  if (!value) return undefined;
  const parsed = Number.parseInt(value.trim(), 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : undefined;
}

export interface DeskCallbackState {
  activeDrain: Promise<void> | null;
  activeController: AbortController | null;
  activeBatch: DeskQueuedUpdate[];
  scheduled: boolean;
}

export interface DeskRuntimeContext {
  readonly db: DatabaseSync;
  readonly store: CommandDeskStore;
  readonly runner: DeskAgentRunner;
  readonly events: DeskEventBus;
  readonly env: NodeJS.ProcessEnv;
  readonly globalMemoryDir: string | null;
  readonly defaultWorkspacesDir: string | null;
  createTopic(input: CreateTopicBody): DeskTopicView;
  readonly liveHandles: LiveHandleRegistry;
  readonly callbackState: DeskCallbackState;
  isClosed(): boolean;
  readWatchdogLimits(): RunWatchdogLimits | undefined;
  touchTopicFocusLease(topicId: string, nowMs?: number): number;
  ensureSystemBots(): void;
  emitUpdate(
    reason: DeskUpdateReason,
    refs?: {
      topicId?: string | null;
      threadId?: string | null;
      workerSessionId?: string | null;
      attentionItemId?: string | null;
    },
  ): void;
  emitStreamEvent<Name extends DeskSseEventName>(event: Name, data: DeskSseDataMap[Name]): void;
  enqueueDeskUpdate(dedupKey: string, update: DeskQueuedUpdate): void;
  scheduleCallbackDrain(): void;
  preemptCallbackDrain(): void;
  runGuarded(label: string, fn: () => Promise<unknown>): void;
  runWorkerInBackground(workerSessionId: string, task: string): Promise<void>;
}
