import type {
  CapabilityPackId,
  DeskBlockedToolAttempt,
  DeskCreateMemoryBody,
  DeskCreateScheduleBody,
  DeskOpenMemoryMirrorBody,
  DeskSendMessageBody,
  DeskSessionSnapshot,
  DeskUpdateMemoryBody,
} from "../../contracts/index.js";
import type { LiveThreadStream } from "../desk/meta.js";
import { ApiError, type createDeskApi } from "../desk-api.js";

export type DeskApiClient = ReturnType<typeof createDeskApi>;

export interface CreateTopicPayload {
  title: string;
  memoryDoc: string;
  capabilityPackIds: CapabilityPackId[];
  autoDispatch?: boolean;
  workspacePath?: string | null;
  stages?: string[];
}

export function formatBlockedToolHint(attempts: readonly DeskBlockedToolAttempt[]): string {
  return `安全闸门已拦截越权工具：${attempts.map((b) => `${b.toolName} (${b.code})`).join("，")}`;
}

export function formatSendMessageError(error: unknown): string {
  if (error instanceof ApiError) {
    return error.code === "worker_human_taken_over"
      ? "执行助手正处于直接接管中，秘书自动派发已退避。"
      : `操作被拒绝：${error.code}`;
  }
  return "发送失败，请重试。";
}

export function buildSendMessageRequest(params: {
  targetThreadId: string;
  text: string;
  selectedTopicId: string;
  session: DeskSessionSnapshot | null;
  liveStream: LiveThreadStream | undefined;
}): DeskSendMessageBody {
  const { targetThreadId, text, selectedTopicId, session, liveStream } = params;
  const isWorkerTarget =
    session?.session.id === targetThreadId && session.session.sessionKind === "worker";
  const isWorkerRunning =
    isWorkerTarget &&
    (session.session.workerState === "running" || Boolean(liveStream?.isStreaming));
  return {
    submissionId: crypto.randomUUID(),
    text,
    ...(isWorkerRunning ? { mode: "steer" as const } : {}),
    ...(!isWorkerTarget && selectedTopicId ? { topicId: selectedTopicId } : {}),
  };
}

export function createDeskCrudActions(deps: {
  api: DeskApiClient;
  withReload: <T>(fn: () => Promise<T>) => Promise<T>;
  withMemoryRefresh: <T>(fn: () => Promise<T>) => Promise<T>;
  onRewound: () => void;
}) {
  const { api, withReload, withMemoryRefresh, onRewound } = deps;
  const updateMemoryItem = (memoryId: string, body: DeskUpdateMemoryBody) =>
    withMemoryRefresh(() => api.updateMemory(memoryId, body));

  return {
    rewindCheckpoint: (
      checkpointId: string,
      options?: Parameters<typeof api.rewindCheckpoint>[1],
    ) =>
      withReload(async () => {
        const res = await api.rewindCheckpoint(checkpointId, options);
        onRewound();
        return res;
      }),
    createSchedule: (body: DeskCreateScheduleBody) => withReload(() => api.createSchedule(body)),
    updateSchedule: (scheduleId: string, action: "pause" | "resume") =>
      withReload(() => api.updateSchedule(scheduleId, { action })),
    deleteSchedule: (scheduleId: string) => withReload(() => api.deleteSchedule(scheduleId)),
    runScheduleNow: (scheduleId: string) => withReload(() => api.runScheduleNow(scheduleId)),
    createMemoryItem: (body: DeskCreateMemoryBody) =>
      withMemoryRefresh(() => api.createMemory(body)),
    updateMemoryItem,
    pinMemoryAsRule: (memoryId: string) => updateMemoryItem(memoryId, { pinAsRule: true }),
    deleteMemoryItem: (memoryId: string) => withMemoryRefresh(() => api.deleteMemory(memoryId)),
    openMemoryMirror: (body: DeskOpenMemoryMirrorBody) => api.openMemoryMirror(body),
  };
}
