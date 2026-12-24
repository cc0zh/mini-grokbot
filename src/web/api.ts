import type {
  Message,
  MessageAttachmentRef,
  RewindMode,
  Run,
  RunPolicy,
  Schedule,
  ScheduleKind,
  SseEvent,
  Thread,
  Topic,
} from "../shared/protocol.js";

export interface MemoryResponse {
  globalRules: string;
  workspaceRules: string;
  globalMemory: string;
  workspaceMemory: string;
  fingerprint: string;
}

export interface ModelInfo {
  model: string;
  contextWindow: number;
  maxTokens: number;
  reasoningEffort?: string | null;
  supportsVision: boolean;
}

export interface FileReadResponse {
  path: string;
  content: string;
  sizeBytes?: number;
  binary?: boolean;
  tooLarge?: boolean;
}

export interface DiffResponse {
  diff: string;
  stats: { files: number; insertions: number; deletions: number };
  changedFiles: string[];
}

export interface CheckpointEntry {
  messageId: number;
  threadId: string;
  checkpointRef: string;
  createdAt: number;
  preview: string;
}

export interface BootstrapState {
  topics: Topic[];
  threads: Thread[];
  schedules: Schedule[];
  activeRuns: Run[];
  globalMemory: MemoryResponse;
  modelInfo?: ModelInfo;
  defaultThreadId?: string | null;
  protectedThreadIds?: string[];
}

export interface SkillEntry {
  name: string;
  description: string;
  layer: string;
}

const SSE_EVENT_TYPES_MAP = {
  "topic.upsert": true,
  "topic.deleted": true,
  "thread.upsert": true,
  "thread.deleted": true,
  "run.upsert": true,
  "run.delta": true,
  "run.delta.reset": true,
  "run.tool": true,
  "message.upsert": true,
  "messages.rewound": true,
  "decision.upsert": true,
  "schedule.upsert": true,
  "schedule.deleted": true,
} satisfies Record<SseEvent["type"], true>;

export const ALL_SSE_EVENT_TYPES = Object.keys(SSE_EVENT_TYPES_MAP) as SseEvent["type"][];

export function createApiClient(token: string, fetchImpl: typeof fetch = fetch) {
  const headers = {
    Authorization: `Bearer ${token}`,
    "Content-Type": "application/json",
  };

  async function req<T>(url: string, init?: RequestInit): Promise<T> {
    const res = await fetchImpl(url, {
      ...init,
      headers: {
        ...headers,
        ...(init?.headers ?? {}),
      },
    });
    if (!res.ok) {
      const body = await res.json().catch(() => ({}));
      throw new Error((body as { error?: string }).error ?? `HTTP ${res.status}`);
    }
    return (await res.json()) as T;
  }

  return {
    getState: () => req<BootstrapState>("/api/state"),
    createTopic: (title: string, workspacePath?: string) =>
      req<{ topic: Topic; thread: Thread }>("/api/topics", {
        method: "POST",
        body: JSON.stringify({ title, ...(workspacePath ? { workspacePath } : {}) }),
      }),
    renameTopic: (topicId: string, title: string) =>
      req<{ topic: Topic }>(`/api/topics/${encodeURIComponent(topicId)}`, {
        method: "PATCH",
        body: JSON.stringify({ title }),
      }),
    deleteTopic: (topicId: string) =>
      req<{ ok: boolean }>(`/api/topics/${encodeURIComponent(topicId)}`, {
        method: "DELETE",
      }),
    createThread: (title: string, topicId: string | null) =>
      req<{ thread: Thread }>("/api/threads", {
        method: "POST",
        body: JSON.stringify({ title, topicId }),
      }),
    renameThread: (threadId: string, title: string) =>
      req<{ thread: Thread }>(`/api/threads/${encodeURIComponent(threadId)}`, {
        method: "PATCH",
        body: JSON.stringify({ title }),
      }),
    deleteThread: (threadId: string) =>
      req<{ ok: boolean }>(`/api/threads/${encodeURIComponent(threadId)}`, {
        method: "DELETE",
      }),
    getMessages: (threadId: string) =>
      req<{ messages: Message[]; runs: Run[] }>(
        `/api/threads/${encodeURIComponent(threadId)}/messages`,
      ),
    sendMessage: (
      threadId: string,
      text: string,
      policy?: RunPolicy,
      attachments?: MessageAttachmentRef[],
    ) =>
      req<{ run: Run; replyText: string | null }>(
        `/api/threads/${encodeURIComponent(threadId)}/messages`,
        {
          method: "POST",
          body: JSON.stringify({
            text,
            ...(policy ? { policy } : {}),
            ...(attachments && attachments.length > 0 ? { attachments } : {}),
          }),
        },
      ),
    stopThread: (threadId: string) =>
      req<{ ok: boolean }>(`/api/threads/${encodeURIComponent(threadId)}/stop`, { method: "POST" }),
    resetThread: (threadId: string) =>
      req<{ ok: boolean }>(`/api/threads/${encodeURIComponent(threadId)}/reset`, {
        method: "POST",
      }),
    rewindThread: (threadId: string, messageId: number, mode: RewindMode) =>
      req<{ ok: boolean }>(`/api/threads/${encodeURIComponent(threadId)}/rewind`, {
        method: "POST",
        body: JSON.stringify({ messageId, mode }),
      }),
    resolveDecision: (runId: string, payload: { optionId?: string; text?: string }) =>
      req<{ ok: boolean; run: Run }>(`/api/runs/${encodeURIComponent(runId)}/decision`, {
        method: "POST",
        body: JSON.stringify(payload),
      }),
    listFiles: (topicId: string) =>
      req<{ files: string[] }>(`/api/topics/${encodeURIComponent(topicId)}/files`),
    readFile: (topicId: string, relPath: string) =>
      req<FileReadResponse>(
        `/api/topics/${encodeURIComponent(topicId)}/file?path=${encodeURIComponent(relPath)}`,
      ),
    getTopicDiff: (topicId: string, baseRef?: string) =>
      req<DiffResponse>(
        baseRef
          ? `/api/topics/${encodeURIComponent(topicId)}/diff?baseRef=${encodeURIComponent(baseRef)}`
          : `/api/topics/${encodeURIComponent(topicId)}/diff`,
      ),
    listTopicCheckpoints: (topicId: string) =>
      req<{ checkpoints: CheckpointEntry[] }>(
        `/api/topics/${encodeURIComponent(topicId)}/checkpoints`,
      ),
    getMemory: (topicId: string) =>
      req<MemoryResponse>(`/api/topics/${encodeURIComponent(topicId)}/memory`),
    saveRules: (topicId: string, scope: "workspace" | "global", content: string) =>
      req<MemoryResponse>(`/api/topics/${encodeURIComponent(topicId)}/rules`, {
        method: "PUT",
        body: JSON.stringify({ scope, content }),
      }),
    saveMemory: (topicId: string, scope: "workspace" | "global", content: string) =>
      req<MemoryResponse>(`/api/topics/${encodeURIComponent(topicId)}/memory`, {
        method: "PUT",
        body: JSON.stringify({ scope, content }),
      }),
    listSkills: (topicId?: string | null) =>
      req<{ skills: SkillEntry[] }>(
        topicId ? `/api/skills?topicId=${encodeURIComponent(topicId)}` : "/api/skills",
      ),
    createSchedule: (payload: {
      topicId: string;
      title: string;
      prompt: string;
      kind: ScheduleKind;
      intervalMs?: number;
      cronExpr?: string;
      nextRunAt?: number;
      onlyOnWorkspaceChange?: boolean;
    }) =>
      req<{ schedule: Schedule }>("/api/schedules", {
        method: "POST",
        body: JSON.stringify(payload),
      }),
    updateSchedule: (
      id: string,
      patch: {
        enabled?: boolean;
        title?: string;
        prompt?: string;
        kind?: ScheduleKind;
        intervalMs?: number;
        cronExpr?: string;
        nextRunAt?: number;
        onlyOnWorkspaceChange?: boolean;
      },
    ) =>
      req<{ schedule: Schedule }>(`/api/schedules/${encodeURIComponent(id)}`, {
        method: "PATCH",
        body: JSON.stringify(patch),
      }),
    deleteSchedule: (id: string) =>
      req<{ ok: boolean }>(`/api/schedules/${encodeURIComponent(id)}`, { method: "DELETE" }),
    runScheduleNow: (id: string) =>
      req<{ triggered: boolean }>(`/api/schedules/${encodeURIComponent(id)}/run`, {
        method: "POST",
      }),
    uploadAttachment: async (topicId: string, file: File) => {
      const form = new FormData();
      form.append("file", file);
      const res = await fetchImpl(`/api/topics/${encodeURIComponent(topicId)}/attachments`, {
        method: "POST",
        headers: { Authorization: `Bearer ${token}` },
        body: form,
      });
      if (!res.ok) {
        const body = await res.json().catch(() => ({}));
        throw new Error(
          (body as { message?: string; error?: string }).message ??
            (body as { error?: string }).error ??
            `Upload failed (${res.status})`,
        );
      }
      return (await res.json()) as { attachment: MessageAttachmentRef };
    },
    subscribeEvents: (
      onEvent: (event: SseEvent) => void,
      onReconnect?: () => void,
    ): (() => void) => {
      const source = new EventSource(`/api/events?token=${encodeURIComponent(token)}`);
      let openedOnce = false;
      source.onopen = () => {
        if (openedOnce) {
          onReconnect?.();
        }
        openedOnce = true;
      };
      for (const type of ALL_SSE_EVENT_TYPES) {
        source.addEventListener(type, (ev) => {
          try {
            onEvent(JSON.parse((ev as MessageEvent<string>).data) as SseEvent);
          } catch {
            // ignore malformed event
          }
        });
      }
      return () => source.close();
    },
  };
}

export type ApiClient = ReturnType<typeof createApiClient>;
