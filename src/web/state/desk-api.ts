import type { z } from "zod";
import type { CapabilityPackId } from "../../contracts/agent-primitives.js";
import {
  type DeskAttachmentMeta,
  deskAttachmentMetaSchema,
  type RasterImageMimeType,
} from "../../contracts/attachment-schemas.js";
import {
  type DeskCreateScheduleBody,
  type DeskRunScheduleResponse,
  type DeskSessionSnapshot,
  type DeskSnapshot,
  type DeskTopicView,
  deskRunScheduleResponseSchema,
  deskSessionSnapshotSchema,
  deskSnapshotSchema,
  deskTopicViewSchema,
} from "../../contracts/desk-views.js";
import {
  type DeskResolveAttentionResponse,
  type DeskRewindCheckpointResponse,
  type DeskSendMessageResponse,
  type DeskWorkerActionResponse,
  deskResolveAttentionResponseSchema,
  deskRewindCheckpointPreviewSchema,
  deskRewindCheckpointResponseSchema,
  deskSendMessageResponseSchema,
  deskSseEvents,
  deskWorkerActionResponseSchema,
  type Schedule,
  scheduleSchema,
} from "../../contracts/domain.js";
import {
  deskBrowseDirectoriesResponseSchema,
  deskDeleteScheduleResponseSchema,
  deskListCheckpointsResponseSchema,
  deskWorkspaceFileResponseSchema,
  deskWorkspaceOpenResponseSchema,
  deskWorkspaceTreeResponseSchema,
} from "../../contracts/http-schemas.js";
import type {
  DeskDeleteScheduleResponse,
  DeskListCheckpointsResponse,
  DeskWorkspaceFileResponse,
  DeskWorkspaceOpenResponse,
  DeskWorkspaceTreeResponse,
} from "../../contracts/http-types.js";
import {
  type DeskCreateMemoryBody,
  type DeskDeleteMemoryResponse,
  type DeskListMemoryResponse,
  type DeskOpenMemoryMirrorBody,
  type DeskOpenMemoryMirrorResponse,
  type DeskUpdateMemoryBody,
  deskDeleteMemoryResponseSchema,
  deskListMemoryResponseSchema,
  deskOpenMemoryMirrorResponseSchema,
  type MemoryItem,
  type MemoryKind,
  type MemoryScope,
  type MemoryStatus,
  memoryItemSchema,
} from "../../contracts/memory-schemas.js";
import type { DeskResolveAttentionDecision } from "../../contracts/session-state.js";
import {
  type DeskListWorkflowsResponse,
  type DeskWorkflowActionResponse,
  deskListWorkflowsResponseSchema,
  deskWorkflowActionResponseSchema,
} from "../../contracts/workflow-schemas.js";
import {
  type DeskSnapshotFileDiffResponse,
  deskSnapshotFileDiffResponseSchema,
  type RewindCheckpointMode,
  type SessionHandoffResult,
  sessionHandoffResultSchema,
} from "../../contracts/workspace-schemas.js";
import { type DeskSseCursor, evaluateSseCursorFrame } from "./web-projection-kernel.js";

export type { DeskSseCursor };

export type DeskRewindPreview = z.infer<typeof deskRewindCheckpointPreviewSchema>;
export type BrowseDirectoriesResult = z.infer<typeof deskBrowseDirectoriesResponseSchema>;
export type DeskSseUpdatedData = z.infer<(typeof deskSseEvents)["desk.updated"]>;
export type DeskSseRunStartedData = z.infer<(typeof deskSseEvents)["desk.run_started"]>;
export type DeskSseTextDeltaData = z.infer<(typeof deskSseEvents)["desk.text_delta"]>;
export type DeskSseThinkingDeltaData = z.infer<(typeof deskSseEvents)["desk.thinking_delta"]>;
export type DeskSseToolActivityData = z.infer<(typeof deskSseEvents)["desk.tool_activity"]>;
export type DeskSseRunFinishedData = z.infer<(typeof deskSseEvents)["desk.run_finished"]>;

export type DeskUpdateTopicPatch = {
  title?: string;
  autoDispatch?: boolean;
  capabilityPackIds?: CapabilityPackId[];
  memoryDoc?: string;
  workspacePath?: string | null;
  archived?: boolean;
};

export interface DeskEventStreamHandlers {
  onUpdated: (evt: DeskSseUpdatedData) => void;
  getCursor?: () => DeskSseCursor | null;
  onResyncRequired?: () =>
    | Promise<DeskSseCursor | null | undefined>
    | DeskSseCursor
    | null
    | undefined;
  onRunStarted?: (evt: DeskSseRunStartedData) => void;
  onTextDelta?: (evt: DeskSseTextDeltaData) => void;
  onThinkingDelta?: (evt: DeskSseThinkingDeltaData) => void;
  onToolActivity?: (evt: DeskSseToolActivityData) => void;
  onRunFinished?: (evt: DeskSseRunFinishedData) => void;
}

export class DeskHttpError extends Error {
  constructor(
    public readonly status: number,
    public readonly code: string,
  ) {
    super(`Desk HTTP ${status}: ${code}`);
    this.name = "DeskHttpError";
  }
}

function buildQuery(
  params: Readonly<Record<string, string | number | boolean | undefined>>,
): string {
  const qs = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) {
    if (v !== undefined && v !== "") qs.set(k, String(v));
  }
  const str = qs.toString();
  return str ? `?${str}` : "";
}

function extractErrorCode(errJson: unknown, fallback: string): string {
  if (!errJson || typeof errJson !== "object") return fallback;
  const rec = errJson as { error?: unknown };
  if (typeof rec.error === "string") return rec.error;
  if (rec.error && typeof rec.error === "object") {
    const code = (rec.error as { code?: unknown }).code;
    if (typeof code === "string") return code;
  }
  return fallback;
}

function dispatchParsedSseFrame(
  eventName: string,
  rawData: string,
  handlers: DeskEventStreamHandlers,
): void {
  if (!rawData) return;
  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(rawData);
  } catch {
    return;
  }
  if (eventName === "desk.updated") {
    const p = deskSseEvents["desk.updated"].safeParse(parsedJson);
    if (p.success) handlers.onUpdated(p.data);
  } else if (eventName === "desk.run_started") {
    const p = deskSseEvents["desk.run_started"].safeParse(parsedJson);
    if (p.success) handlers.onRunStarted?.(p.data);
  } else if (eventName === "desk.text_delta") {
    const p = deskSseEvents["desk.text_delta"].safeParse(parsedJson);
    if (p.success) handlers.onTextDelta?.(p.data);
  } else if (eventName === "desk.thinking_delta") {
    const p = deskSseEvents["desk.thinking_delta"].safeParse(parsedJson);
    if (p.success) handlers.onThinkingDelta?.(p.data);
  } else if (eventName === "desk.tool_activity") {
    const p = deskSseEvents["desk.tool_activity"].safeParse(parsedJson);
    if (p.success) handlers.onToolActivity?.(p.data);
  } else if (eventName === "desk.run_finished") {
    const p = deskSseEvents["desk.run_finished"].safeParse(parsedJson);
    if (p.success) handlers.onRunFinished?.(p.data);
  }
}

async function consumeSseResponse(
  body: ReadableStream<Uint8Array>,
  signal: AbortSignal,
  handlers: DeskEventStreamHandlers,
  cursorState: { applied: DeskSseCursor | null },
): Promise<"eof" | "cursor_reset"> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let eventName = "message";
  let frameId: string | null = null;
  let dataLines: string[] = [];

  const flushEvent = () => {
    if (dataLines.length > 0) {
      const check = evaluateSseCursorFrame(cursorState.applied, frameId);
      if (check.accept) {
        cursorState.applied = check.nextApplied;
        dispatchParsedSseFrame(eventName, dataLines.join("\n"), handlers);
      }
    }
    eventName = "message";
    frameId = null;
    dataLines = [];
  };

  try {
    while (!signal.aborted) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      const lines = buffer.split(/\r?\n/);
      buffer = lines.pop() ?? "";
      for (const line of lines) {
        if (line === "") {
          flushEvent();
        } else if (line.startsWith(":")) {
          if (line.includes("event_cursor_reset")) return "cursor_reset";
        } else if (line.startsWith("id:")) {
          const nextId = line.slice(3).trim();
          if (nextId) frameId = nextId;
        } else if (line.startsWith("event:")) {
          eventName = line.slice(6).trim();
        } else if (line.startsWith("data:")) {
          dataLines.push(line.slice(5).trimStart());
        }
      }
    }
    return "eof";
  } finally {
    reader.releaseLock();
  }
}

export function createDeskApi(request: typeof fetch, credential: string) {
  const authHeader = `Bearer ${credential}`;

  async function requestJson<T>(
    url: string,
    parser: { parse: (val: unknown) => T },
    init?: RequestInit,
  ): Promise<T> {
    const headers: Record<string, string> = { authorization: authHeader };
    if (init?.body !== undefined) headers["content-type"] = "application/json";
    const res = await request(url, {
      ...init,
      headers: { ...headers, ...(init?.headers as Record<string, string> | undefined) },
    });
    if (!res.ok) {
      let code = `http_${res.status}`;
      try {
        code = extractErrorCode(await res.json(), code);
      } catch {
        // Keep status fallback.
      }
      throw new DeskHttpError(res.status, code);
    }
    return parser.parse(await res.json());
  }

  function postAction<T>(
    action: string,
    payload: Record<string, unknown>,
    parser: { parse: (val: unknown) => T },
  ): Promise<T> {
    return requestJson("/api/v1/desk/actions", parser, {
      method: "POST",
      body: JSON.stringify({ action, ...payload }),
    });
  }

  return {
    getDesk(): Promise<DeskSnapshot> {
      return requestJson("/api/v1/desk", deskSnapshotSchema);
    },
    getSession(threadId: string, topicId?: string): Promise<DeskSessionSnapshot> {
      return requestJson(
        `/api/v1/desk/sessions/${encodeURIComponent(threadId)}${buildQuery({ topicId })}`,
        deskSessionSnapshotSchema,
      );
    },
    handoffSession(threadId: string, reason?: string): Promise<SessionHandoffResult> {
      return postAction(
        "handoff_session",
        { threadId, ...(reason ? { reason } : {}) },
        sessionHandoffResultSchema,
      );
    },
    async uploadAttachment(payload: {
      bytes: Uint8Array;
      mimeType: RasterImageMimeType;
    }): Promise<DeskAttachmentMeta> {
      const res = await request("/api/v1/desk/attachments", {
        method: "POST",
        headers: {
          authorization: authHeader,
          "content-type": payload.mimeType,
        },
        body: new Blob([Uint8Array.from(payload.bytes)], { type: payload.mimeType }),
      });
      if (!res.ok) {
        let code = `http_${res.status}`;
        try {
          code = extractErrorCode(await res.json(), code);
        } catch {
          // Keep status fallback.
        }
        throw new DeskHttpError(res.status, code);
      }
      return deskAttachmentMetaSchema.parse(await res.json());
    },
    async fetchAttachmentBlob(sha256: string): Promise<Blob> {
      const res = await request(`/api/v1/desk/attachments/${encodeURIComponent(sha256)}`, {
        headers: { authorization: authHeader },
      });
      if (!res.ok) throw new DeskHttpError(res.status, `http_${res.status}`);
      return res.blob();
    },
    sendMessage(
      threadId: string,
      payload: {
        text: string;
        submissionId: string;
        attachments?: readonly string[];
        topicId?: string;
        mode?: "steer";
      },
    ): Promise<DeskSendMessageResponse> {
      return requestJson(
        `/api/v1/desk/sessions/${encodeURIComponent(threadId)}/messages`,
        deskSendMessageResponseSchema,
        { method: "POST", body: JSON.stringify(payload) },
      );
    },
    createTopic(payload: {
      title: string;
      memoryDoc: string;
      capabilityPackIds: CapabilityPackId[];
      autoDispatch: boolean;
      workspacePath?: string | null;
    }): Promise<DeskTopicView> {
      return requestJson("/api/v1/desk/topics", deskTopicViewSchema, {
        method: "POST",
        body: JSON.stringify(payload),
      });
    },
    updateTopic(topicId: string, payload: DeskUpdateTopicPatch): Promise<DeskTopicView> {
      return requestJson(
        `/api/v1/desk/topics/${encodeURIComponent(topicId)}`,
        deskTopicViewSchema,
        { method: "PATCH", body: JSON.stringify(payload) },
      );
    },
    browseDirectories(dirPath?: string, showHidden?: boolean): Promise<BrowseDirectoriesResult> {
      return postAction(
        "browse_directories",
        {
          ...(dirPath?.trim() ? { path: dirPath.trim() } : {}),
          ...(showHidden !== undefined ? { showHidden } : {}),
        },
        deskBrowseDirectoriesResponseSchema,
      );
    },
    getWorkspaceTree(topicId: string): Promise<DeskWorkspaceTreeResponse> {
      return requestJson(
        `/api/v1/desk/projects/${encodeURIComponent(topicId)}?view=tree`,
        deskWorkspaceTreeResponseSchema,
      );
    },
    getWorkspaceFile(topicId: string, relPath: string): Promise<DeskWorkspaceFileResponse> {
      return requestJson(
        `/api/v1/desk/projects/${encodeURIComponent(topicId)}/file${buildQuery({ path: relPath })}`,
        deskWorkspaceFileResponseSchema,
      );
    },
    async fetchWorkspaceRaw(rawUrl: string): Promise<Response> {
      const sep = rawUrl.includes("?") ? "&" : "?";
      const res = await request(`${rawUrl}${sep}_ts=${Date.now()}`, {
        cache: "no-store",
        headers: { authorization: authHeader },
      });
      if (!res.ok) throw new DeskHttpError(res.status, `http_${res.status}`);
      return res;
    },
    openWorkspaceFile(topicId: string, relPath: string): Promise<DeskWorkspaceOpenResponse> {
      return postAction(
        "open_workspace",
        { topicId, path: relPath },
        deskWorkspaceOpenResponseSchema,
      );
    },
    listCheckpoints(topicId: string): Promise<DeskListCheckpointsResponse> {
      return requestJson(
        `/api/v1/desk/projects/${encodeURIComponent(topicId)}?view=checkpoints`,
        deskListCheckpointsResponseSchema,
      );
    },
    previewRewindCheckpoint(
      checkpointId: string,
      options?: { mode?: RewindCheckpointMode },
    ): Promise<DeskRewindPreview> {
      return postAction(
        "rewind_checkpoint",
        { checkpointId, dryRun: true, ...(options?.mode ? { mode: options.mode } : {}) },
        deskRewindCheckpointPreviewSchema,
      );
    },
    rewindCheckpoint(
      checkpointId: string,
      options?: {
        mode?: RewindCheckpointMode;
        note?: string;
        revertMemoryIds?: readonly string[];
      },
    ): Promise<DeskRewindCheckpointResponse> {
      return postAction(
        "rewind_checkpoint",
        {
          checkpointId,
          dryRun: false,
          ...(options?.mode ? { mode: options.mode } : {}),
          ...(options?.note ? { note: options.note } : {}),
          ...(options?.revertMemoryIds ? { revertMemoryIds: [...options.revertMemoryIds] } : {}),
        },
        deskRewindCheckpointResponseSchema,
      );
    },
    promoteWorkflowBranch(
      workflowRunId: string,
      branchKey: string,
    ): Promise<DeskWorkflowActionResponse> {
      return postAction(
        "promote_workflow_branch",
        { workflowRunId, branchKey },
        deskWorkflowActionResponseSchema,
      );
    },
    cancelWorkflow(workflowRunId: string): Promise<DeskWorkflowActionResponse> {
      return postAction("cancel_workflow", { workflowRunId }, deskWorkflowActionResponseSchema);
    },
    resumeWorkflow(workflowRunId: string): Promise<DeskWorkflowActionResponse> {
      return postAction("resume_workflow", { workflowRunId }, deskWorkflowActionResponseSchema);
    },
    listWorkflows(topicId: string): Promise<DeskListWorkflowsResponse> {
      return requestJson(
        `/api/v1/desk/projects/${encodeURIComponent(topicId)}?view=workflows`,
        deskListWorkflowsResponseSchema,
      );
    },
    getSnapshotFileDiff(
      topicId: string,
      snapshotId: string,
      relPath: string,
      against?: "base" | "live",
    ): Promise<DeskSnapshotFileDiffResponse> {
      return requestJson(
        `/api/v1/desk/projects/${encodeURIComponent(topicId)}${buildQuery({ view: "snapshot-diff", snapshotId, path: relPath, against })}`,
        deskSnapshotFileDiffResponseSchema,
      );
    },
    resolveAttention(
      attentionId: string,
      decision: DeskResolveAttentionDecision,
      note?: string,
    ): Promise<DeskResolveAttentionResponse> {
      return postAction(
        "resolve_attention",
        { attentionId, decision, ...(note?.trim() ? { note: note.trim() } : {}) },
        deskResolveAttentionResponseSchema,
      );
    },
    stopWorker(workerId: string): Promise<DeskWorkerActionResponse> {
      return postAction("stop_worker", { workerId }, deskWorkerActionResponseSchema);
    },
    dismissCoworker(workerId: string): Promise<DeskWorkerActionResponse> {
      return postAction("dismiss_coworker", { workerId }, deskWorkerActionResponseSchema);
    },
    listMemory(filter?: {
      scope?: MemoryScope | "all";
      topicId?: string;
      kind?: MemoryKind | "all";
      status?: MemoryStatus | "all";
      q?: string;
    }): Promise<DeskListMemoryResponse> {
      return requestJson(
        `/api/v1/desk/memory${buildQuery({
          scope: filter?.scope,
          topicId: filter?.topicId,
          kind: filter?.kind,
          status: filter?.status ?? "all",
          q: filter?.q?.trim(),
        })}`,
        deskListMemoryResponseSchema,
      );
    },
    createMemory(body: DeskCreateMemoryBody): Promise<MemoryItem> {
      return requestJson("/api/v1/desk/memory", memoryItemSchema, {
        method: "POST",
        body: JSON.stringify({ action: "create", ...body }),
      });
    },
    updateMemory(memoryId: string, body: DeskUpdateMemoryBody): Promise<MemoryItem> {
      return requestJson("/api/v1/desk/memory", memoryItemSchema, {
        method: "POST",
        body: JSON.stringify({ action: "update", memoryId, ...body }),
      });
    },
    deleteMemory(memoryId: string): Promise<DeskDeleteMemoryResponse> {
      return requestJson("/api/v1/desk/memory", deskDeleteMemoryResponseSchema, {
        method: "POST",
        body: JSON.stringify({ action: "delete", memoryId }),
      });
    },
    openMemoryMirror(body: DeskOpenMemoryMirrorBody): Promise<DeskOpenMemoryMirrorResponse> {
      return postAction(
        "open_memory_mirror",
        body as unknown as Record<string, unknown>,
        deskOpenMemoryMirrorResponseSchema,
      );
    },
    createSchedule(body: DeskCreateScheduleBody): Promise<Schedule> {
      return requestJson("/api/v1/desk/schedules", scheduleSchema, {
        method: "POST",
        body: JSON.stringify({ action: "create", ...body }),
      });
    },
    updateSchedule(scheduleId: string, action: "pause" | "resume"): Promise<Schedule> {
      return requestJson("/api/v1/desk/schedules", scheduleSchema, {
        method: "POST",
        body: JSON.stringify({ action, scheduleId }),
      });
    },
    deleteSchedule(scheduleId: string): Promise<DeskDeleteScheduleResponse> {
      return requestJson("/api/v1/desk/schedules", deskDeleteScheduleResponseSchema, {
        method: "POST",
        body: JSON.stringify({ action: "delete", scheduleId }),
      });
    },
    runScheduleNow(scheduleId: string, digestInput?: string): Promise<DeskRunScheduleResponse> {
      return requestJson("/api/v1/desk/schedules", deskRunScheduleResponseSchema, {
        method: "POST",
        body: JSON.stringify({
          action: "run",
          scheduleId,
          ...(digestInput !== undefined ? { digestInput } : {}),
        }),
      });
    },
    subscribeEvents(handlers: DeskEventStreamHandlers, initialCursor?: DeskSseCursor): () => void {
      const controller = new AbortController();
      const cursorState: { applied: DeskSseCursor | null } = {
        applied: initialCursor ?? handlers.getCursor?.() ?? null,
      };
      const formatHeader = (c: DeskSseCursor | null): string =>
        c ? `${c.eventEpoch}:${c.eventCursor}` : "";
      const performResync = async () => {
        cursorState.applied = null;
        const fresh = await handlers.onResyncRequired?.();
        cursorState.applied = fresh ?? handlers.getCursor?.() ?? null;
      };

      const connectLoop = async () => {
        let attempts = 0;
        while (!controller.signal.aborted) {
          try {
            if (!cursorState.applied) {
              const latest = handlers.getCursor?.() ?? null;
              if (latest) cursorState.applied = latest;
            }
            if (attempts > 0 && !cursorState.applied) {
              await performResync();
            }
            attempts += 1;
            const headers: Record<string, string> = { authorization: authHeader };
            const lastEventId = formatHeader(cursorState.applied);
            if (lastEventId) headers["last-event-id"] = lastEventId;
            const res = await request("/api/v1/desk/events", {
              headers,
              signal: controller.signal,
            });
            if (res.status === 409) {
              await performResync();
              if (!cursorState.applied && !controller.signal.aborted) {
                await new Promise((r) => window.setTimeout(r, 1200));
              }
              continue;
            }
            if (!res.ok || !res.body) {
              if (res.status === 401) return;
              await new Promise((r) => window.setTimeout(r, 1200));
              continue;
            }
            const outcome = await consumeSseResponse(
              res.body,
              controller.signal,
              handlers,
              cursorState,
            );
            if (outcome === "cursor_reset" && !controller.signal.aborted) {
              await performResync();
            }
          } catch {
            if (controller.signal.aborted) return;
            await new Promise((r) => window.setTimeout(r, 1200));
          }
        }
      };

      void connectLoop();
      return () => controller.abort();
    },
  };
}

export type DeskApi = ReturnType<typeof createDeskApi>;
