import {
  type CapabilityPackId,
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
  deskBrowseDirectoriesResponseSchema,
  deskDeleteMemoryResponseSchema,
  deskDeleteScheduleResponseSchema,
  deskExplainFileResponseSchema,
  deskListCheckpointsResponseSchema,
  deskListWorkflowsResponseSchema,
  deskOpenMemoryMirrorResponseSchema,
  deskResolveAttentionResponseSchema,
  deskRewindCheckpointPreviewSchema,
  deskRewindCheckpointResponseSchema,
  deskRunScheduleResponseSchema,
  deskSnapshotFileDiffResponseSchema,
  deskSseEvents,
  deskWorkerActionResponseSchema,
  deskWorkflowActionResponseSchema,
  deskWorkspaceOpenResponseSchema,
  deskWorkspaceTreeResponseSchema,
  httpEndpoints,
  type MemoryKind,
  type MemoryScope,
  type MemoryStatus,
  memoryItemSchema,
  type RewindCheckpointMode,
  scheduleSchema,
  sessionHandoffResultSchema,
  stageLoopViewSchema,
  taskMetaSchema,
  type UpdateTopicBody,
  type WorkflowBlueprint,
  type WorkflowPresetId,
} from "../contracts/index.js";

export type DeskUpdateTopicPatch = UpdateTopicBody & {
  autoDispatch?: boolean;
  capabilityPackIds?: CapabilityPackId[];
};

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
  const ep = httpEndpoints;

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
      const parsed = errorSchemas?.[response.status]?.safeParse(data);
      const errObj =
        parsed?.success && parsed.data && typeof parsed.data === "object" && "error" in parsed.data
          ? (parsed.data as { error?: { code?: unknown } }).error
          : undefined;
      if (typeof errObj?.code === "string") throw new ApiError(response.status, errObj.code);
      throw new RequestError(response.status);
    }
    return data as T;
  }

  const postAction = (payload: unknown) =>
    call(
      ep.deskAction.method,
      ep.deskAction.path,
      ep.deskAction.request.body.parse(payload),
      ep.deskAction.json,
    );

  return {
    async getDeskSnapshot() {
      return ep.deskSnapshot.json[200].parse(
        await call(ep.deskSnapshot.method, ep.deskSnapshot.path, undefined, ep.deskSnapshot.json),
      );
    },

    async createTopic(body: CreateTopicBody) {
      return ep.createTopic.json[201].parse(
        await call(
          ep.createTopic.method,
          ep.createTopic.path,
          ep.createTopic.request.body.parse(body),
          ep.createTopic.json,
        ),
      );
    },

    async updateTopic(topicId: string, body: DeskUpdateTopicPatch) {
      return ep.updateTopic.json[200].parse(
        await call(
          ep.updateTopic.method,
          ep.updateTopic.path.replace(":topicId", encodeURIComponent(topicId)),
          ep.updateTopic.request.body.parse(body),
          ep.updateTopic.json,
        ),
      );
    },

    async getSessionSnapshot(
      threadId: string,
      topicIdOrOptions?: string | { topicId?: string; includePeers?: boolean },
    ) {
      const opts =
        typeof topicIdOrOptions === "string"
          ? { topicId: topicIdOrOptions }
          : (topicIdOrOptions ?? {});
      const search = new URLSearchParams();
      if (opts.topicId) search.set("topicId", opts.topicId);
      if (opts.includePeers === false) search.set("peers", "0");
      const query = search.toString();
      const qs = query ? `?${query}` : "";
      return ep.deskSession.json[200].parse(
        await call(
          ep.deskSession.method,
          `${ep.deskSession.path.replace(":threadId", encodeURIComponent(threadId))}${qs}`,
          undefined,
          ep.deskSession.json,
        ),
      );
    },

    async sendMessage(threadId: string, body: DeskSendMessageBody) {
      return ep.deskSendMessage.json[200].parse(
        await call(
          ep.deskSendMessage.method,
          ep.deskSendMessage.path.replace(":threadId", encodeURIComponent(threadId)),
          ep.deskSendMessage.request.body.parse(body),
          ep.deskSendMessage.json,
        ),
      );
    },

    async resolveAttention(
      attentionId: string,
      decision: DeskResolveAttentionDecision,
      note?: string,
    ) {
      return deskResolveAttentionResponseSchema.parse(
        await postAction({
          action: "resolve_attention",
          attentionId,
          decision,
          ...(note?.trim() ? { note: note.trim() } : {}),
        }),
      );
    },

    async stopWorker(workerId: string) {
      return deskWorkerActionResponseSchema.parse(
        await postAction({ action: "stop_worker", workerId }),
      );
    },

    async listSchedules(topicId?: string) {
      const qs = topicId ? `?topicId=${encodeURIComponent(topicId)}` : "";
      return ep.deskListSchedules.json[200].parse(
        await call(
          ep.deskListSchedules.method,
          `${ep.deskListSchedules.path}${qs}`,
          undefined,
          ep.deskListSchedules.json,
        ),
      );
    },

    async createSchedule(body: DeskCreateScheduleBody) {
      return scheduleSchema.parse(
        await call(
          ep.deskMutateSchedule.method,
          ep.deskMutateSchedule.path,
          ep.deskMutateSchedule.request.body.parse({ action: "create", ...body }),
          ep.deskMutateSchedule.json,
        ),
      );
    },

    async updateSchedule(scheduleId: string, body: DeskUpdateScheduleBody) {
      return scheduleSchema.parse(
        await call(
          ep.deskMutateSchedule.method,
          ep.deskMutateSchedule.path,
          ep.deskMutateSchedule.request.body.parse({ action: body.action, scheduleId }),
          ep.deskMutateSchedule.json,
        ),
      );
    },

    async deleteSchedule(scheduleId: string) {
      return deskDeleteScheduleResponseSchema.parse(
        await call(
          ep.deskMutateSchedule.method,
          ep.deskMutateSchedule.path,
          ep.deskMutateSchedule.request.body.parse({ action: "delete", scheduleId }),
          ep.deskMutateSchedule.json,
        ),
      );
    },

    async runScheduleNow(scheduleId: string, body: DeskRunScheduleBody = {}) {
      return deskRunScheduleResponseSchema.parse(
        await call(
          ep.deskMutateSchedule.method,
          ep.deskMutateSchedule.path,
          ep.deskMutateSchedule.request.body.parse({ action: "run", scheduleId, ...body }),
          ep.deskMutateSchedule.json,
        ),
      );
    },

    async createCoworkerSession(body: DeskCreateSessionBody) {
      return ep.deskCreateSession.json[201].parse(
        await call(
          ep.deskCreateSession.method,
          ep.deskCreateSession.path,
          ep.deskCreateSession.request.body.parse(body),
          ep.deskCreateSession.json,
        ),
      );
    },

    async dismissCoworker(workerId: string) {
      return deskWorkerActionResponseSchema.parse(
        await postAction({
          action: "dismiss_coworker",
          workerId,
        }),
      );
    },

    async resumeWorkflow(workflowRunId: string) {
      return deskWorkflowActionResponseSchema.parse(
        await postAction({
          action: "resume_workflow",
          workflowRunId,
        }),
      );
    },

    async handoffSession(threadId: string, body: DeskHandoffSessionBody = {}) {
      return sessionHandoffResultSchema.parse(
        await postAction({
          action: "handoff_session",
          threadId,
          ...(body.reason ? { reason: body.reason } : {}),
        }),
      );
    },

    async getWorkspaceTree(topicId: string) {
      const base = ep.deskProjectView.path.replace(":topicId", encodeURIComponent(topicId));
      return deskWorkspaceTreeResponseSchema.parse(
        await call(
          ep.deskProjectView.method,
          `${base}?view=tree`,
          undefined,
          ep.deskProjectView.json,
        ),
      );
    },

    async getWorkspaceFile(topicId: string, relPath: string) {
      const base = ep.deskWorkspaceFile.path.replace(":topicId", encodeURIComponent(topicId));
      return ep.deskWorkspaceFile.json[200].parse(
        await call(
          ep.deskWorkspaceFile.method,
          `${base}?path=${encodeURIComponent(relPath)}`,
          undefined,
          ep.deskWorkspaceFile.json,
        ),
      );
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
      return deskWorkspaceOpenResponseSchema.parse(
        await postAction({ action: "open_workspace", topicId, path: relPath }),
      );
    },

    async browseDirectories(dirPath?: string, showHidden?: boolean) {
      return deskBrowseDirectoriesResponseSchema.parse(
        await postAction({
          action: "browse_directories",
          ...(dirPath?.trim() ? { path: dirPath.trim() } : {}),
          ...(showHidden ? { showHidden: true } : {}),
        }),
      );
    },

    async listCheckpoints(topicId: string) {
      const base = ep.deskProjectView.path.replace(":topicId", encodeURIComponent(topicId));
      return deskListCheckpointsResponseSchema.parse(
        await call(
          ep.deskProjectView.method,
          `${base}?view=checkpoints`,
          undefined,
          ep.deskProjectView.json,
        ),
      );
    },

    async explainFile(topicId: string, relPath: string) {
      const base = ep.deskProjectView.path.replace(":topicId", encodeURIComponent(topicId));
      return deskExplainFileResponseSchema.parse(
        await call(
          ep.deskProjectView.method,
          `${base}?view=explain&path=${encodeURIComponent(relPath)}`,
          undefined,
          ep.deskProjectView.json,
        ),
      );
    },

    async previewRewindCheckpoint(checkpointId: string) {
      return deskRewindCheckpointPreviewSchema.parse(
        await postAction({
          action: "rewind_checkpoint",
          checkpointId,
          dryRun: true,
        }),
      );
    },

    async rewindCheckpoint(
      checkpointId: string,
      options?:
        | string
        | {
            note?: string;
            mode?: RewindCheckpointMode;
            revertMemoryIds?: string[];
          },
    ) {
      const normalized = typeof options === "string" ? { note: options } : (options ?? {});
      return deskRewindCheckpointResponseSchema.parse(
        await postAction({
          action: "rewind_checkpoint",
          checkpointId,
          ...(normalized.note?.trim() ? { note: normalized.note.trim() } : {}),
          ...(normalized.mode ? { mode: normalized.mode } : {}),
          ...(normalized.revertMemoryIds && normalized.revertMemoryIds.length > 0
            ? { revertMemoryIds: normalized.revertMemoryIds }
            : {}),
        }),
      );
    },

    async getStageLoopView(topicId: string) {
      const base = ep.deskProjectView.path.replace(":topicId", encodeURIComponent(topicId));
      return stageLoopViewSchema.parse(
        await call(
          ep.deskProjectView.method,
          `${base}?view=stage-loop`,
          undefined,
          ep.deskProjectView.json,
        ),
      );
    },

    async listWorkflows(topicId: string) {
      const base = ep.deskProjectView.path.replace(":topicId", encodeURIComponent(topicId));
      return deskListWorkflowsResponseSchema.parse(
        await call(
          ep.deskProjectView.method,
          `${base}?view=workflows`,
          undefined,
          ep.deskProjectView.json,
        ),
      );
    },

    async getSnapshotFileDiff(topicId: string, snapshotId: string, relPath: string) {
      const base = ep.deskProjectView.path.replace(":topicId", encodeURIComponent(topicId));
      const qs = new URLSearchParams({
        view: "snapshot-diff",
        snapshotId,
        path: relPath,
      }).toString();
      return deskSnapshotFileDiffResponseSchema.parse(
        await call(ep.deskProjectView.method, `${base}?${qs}`, undefined, ep.deskProjectView.json),
      );
    },

    async dispatchWorkflow(body: {
      topicId: string;
      presetId?: WorkflowPresetId;
      blueprint?: WorkflowBlueprint;
      title?: string;
      prompt?: string;
      verifyCommand?: string;
      branches?: string[];
      maxBounces?: number;
      args?: Record<string, unknown>;
    }) {
      return deskWorkflowActionResponseSchema.parse(
        await postAction({ action: "dispatch_workflow", ...body }),
      );
    },

    async promoteWorkflowBranch(workflowRunId: string, branchKey: string) {
      return deskWorkflowActionResponseSchema.parse(
        await postAction({ action: "promote_workflow_branch", workflowRunId, branchKey }),
      );
    },

    async cancelWorkflow(workflowRunId: string) {
      return deskWorkflowActionResponseSchema.parse(
        await postAction({ action: "cancel_workflow", workflowRunId }),
      );
    },

    async updateTaskMeta(taskId: string, body: DeskUpdateTaskMetaBody) {
      return taskMetaSchema.parse(
        await postAction({ action: "update_task_meta", taskId, ...body }),
      );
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
      return ep.deskListMemory.json[200].parse(
        await call(
          ep.deskListMemory.method,
          qs ? `${ep.deskListMemory.path}?${qs}` : ep.deskListMemory.path,
          undefined,
          ep.deskListMemory.json,
        ),
      );
    },

    async createMemory(body: DeskCreateMemoryBody) {
      return memoryItemSchema.parse(
        await call(
          ep.deskMutateMemory.method,
          ep.deskMutateMemory.path,
          ep.deskMutateMemory.request.body.parse({ action: "create", ...body }),
          ep.deskMutateMemory.json,
        ),
      );
    },

    async updateMemory(memoryId: string, body: DeskUpdateMemoryBody) {
      return memoryItemSchema.parse(
        await call(
          ep.deskMutateMemory.method,
          ep.deskMutateMemory.path,
          ep.deskMutateMemory.request.body.parse({ action: "update", memoryId, ...body }),
          ep.deskMutateMemory.json,
        ),
      );
    },

    async deleteMemory(memoryId: string) {
      return deskDeleteMemoryResponseSchema.parse(
        await call(
          ep.deskMutateMemory.method,
          ep.deskMutateMemory.path,
          ep.deskMutateMemory.request.body.parse({ action: "delete", memoryId }),
          ep.deskMutateMemory.json,
        ),
      );
    },

    async openMemoryMirror(body: DeskOpenMemoryMirrorBody) {
      return deskOpenMemoryMirrorResponseSchema.parse(
        await postAction({ action: "open_memory_mirror", ...body }),
      );
    },

    async *subscribeDeskEvents(
      epoch: string,
      cursor: number,
      signal: AbortSignal,
    ): AsyncGenerator<DeskSseEvent> {
      const headers = new Headers({ Accept: "text/event-stream" });
      if (accessToken) headers.set("Authorization", `Bearer ${accessToken}`);
      if (cursor > 0) headers.set("Last-Event-ID", `${epoch}:${cursor}`);
      const response = await request(ep.deskEvents.path, { headers, signal, cache: "no-store" });
      if (!response.ok || !response.body) throw new RequestError(response.status || 500);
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
        return {
          id,
          event: name,
          data: deskSseEvents[name].parse(JSON.parse(payload)),
        } as DeskSseEvent;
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
