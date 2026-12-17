import type { z } from "zod";
import type { CapabilityPackId } from "../../contracts/agent-primitives.js";
import type { RasterImageMimeType } from "../../contracts/attachment-schemas.js";
import type { DeskCreateScheduleBody } from "../../contracts/desk-views.js";
import {
  type DeskRewindCheckpointResponse,
  deskRewindCheckpointPreviewSchema,
  deskRewindCheckpointResponseSchema,
  deskSseEvents,
} from "../../contracts/domain.js";
import {
  type DeskActionName,
  type DeskActionResult,
  deskActions,
  deskMemoryActions,
  deskProjectViews,
  deskScheduleActions,
  httpEndpoints,
} from "../../contracts/http.js";
import type {
  DeskCreateMemoryBody,
  DeskOpenMemoryMirrorBody,
  DeskUpdateMemoryBody,
  MemoryKind,
  MemoryScope,
  MemoryStatus,
} from "../../contracts/memory-schemas.js";
import type { DeskResolveAttentionDecision } from "../../contracts/session-state.js";
import type { RewindCheckpointMode } from "../../contracts/workspace-schemas.js";
import { type DeskSseCursor, evaluateSseCursorFrame } from "./web-projection-kernel.js";

export type { DeskSseCursor };

export type DeskRewindPreview = z.infer<typeof deskRewindCheckpointPreviewSchema>;
export type BrowseDirectoriesResult = DeskActionResult<"browse_directories">;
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

const ep = httpEndpoints;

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

const fillParam = (tpl: string, key: string, val: string) =>
  tpl.replace(`:${key}`, encodeURIComponent(val));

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

const SSE_HANDLER_KEYS = {
  "desk.updated": "onUpdated",
  "desk.run_started": "onRunStarted",
  "desk.text_delta": "onTextDelta",
  "desk.thinking_delta": "onThinkingDelta",
  "desk.tool_activity": "onToolActivity",
  "desk.run_finished": "onRunFinished",
} as const satisfies Record<keyof typeof deskSseEvents, keyof DeskEventStreamHandlers>;

function dispatchParsedSseFrame(
  eventName: string,
  rawData: string,
  handlers: DeskEventStreamHandlers,
): void {
  if (!rawData || !(eventName in SSE_HANDLER_KEYS)) return;
  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(rawData);
  } catch {
    return;
  }
  const key = eventName as keyof typeof SSE_HANDLER_KEYS;
  const parsed = deskSseEvents[key].safeParse(parsedJson);
  if (!parsed.success) return;
  const cb = handlers[SSE_HANDLER_KEYS[key]] as ((evt: unknown) => void) | undefined;
  cb?.(parsed.data);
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
        if (line === "") flushEvent();
        else if (line.startsWith(":")) {
          if (line.includes("event_cursor_reset")) return "cursor_reset";
        } else if (line.startsWith("id:")) {
          const nextId = line.slice(3).trim();
          if (nextId) frameId = nextId;
        } else if (line.startsWith("event:")) eventName = line.slice(6).trim();
        else if (line.startsWith("data:")) dataLines.push(line.slice(5).trimStart());
      }
    }
    return "eof";
  } finally {
    reader.releaseLock();
  }
}

export function createDeskApi(request: typeof fetch, credential: string) {
  const authHeader = `Bearer ${credential}`;

  async function throwHttpError(res: Response): Promise<never> {
    let code = `http_${res.status}`;
    try {
      code = extractErrorCode(await res.json(), code);
    } catch {
      // Keep status fallback.
    }
    throw new DeskHttpError(res.status, code);
  }

  async function requestJson<S extends z.ZodType>(
    url: string,
    schema: S,
    init?: RequestInit,
  ): Promise<z.output<S>> {
    const headers: Record<string, string> = { authorization: authHeader };
    if (init?.body !== undefined) headers["content-type"] = "application/json";
    const res = await request(url, {
      ...init,
      headers: { ...headers, ...(init?.headers as Record<string, string> | undefined) },
    });
    if (!res.ok) await throwHttpError(res);
    return schema.parse(await res.json());
  }

  const postJson = <S extends z.ZodType>(url: string, body: unknown, schema: S, method = "POST") =>
    requestJson(url, schema, { method, body: JSON.stringify(body) });

  const act = <A extends DeskActionName>(
    action: A,
    payload: Record<string, unknown>,
  ): Promise<DeskActionResult<A>> =>
    postJson(
      ep.deskAction.path,
      { action, ...payload },
      deskActions[action].responseSchema,
    ) as Promise<DeskActionResult<A>>;

  const projectView = <V extends keyof typeof deskProjectViews>(
    topicId: string,
    view: V,
    extra?: Record<string, string | undefined>,
  ): Promise<z.output<(typeof deskProjectViews)[V]>> =>
    requestJson(
      `${fillParam(ep.deskProjectView.path, "topicId", topicId)}${buildQuery({ view, ...extra })}`,
      deskProjectViews[view],
    ) as Promise<z.output<(typeof deskProjectViews)[V]>>;

  return {
    getDesk: () => requestJson(ep.deskSnapshot.path, ep.deskSnapshot.json[200]),
    getSession: (threadId: string, topicId?: string) =>
      requestJson(
        `${fillParam(ep.deskSession.path, "threadId", threadId)}${buildQuery({ topicId })}`,
        ep.deskSession.json[200],
      ),
    handoffSession: (threadId: string, reason?: string) =>
      act("handoff_session", { threadId, ...(reason ? { reason } : {}) }),
    async uploadAttachment(payload: { bytes: Uint8Array; mimeType: RasterImageMimeType }) {
      const res = await request(ep.deskUploadAttachment.path, {
        method: "POST",
        headers: { authorization: authHeader, "content-type": payload.mimeType },
        body: new Blob([Uint8Array.from(payload.bytes)], { type: payload.mimeType }),
      });
      if (!res.ok) await throwHttpError(res);
      return ep.deskUploadAttachment.json[200].parse(await res.json());
    },
    async fetchAttachmentBlob(sha256: string): Promise<Blob> {
      const res = await request(fillParam(ep.deskGetAttachment.path, "sha256", sha256), {
        headers: { authorization: authHeader },
      });
      if (!res.ok) throw new DeskHttpError(res.status, `http_${res.status}`);
      return res.blob();
    },
    sendMessage: (
      threadId: string,
      payload: {
        text: string;
        submissionId: string;
        attachments?: readonly string[];
        topicId?: string;
        mode?: "steer";
      },
    ) =>
      postJson(
        fillParam(ep.deskSendMessage.path, "threadId", threadId),
        payload,
        ep.deskSendMessage.json[200],
      ),
    createTopic: (payload: {
      title: string;
      memoryDoc: string;
      capabilityPackIds: CapabilityPackId[];
      autoDispatch: boolean;
      workspacePath?: string | null;
    }) => postJson(ep.createTopic.path, payload, ep.createTopic.json[201]),
    updateTopic: (topicId: string, payload: DeskUpdateTopicPatch) =>
      postJson(
        fillParam(ep.updateTopic.path, "topicId", topicId),
        payload,
        ep.updateTopic.json[200],
        "PATCH",
      ),
    browseDirectories: (dirPath?: string, showHidden?: boolean) =>
      act("browse_directories", {
        ...(dirPath?.trim() ? { path: dirPath.trim() } : {}),
        ...(showHidden !== undefined ? { showHidden } : {}),
      }),
    getWorkspaceTree: (topicId: string) => projectView(topicId, "tree"),
    getWorkspaceFile: (topicId: string, relPath: string) =>
      requestJson(
        `${fillParam(ep.deskWorkspaceFile.path, "topicId", topicId)}${buildQuery({ path: relPath })}`,
        ep.deskWorkspaceFile.json[200],
      ),
    async fetchWorkspaceRaw(rawUrl: string): Promise<Response> {
      const sep = rawUrl.includes("?") ? "&" : "?";
      const res = await request(`${rawUrl}${sep}_ts=${Date.now()}`, {
        cache: "no-store",
        headers: { authorization: authHeader },
      });
      if (!res.ok) throw new DeskHttpError(res.status, `http_${res.status}`);
      return res;
    },
    openWorkspaceFile: (topicId: string, relPath: string) =>
      act("open_workspace", { topicId, path: relPath }),
    listCheckpoints: (topicId: string) => projectView(topicId, "checkpoints"),
    previewRewindCheckpoint: (
      checkpointId: string,
      options?: { mode?: RewindCheckpointMode },
    ): Promise<DeskRewindPreview> =>
      postJson(
        ep.deskAction.path,
        {
          action: "rewind_checkpoint",
          checkpointId,
          dryRun: true,
          ...(options?.mode ? { mode: options.mode } : {}),
        },
        deskRewindCheckpointPreviewSchema,
      ),
    rewindCheckpoint: (
      checkpointId: string,
      options?: {
        mode?: RewindCheckpointMode;
        note?: string;
        revertMemoryIds?: readonly string[];
      },
    ): Promise<DeskRewindCheckpointResponse> =>
      postJson(
        ep.deskAction.path,
        {
          action: "rewind_checkpoint",
          checkpointId,
          dryRun: false,
          ...(options?.mode ? { mode: options.mode } : {}),
          ...(options?.note ? { note: options.note } : {}),
          ...(options?.revertMemoryIds ? { revertMemoryIds: [...options.revertMemoryIds] } : {}),
        },
        deskRewindCheckpointResponseSchema,
      ),
    promoteWorkflowBranch: (workflowRunId: string, branchKey: string) =>
      act("promote_workflow_branch", { workflowRunId, branchKey }),
    cancelWorkflow: (workflowRunId: string) => act("cancel_workflow", { workflowRunId }),
    resumeWorkflow: (workflowRunId: string) => act("resume_workflow", { workflowRunId }),
    listWorkflows: (topicId: string) => projectView(topicId, "workflows"),
    getSnapshotFileDiff: (
      topicId: string,
      snapshotId: string,
      relPath: string,
      against?: "base" | "live",
    ) => projectView(topicId, "snapshot-diff", { snapshotId, path: relPath, against }),
    resolveAttention: (
      attentionId: string,
      decision: DeskResolveAttentionDecision,
      note?: string,
    ) =>
      act("resolve_attention", {
        attentionId,
        decision,
        ...(note?.trim() ? { note: note.trim() } : {}),
      }),
    stopWorker: (workerId: string) => act("stop_worker", { workerId }),
    dismissCoworker: (workerId: string) => act("dismiss_coworker", { workerId }),
    listMemory: (filter?: {
      scope?: MemoryScope | "all";
      topicId?: string;
      kind?: MemoryKind | "all";
      status?: MemoryStatus | "all";
      q?: string;
    }) =>
      requestJson(
        `${ep.deskListMemory.path}${buildQuery({
          scope: filter?.scope,
          topicId: filter?.topicId,
          kind: filter?.kind,
          status: filter?.status ?? "all",
          q: filter?.q?.trim(),
        })}`,
        ep.deskListMemory.json[200],
      ),
    createMemory: (body: DeskCreateMemoryBody) =>
      postJson(
        ep.deskMutateMemory.path,
        { action: "create", ...body },
        deskMemoryActions.create.responseSchema,
      ),
    updateMemory: (memoryId: string, body: DeskUpdateMemoryBody) =>
      postJson(
        ep.deskMutateMemory.path,
        { action: "update", memoryId, ...body },
        deskMemoryActions.update.responseSchema,
      ),
    deleteMemory: (memoryId: string) =>
      postJson(
        ep.deskMutateMemory.path,
        { action: "delete", memoryId },
        deskMemoryActions.delete.responseSchema,
      ),
    openMemoryMirror: (body: DeskOpenMemoryMirrorBody) =>
      act("open_memory_mirror", body as unknown as Record<string, unknown>),
    createSchedule: (body: DeskCreateScheduleBody) =>
      postJson(
        ep.deskMutateSchedule.path,
        { action: "create", ...body },
        deskScheduleActions.create.responseSchema,
      ),
    updateSchedule: (scheduleId: string, action: "pause" | "resume") =>
      postJson(
        ep.deskMutateSchedule.path,
        { action, scheduleId },
        deskScheduleActions[action].responseSchema,
      ),
    deleteSchedule: (scheduleId: string) =>
      postJson(
        ep.deskMutateSchedule.path,
        { action: "delete", scheduleId },
        deskScheduleActions.delete.responseSchema,
      ),
    runScheduleNow: (scheduleId: string, digestInput?: string) =>
      postJson(
        ep.deskMutateSchedule.path,
        {
          action: "run",
          scheduleId,
          ...(digestInput !== undefined ? { digestInput } : {}),
        },
        deskScheduleActions.run.responseSchema,
      ),
    subscribeEvents(handlers: DeskEventStreamHandlers, initialCursor?: DeskSseCursor): () => void {
      const controller = new AbortController();
      const cursorState: { applied: DeskSseCursor | null } = {
        applied: initialCursor ?? handlers.getCursor?.() ?? null,
      };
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
            if (attempts > 0 && !cursorState.applied) await performResync();
            attempts += 1;
            const headers: Record<string, string> = { authorization: authHeader };
            if (cursorState.applied) {
              headers["last-event-id"] =
                `${cursorState.applied.eventEpoch}:${cursorState.applied.eventCursor}`;
            }
            const res = await request(ep.deskEvents.path, {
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
            if (outcome === "cursor_reset" && !controller.signal.aborted) await performResync();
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
