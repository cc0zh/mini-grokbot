import { existsSync } from "node:fs";
import type { Hono } from "hono";
import { streamSSE } from "hono/streaming";
import type { z } from "zod";
import { deskProjectViews, httpEndpoints, type StageLoopView } from "../../shared/http.js";
import type { AttachmentCasPort } from "../infra/attachment-cas.js";
import { type DeskEventBus, EventCursorResetError } from "../infra/desk-events.js";
import { ImagePolicy } from "../infra/image-policy.js";
import type { SessionStore } from "../session/session-store.js";
import { spawnSafeChild } from "../tools/project-exec.js";
import { listWorkflowsOp } from "../workflow/workflow-runner.js";
import type { WorkflowStore } from "../workflow/workflow-store.js";
import { getSnapshotFileDiffOp } from "../workspace/snapshot-operations.js";
import type { SnapshotStore } from "../workspace/snapshot-store.js";
import { explainFileOp, listCheckpointsOp } from "../workspace/workspace-engine.js";
import {
  isBoundWorkspaceDir,
  listWorkspaceTree,
  previewWorkspaceFile,
  readWorkspaceRawFile,
  resolveSafeWorkspacePath,
} from "../workspace/workspace-fs.js";

export const MAX_IMAGE_BASE64_CHARS = 4_718_592;

export function openInOsApp(absPath: string): void {
  if (process.platform === "win32") {
    spawnSafeChild("cmd", ["/c", "start", "", absPath], {
      detached: true,
      stdio: "ignore",
      windowsHide: true,
    }).unref();
    return;
  }
  const cmd = process.platform === "darwin" ? "open" : "xdg-open";
  spawnSafeChild(cmd, [absPath], { detached: true, stdio: "ignore" }).unref();
}

export function openWorkspaceAction(
  store: SessionStore,
  env: NodeJS.ProcessEnv,
  act: { readonly topicId: string; readonly path?: string | undefined },
):
  | { status: 200; body: { opened: true; path: string } }
  | { status: 400 | 403 | 404; body: { error: { code: string } } } {
  const topic = store.transaction(() => store.getTopic(act.topicId), "BEGIN");
  if (!topic) return { status: 404, body: { error: { code: "topic_not_found" } } };
  if (!act.path?.trim()) {
    if (!isBoundWorkspaceDir(topic.workspacePath)) {
      return { status: 404, body: { error: { code: "workspace_not_bound" } } };
    }
    if (env.DESK_OPEN_DRY_RUN !== "1") openInOsApp(topic.workspacePath);
    return { status: 200, body: { opened: true, path: "" } };
  }
  const safe = resolveSafeWorkspacePath(topic.workspacePath, act.path);
  if (!safe.ok) {
    const status =
      safe.code === "desk_meta_forbidden" ? 403 : safe.code === "workspace_not_bound" ? 404 : 400;
    const code = safe.code === "path_outside_root" ? "invalid_request" : safe.code;
    return { status, body: { error: { code } } };
  }
  if (!existsSync(safe.absPath))
    return { status: 404, body: { error: { code: "file_not_found" } } };
  if (env.DESK_OPEN_DRY_RUN !== "1") openInOsApp(safe.absPath);
  return { status: 200, body: { opened: true, path: safe.relPath } };
}

const canRoundTripText = (text: string | undefined): boolean =>
  text === undefined || (!text.includes("\0") && !/\p{Surrogate}/u.test(text));

export const canRoundTripJson = (value: unknown): boolean => {
  if (typeof value === "string") return canRoundTripText(value);
  if (Array.isArray(value)) return value.every(canRoundTripJson);
  if (value && typeof value === "object") return Object.values(value).every(canRoundTripJson);
  return true;
};

export type RoundTripJsonParseResult<T> =
  | { readonly ok: true; readonly data: T }
  | { readonly ok: false; readonly reason: "invalid_request" | "precheck_rejected" };

export async function parseRoundTripJsonBody<S extends z.ZodTypeAny>(
  req: { json(): Promise<unknown> },
  schema: S,
  options?: {
    readonly fallbackOnMalformedJson?: unknown;
    readonly rejectRaw?: (rawJson: unknown) => boolean;
  },
): Promise<RoundTripJsonParseResult<z.output<S>>> {
  const rawJson = await req.json().catch(() => options?.fallbackOnMalformedJson);
  if (options?.rejectRaw?.(rawJson)) return { ok: false, reason: "precheck_rejected" };
  if (!canRoundTripJson(rawJson)) return { ok: false, reason: "invalid_request" };
  const parsed = schema.safeParse(rawJson);
  if (!parsed.success || parsed.data === null || !canRoundTripJson(parsed.data)) {
    return { ok: false, reason: "invalid_request" };
  }
  return { ok: true, data: parsed.data };
}

type AttachmentBodyParser = typeof parseRoundTripJsonBody;

function isOversizedBase64Object(rawJson: unknown): boolean {
  if (!rawJson || typeof rawJson !== "object") return false;
  const b64 = (rawJson as { dataBase64?: unknown }).dataBase64;
  return typeof b64 === "string" && b64.length > MAX_IMAGE_BASE64_CHARS + 65_536;
}

export function registerAttachmentRoutes(
  app: Hono,
  attachments: AttachmentCasPort,
  parseJsonBody: AttachmentBodyParser,
): void {
  const ep = httpEndpoints;

  app.post(ep.deskUploadAttachment.path, async (c) => {
    const declaredLen = Number(c.req.header("content-length") || "0");
    if (declaredLen > 6_000_000) {
      return c.json(
        ep.deskUploadAttachment.json[413].parse({ error: { code: "image_too_large" } }),
        413,
      );
    }
    const isJson = (c.req.header("content-type") || "").toLowerCase().includes("application/json");
    let rawBytes: Uint8Array | null = null;
    if (isJson) {
      const body = await parseJsonBody(c.req, ep.deskUploadAttachment.request.body, {
        rejectRaw: isOversizedBase64Object,
      });
      if (!body.ok) {
        return body.reason === "precheck_rejected"
          ? c.json(
              ep.deskUploadAttachment.json[413].parse({ error: { code: "image_too_large" } }),
              413,
            )
          : c.json(
              ep.deskUploadAttachment.json[400].parse({ error: { code: "invalid_request" } }),
              400,
            );
      }
      if (body.data === null) {
        return c.json(
          ep.deskUploadAttachment.json[400].parse({ error: { code: "invalid_request" } }),
          400,
        );
      }
      rawBytes = ImagePolicy.decodeBase64Payload(body.data.dataBase64);
    } else {
      const ab = await c.req.arrayBuffer().catch(() => null);
      rawBytes = ab ? new Uint8Array(ab) : null;
    }
    if (!rawBytes || rawBytes.byteLength === 0) {
      return c.json(
        ep.deskUploadAttachment.json[400].parse({ error: { code: "invalid_request" } }),
        400,
      );
    }
    const inspected = ImagePolicy.inspectRasterImage(rawBytes);
    if (!inspected.ok) {
      return inspected.code === "image_too_large"
        ? c.json(
            ep.deskUploadAttachment.json[413].parse({ error: { code: "image_too_large" } }),
            413,
          )
        : c.json(ep.deskUploadAttachment.json[400].parse({ error: { code: inspected.code } }), 400);
    }
    const meta = attachments.putVerifiedImage({
      bytes: rawBytes,
      mimeType: inspected.mimeType,
      width: inspected.width,
      height: inspected.height,
    });
    return c.json(ep.deskUploadAttachment.json[200].parse(meta), 200);
  });

  app.get(ep.deskGetAttachment.path, (c) => {
    const params = ep.deskGetAttachment.request.params.safeParse(c.req.param());
    if (!params.success) {
      return c.json(
        ep.deskGetAttachment.json[400].parse({ error: { code: "invalid_request" } }),
        400,
      );
    }
    const record = attachments.get(params.data.sha256);
    if (!record) {
      return c.json(
        ep.deskGetAttachment.json[404].parse({ error: { code: "attachment_not_found" } }),
        404,
      );
    }
    return new Response(Uint8Array.from(record.bytes), {
      status: 200,
      headers: {
        "Content-Type": record.mimeType,
        "Content-Length": String(record.byteLength),
        "Cache-Control": "no-store",
      },
    });
  });
}

export function registerWorkspaceViewRoutes(
  app: Hono,
  deps: {
    readonly store: SessionStore;
    readonly workflows: WorkflowStore;
    readonly snapshots: SnapshotStore;
    getStageLoopView(
      topicId: string,
    ): { status: 200; data: StageLoopView } | { status: 404; code: "topic_not_found" };
  },
): void {
  const ep = httpEndpoints;
  const { store, workflows, snapshots } = deps;
  const getTopic = (topicId: string) => store.transaction(() => store.getTopic(topicId), "BEGIN");
  const errPayload = (code: string) => ({ error: { code } });

  app.get(ep.deskProjectView.path, (c) => {
    const params = ep.deskProjectView.request.params.safeParse(c.req.param());
    const viewErr = (st: 400 | 403 | 404, code: string) =>
      c.json(ep.deskProjectView.json[st].parse(errPayload(code)), st);
    if (!params.success) return viewErr(404, "topic_not_found");
    const topicId = params.data.topicId;
    const view = c.req.query("view") ?? "tree";
    if (view === "tree") {
      const topic = getTopic(topicId);
      if (!topic) return viewErr(404, "topic_not_found");
      const entries = topic.workspacePath ? listWorkspaceTree(topic.workspacePath) : [];
      return c.json(
        deskProjectViews.tree.parse({ workspacePath: topic.workspacePath, entries }),
        200,
      );
    }
    if (view === "checkpoints") {
      const res = listCheckpointsOp({ store }, topicId);
      return res.status === 200
        ? c.json(deskProjectViews.checkpoints.parse(res.data), 200)
        : viewErr(404, res.code);
    }
    if (view === "stage-loop") {
      const res = deps.getStageLoopView(topicId);
      return res.status === 200
        ? c.json(deskProjectViews["stage-loop"].parse(res.data), 200)
        : viewErr(404, res.code);
    }
    if (view === "explain") {
      const res = explainFileOp({ store }, topicId, c.req.query("path") ?? "");
      return res.status === 200
        ? c.json(deskProjectViews.explain.parse(res.data), 200)
        : viewErr(res.status, res.code);
    }
    if (view === "workflows") {
      const res = listWorkflowsOp({ store, workflows }, topicId);
      return res.status === 200
        ? c.json(deskProjectViews.workflows.parse(res.data), 200)
        : viewErr(404, res.code);
    }
    if (view === "snapshot-diff") {
      const snapshotId = (c.req.query("snapshotId") ?? "").trim();
      const against = c.req.query("against");
      if (!snapshotId || (against !== undefined && against !== "base" && against !== "live")) {
        return viewErr(400, "invalid_request");
      }
      const res = getSnapshotFileDiffOp(
        { store, snapshots },
        {
          topicId,
          snapshotId,
          path: c.req.query("path") ?? "",
          ...(against ? { against } : {}),
        },
      );
      return res.ok
        ? c.json(deskProjectViews["snapshot-diff"].parse(res.diff), 200)
        : viewErr(res.status, res.code);
    }
    return viewErr(400, "invalid_request");
  });

  app.get(ep.deskWorkspaceFile.path, (c) => {
    const params = ep.deskWorkspaceFile.request.params.safeParse(c.req.param());
    const fileErr = (st: 400 | 403 | 404, code: string) =>
      c.json(ep.deskWorkspaceFile.json[st].parse(errPayload(code)), st);
    const topic = params.success ? getTopic(params.data.topicId) : null;
    if (!topic) return fileErr(404, "topic_not_found");
    if (!topic.workspacePath) return fileErr(404, "workspace_not_bound");
    const relPath = c.req.query("path") ?? "";
    const statusFor = (code: string): 400 | 403 | 404 =>
      code === "desk_meta_forbidden" ? 403 : code === "invalid_path" ? 400 : 404;
    if (c.req.query("raw") === "1") {
      const raw = readWorkspaceRawFile(topic.workspacePath, relPath);
      if (!raw.ok) return fileErr(statusFor(raw.code), raw.code);
      return new Response(new Uint8Array(raw.bytes), {
        status: 200,
        headers: { "Content-Type": raw.contentType, "Cache-Control": "no-store" },
      });
    }
    const res = previewWorkspaceFile(topic.workspacePath, topic.id, relPath);
    return res.ok
      ? c.json(
          ep.deskWorkspaceFile.json[200].parse({
            workspacePath: topic.workspacePath,
            preview: res.preview,
          }),
          200,
        )
      : fileErr(statusFor(res.code), res.code);
  });
}

export function registerDeskEventStreamRoute(
  app: Hono,
  events: DeskEventBus,
  shutdownSignal: AbortSignal,
): void {
  const ep = httpEndpoints;
  const errPayload = (code: string) => ({ error: { code } });

  app.get(ep.deskEvents.path, (c) => {
    const headers = ep.deskEvents.request.headers.safeParse(c.req.header());
    const lastEventId = headers.success ? headers.data["last-event-id"] : undefined;
    const match = lastEventId?.match(/^(?:([^:]+):)?(\d+)$/);
    if (!headers.success || (lastEventId !== undefined && !match)) {
      return c.json(ep.deskEvents.json[400].parse(errPayload("invalid_event_cursor")), 400);
    }
    const epoch = match?.[1];
    const cursor = match ? Number(match[2]) : 0;
    if (!Number.isSafeInteger(cursor) || !events.accepts(epoch, cursor)) {
      return c.json(ep.deskEvents.json[409].parse(errPayload("event_cursor_reset")), 409);
    }
    const response = streamSSE(c, async (stream) => {
      const disconnected = new AbortController();
      stream.onAbort(disconnected.abort.bind(disconnected));
      const signal = AbortSignal.any([disconnected.signal, shutdownSignal]);
      await stream.write(": connected\n\n");
      try {
        for await (const frame of events.follow(cursor, signal, {
          strictCursor: epoch !== undefined,
        })) {
          if (frame) {
            await stream.writeSSE({
              id: `${events.eventEpoch}:${frame.id}`,
              event: frame.event,
              data: JSON.stringify(frame.data),
            });
          } else {
            await stream.write(": keepalive\n\n");
          }
        }
      } catch (err) {
        if (err instanceof EventCursorResetError) {
          await stream.write(": event_cursor_reset\n\n");
          return;
        }
        throw err;
      }
    });
    response.headers.set("Cache-Control", "no-store");
    return response;
  });
}
