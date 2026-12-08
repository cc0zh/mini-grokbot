import {
  type CreateTopicBody,
  type DeskCreateMemoryBody,
  type DeskCreateScheduleBody,
  type DeskCreateSessionBody,
  type DeskHandoffSessionBody,
  type DeskOpenMemoryMirrorBody,
  type DeskResolveAttentionDecision,
  type DeskRunScheduleBody,
  type DeskSendMessageBody,
  type DeskSseEvent,
  type DeskUpdateMemoryBody,
  type DeskUpdateScheduleBody,
  type DeskUpdateTaskMetaBody,
  deskSseEvents,
  httpEndpoints,
  type MemoryKind,
  type MemoryScope,
  type MemoryStatus,
  type UpdateTopicBody,
} from "../contracts/index.js";

export class RequestError extends Error {
  constructor(readonly status: number) {
    super(`HTTP ${status}`);
  }
}

export class ApiError extends RequestError {
  constructor(
    status: number,
    readonly code: string,
  ) {
    super(status);
  }
}

export function createDeskApi(request: typeof fetch, accessToken?: string) {
  const {
    deskSnapshot,
    createTopic,
    updateTopic,
    deskSession,
    deskSendMessage,
    deskResolveAttention,
    deskHandBackWorker,
    deskStopWorker,
    deskListSchedules,
    deskCreateSchedule,
    deskUpdateSchedule,
    deskDeleteSchedule,
    deskRunScheduleNow,
    deskCreateSession,
    deskHandoffSession,
    deskWorkspaceTree,
    deskWorkspaceFile,
    deskWorkspaceOpen,
    deskListCheckpoints,
    deskExplainFile,
    deskRewindCheckpoint,
    deskStageLoopView,
    deskUpdateTaskMeta,
    deskListMemory,
    deskCreateMemory,
    deskUpdateMemory,
    deskDeleteMemory,
    deskOpenMemoryMirror,
    deskEvents,
  } = httpEndpoints;

  async function call<T>(
    method: string,
    path: string,
    body?: unknown,
    errorSchemas?: Record<
      number,
      { safeParse: (v: unknown) => { success: boolean; data?: unknown } }
    >,
  ): Promise<T> {
    const headers = new Headers();
    if (accessToken) headers.set("Authorization", `Bearer ${accessToken}`);
    if (body !== undefined) headers.set("Content-Type", "application/json");
    const response = await request(path, {
      method,
      headers,
      body: body === undefined ? null : JSON.stringify(body),
      signal: AbortSignal.timeout(30_000),
      cache: "no-store",
    });
    const data: unknown = await response.json().catch(() => null);
    if (!response.ok) {
      const schema = errorSchemas?.[response.status];
      const parsed = schema?.safeParse(data);
      const errObj =
        parsed?.success && parsed.data && typeof parsed.data === "object" && "error" in parsed.data
          ? (parsed.data as { error?: { code?: unknown } }).error
          : undefined;
      if (typeof errObj?.code === "string") {
        throw new ApiError(response.status, errObj.code);
      }
      throw new RequestError(response.status);
    }
    return data as T;
  }

  return {
    async getDeskSnapshot() {
      const data = await call(deskSnapshot.method, deskSnapshot.path, undefined, deskSnapshot.json);
      return deskSnapshot.json[200].parse(data);
    },

    async createTopic(body: CreateTopicBody) {
      const validBody = createTopic.request.body.parse(body);
      const data = await call(createTopic.method, createTopic.path, validBody, createTopic.json);
      return createTopic.json[201].parse(data);
    },

    async updateTopic(topicId: string, body: UpdateTopicBody) {
      const validBody = updateTopic.request.body.parse(body);
      const data = await call(
        updateTopic.method,
        updateTopic.path.replace(":topicId", encodeURIComponent(topicId)),
        validBody,
        updateTopic.json,
      );
      return updateTopic.json[200].parse(data);
    },

    async getSessionSnapshot(threadId: string) {
      const data = await call(
        deskSession.method,
        deskSession.path.replace(":threadId", encodeURIComponent(threadId)),
        undefined,
        deskSession.json,
      );
      return deskSession.json[200].parse(data);
    },

    async sendMessage(threadId: string, body: DeskSendMessageBody) {
      const validBody = deskSendMessage.request.body.parse(body);
      const data = await call(
        deskSendMessage.method,
        deskSendMessage.path.replace(":threadId", encodeURIComponent(threadId)),
        validBody,
        deskSendMessage.json,
      );
      return deskSendMessage.json[200].parse(data);
    },

    async resolveAttention(
      attentionId: string,
      decision: DeskResolveAttentionDecision,
      note?: string,
    ) {
      const validBody = deskResolveAttention.request.body.parse({
        decision,
        ...(note?.trim() ? { note: note.trim() } : {}),
      });
      const data = await call(
        deskResolveAttention.method,
        deskResolveAttention.path.replace(":attentionId", encodeURIComponent(attentionId)),
        validBody,
        deskResolveAttention.json,
      );
      return deskResolveAttention.json[200].parse(data);
    },

    async handBackWorker(workerId: string) {
      const data = await call(
        deskHandBackWorker.method,
        deskHandBackWorker.path.replace(":workerId", encodeURIComponent(workerId)),
        undefined,
        deskHandBackWorker.json,
      );
      return deskHandBackWorker.json[200].parse(data);
    },

    async stopWorker(workerId: string) {
      const data = await call(
        deskStopWorker.method,
        deskStopWorker.path.replace(":workerId", encodeURIComponent(workerId)),
        undefined,
        deskStopWorker.json,
      );
      return deskStopWorker.json[200].parse(data);
    },

    async listSchedules(topicId?: string) {
      const qs = topicId ? `?topicId=${encodeURIComponent(topicId)}` : "";
      const data = await call(
        deskListSchedules.method,
        `${deskListSchedules.path}${qs}`,
        undefined,
        deskListSchedules.json,
      );
      return deskListSchedules.json[200].parse(data);
    },

    async createSchedule(body: DeskCreateScheduleBody) {
      const validBody = deskCreateSchedule.request.body.parse(body);
      const data = await call(
        deskCreateSchedule.method,
        deskCreateSchedule.path,
        validBody,
        deskCreateSchedule.json,
      );
      return deskCreateSchedule.json[201].parse(data);
    },

    async updateSchedule(scheduleId: string, body: DeskUpdateScheduleBody) {
      const validBody = deskUpdateSchedule.request.body.parse(body);
      const data = await call(
        deskUpdateSchedule.method,
        deskUpdateSchedule.path.replace(":scheduleId", encodeURIComponent(scheduleId)),
        validBody,
        deskUpdateSchedule.json,
      );
      return deskUpdateSchedule.json[200].parse(data);
    },

    async deleteSchedule(scheduleId: string) {
      const data = await call(
        deskDeleteSchedule.method,
        deskDeleteSchedule.path.replace(":scheduleId", encodeURIComponent(scheduleId)),
        undefined,
        deskDeleteSchedule.json,
      );
      return deskDeleteSchedule.json[200].parse(data);
    },

    async runScheduleNow(scheduleId: string, body: DeskRunScheduleBody = {}) {
      const validBody = deskRunScheduleNow.request.body.parse(body);
      const data = await call(
        deskRunScheduleNow.method,
        deskRunScheduleNow.path.replace(":scheduleId", encodeURIComponent(scheduleId)),
        validBody,
        deskRunScheduleNow.json,
      );
      return deskRunScheduleNow.json[200].parse(data);
    },

    async createStandaloneSession(body: DeskCreateSessionBody = {}) {
      const validBody = deskCreateSession.request.body.parse(body);
      const data = await call(
        deskCreateSession.method,
        deskCreateSession.path,
        validBody,
        deskCreateSession.json,
      );
      return deskCreateSession.json[201].parse(data);
    },

    async handoffSession(threadId: string, body: DeskHandoffSessionBody = {}) {
      const validBody = deskHandoffSession.request.body.parse(body);
      const data = await call(
        deskHandoffSession.method,
        deskHandoffSession.path.replace(":threadId", encodeURIComponent(threadId)),
        validBody,
        deskHandoffSession.json,
      );
      return deskHandoffSession.json[200].parse(data);
    },

    async getWorkspaceTree(topicId: string) {
      const data = await call(
        deskWorkspaceTree.method,
        deskWorkspaceTree.path.replace(":topicId", encodeURIComponent(topicId)),
        undefined,
        deskWorkspaceTree.json,
      );
      return deskWorkspaceTree.json[200].parse(data);
    },

    async getWorkspaceFile(topicId: string, relPath: string) {
      const base = deskWorkspaceFile.path.replace(":topicId", encodeURIComponent(topicId));
      const data = await call(
        deskWorkspaceFile.method,
        `${base}?path=${encodeURIComponent(relPath)}`,
        undefined,
        deskWorkspaceFile.json,
      );
      return deskWorkspaceFile.json[200].parse(data);
    },

    async fetchWorkspaceRaw(rawUrl: string): Promise<Response> {
      const headers = new Headers();
      if (accessToken) headers.set("Authorization", `Bearer ${accessToken}`);
      const res = await request(rawUrl, {
        method: "GET",
        headers,
        signal: AbortSignal.timeout(30_000),
        cache: "no-store",
      });
      if (!res.ok) throw new RequestError(res.status);
      return res;
    },

    async openWorkspaceFile(topicId: string, relPath: string) {
      const validBody = deskWorkspaceOpen.request.body.parse({ path: relPath });
      const data = await call(
        deskWorkspaceOpen.method,
        deskWorkspaceOpen.path.replace(":topicId", encodeURIComponent(topicId)),
        validBody,
        deskWorkspaceOpen.json,
      );
      return deskWorkspaceOpen.json[200].parse(data);
    },

    async listCheckpoints(topicId: string) {
      const data = await call(
        deskListCheckpoints.method,
        deskListCheckpoints.path.replace(":topicId", encodeURIComponent(topicId)),
        undefined,
        deskListCheckpoints.json,
      );
      return deskListCheckpoints.json[200].parse(data);
    },

    async explainFile(topicId: string, relPath: string) {
      const base = deskExplainFile.path.replace(":topicId", encodeURIComponent(topicId));
      const data = await call(
        deskExplainFile.method,
        `${base}?path=${encodeURIComponent(relPath)}`,
        undefined,
        deskExplainFile.json,
      );
      return deskExplainFile.json[200].parse(data);
    },

    async rewindCheckpoint(checkpointId: string, note?: string) {
      const validBody = deskRewindCheckpoint.request.body.parse(
        note?.trim() ? { note: note.trim() } : {},
      );
      const data = await call(
        deskRewindCheckpoint.method,
        deskRewindCheckpoint.path.replace(":checkpointId", encodeURIComponent(checkpointId)),
        validBody,
        deskRewindCheckpoint.json,
      );
      return deskRewindCheckpoint.json[200].parse(data);
    },

    async getStageLoopView(topicId: string) {
      const data = await call(
        deskStageLoopView.method,
        deskStageLoopView.path.replace(":topicId", encodeURIComponent(topicId)),
        undefined,
        deskStageLoopView.json,
      );
      return deskStageLoopView.json[200].parse(data);
    },

    async updateTaskMeta(taskId: string, body: DeskUpdateTaskMetaBody) {
      const validBody = deskUpdateTaskMeta.request.body.parse(body);
      const data = await call(
        deskUpdateTaskMeta.method,
        deskUpdateTaskMeta.path.replace(":taskId", encodeURIComponent(taskId)),
        validBody,
        deskUpdateTaskMeta.json,
      );
      return deskUpdateTaskMeta.json[200].parse(data);
    },

    async listMemory(filter?: {
      scope?: MemoryScope | "all";
      topicId?: string;
      kind?: MemoryKind | "all";
      status?: MemoryStatus | "all";
      q?: string;
      limit?: number;
    }) {
      const params = new URLSearchParams();
      if (filter?.scope) params.set("scope", filter.scope);
      if (filter?.topicId) params.set("topicId", filter.topicId);
      if (filter?.kind) params.set("kind", filter.kind);
      if (filter?.status) params.set("status", filter.status);
      if (filter?.q?.trim()) params.set("q", filter.q.trim());
      if (filter?.limit !== undefined) params.set("limit", String(filter.limit));
      const qs = params.toString();
      const data = await call(
        deskListMemory.method,
        qs ? `${deskListMemory.path}?${qs}` : deskListMemory.path,
        undefined,
        deskListMemory.json,
      );
      return deskListMemory.json[200].parse(data);
    },

    async createMemory(body: DeskCreateMemoryBody) {
      const validBody = deskCreateMemory.request.body.parse(body);
      const data = await call(
        deskCreateMemory.method,
        deskCreateMemory.path,
        validBody,
        deskCreateMemory.json,
      );
      return deskCreateMemory.json[201].parse(data);
    },

    async updateMemory(memoryId: string, body: DeskUpdateMemoryBody) {
      const validBody = deskUpdateMemory.request.body.parse(body);
      const data = await call(
        deskUpdateMemory.method,
        deskUpdateMemory.path.replace(":memoryId", encodeURIComponent(memoryId)),
        validBody,
        deskUpdateMemory.json,
      );
      return deskUpdateMemory.json[200].parse(data);
    },

    async deleteMemory(memoryId: string) {
      const data = await call(
        deskDeleteMemory.method,
        deskDeleteMemory.path.replace(":memoryId", encodeURIComponent(memoryId)),
        undefined,
        deskDeleteMemory.json,
      );
      return deskDeleteMemory.json[200].parse(data);
    },

    async openMemoryMirror(body: DeskOpenMemoryMirrorBody) {
      const validBody = deskOpenMemoryMirror.request.body.parse(body);
      const data = await call(
        deskOpenMemoryMirror.method,
        deskOpenMemoryMirror.path,
        validBody,
        deskOpenMemoryMirror.json,
      );
      return deskOpenMemoryMirror.json[200].parse(data);
    },

    async *subscribeDeskEvents(
      epoch: string,
      cursor: number,
      signal: AbortSignal,
    ): AsyncGenerator<DeskSseEvent> {
      const headers = new Headers({ Accept: "text/event-stream" });
      if (accessToken) headers.set("Authorization", `Bearer ${accessToken}`);
      if (cursor > 0) headers.set("Last-Event-ID", `${epoch}:${cursor}`);
      const response = await request(deskEvents.path, { headers, signal, cache: "no-store" });
      if (!response.ok || !response.body) {
        throw new RequestError(response.status || 500);
      }
      const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
      let buffer = "";
      let eventName = "";
      let eventId = "";
      let dataLines: string[] = [];

      const flush = (): DeskSseEvent | undefined => {
        if (!dataLines.length || !eventName || !eventId) {
          eventName = "";
          eventId = "";
          dataLines = [];
          return undefined;
        }
        const match = /^(?:[^:]+:)?(\d+)$/.exec(eventId.trim());
        const id = match ? Number(match[1]) : 0;
        const name = eventName.trim() as keyof typeof deskSseEvents;
        const payload = dataLines.join("\n");
        eventName = "";
        eventId = "";
        dataLines = [];
        if (!(name in deskSseEvents) || !id) return undefined;
        const parsed = deskSseEvents[name].parse(JSON.parse(payload));
        return { id, event: name, data: parsed } as DeskSseEvent;
      };

      while (!signal.aborted) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += value;
        const lines = buffer.split(/\r?\n/);
        buffer = lines.pop() ?? "";
        for (const line of lines) {
          if (line === "") {
            const evt = flush();
            if (evt) yield evt;
            continue;
          }
          if (line.startsWith(":")) continue;
          const idx = line.indexOf(":");
          const field = idx === -1 ? line : line.slice(0, idx);
          const rawVal = idx === -1 ? "" : line.slice(idx + 1).replace(/^ /, "");
          if (field === "event") eventName = rawVal;
          else if (field === "id") eventId = rawVal;
          else if (field === "data") dataLines.push(rawVal);
        }
      }
    },
  };
}
