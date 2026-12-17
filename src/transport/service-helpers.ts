import { createHash } from "node:crypto";
import type { z } from "zod";
import type { AttachmentCasPort } from "../contracts/attachment-port.js";
import type { ScheduleExternalProbePort } from "../contracts/schedule-probe-port.js";
import type { EditProjectFileInput } from "../contracts/workspace-edit-types.js";
import type { CowReadonlyMount } from "../contracts/workspace-schemas.js";
import { ImagePolicy } from "../governance/image-policy.js";
import { runProjectScript, spawnSafeChild } from "../runtime/project-exec.js";
import {
  createHttpScheduleExternalProbe,
  type HttpScheduleExternalProbeOptions,
} from "../runtime/schedule-external-probe.js";
import { resolveVerifiedCowSandboxMounts } from "../state/workspace-cow-sandbox.js";
import {
  computeManifestTreeSha256,
  editWorkspaceFile,
  isBoundWorkspaceDir,
  listWorkspaceTree,
  previewWorkspaceFile,
  readWorkspaceFileRange,
  readWorkspaceRawFile,
  scanWorkspaceManifest,
  writeWorkspaceFile,
} from "../state/workspace-fs.js";
import { findWorkspaceFiles, grepWorkspaceFiles } from "../state/workspace-query.js";

const RASTER_IMAGE_EXTS = new Set([".png", ".jpg", ".jpeg", ".webp", ".gif"]);
const MAX_SVG_PREVIEW_BYTES = 256 * 1024;
const HEADER_PROBE_BYTES = 65_536;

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

export function resolveConfiguredExternalProbe(
  env: NodeJS.ProcessEnv,
  externalProbe?: ScheduleExternalProbePort,
  externalProbeOptions?: HttpScheduleExternalProbeOptions,
): ScheduleExternalProbePort | undefined {
  if (externalProbe) return externalProbe;
  if (externalProbeOptions) return createHttpScheduleExternalProbe(externalProbeOptions);
  const rawUrls = env.DESK_SCHEDULE_PROBE_URLS?.trim() ?? "";
  const enabledByEnv = env.DESK_ENABLE_HTTP_EXTERNAL_PROBE?.trim() === "1";
  if (!rawUrls && !enabledByEnv) return undefined;
  const urls = rawUrls
    ? rawUrls
        .split(/[\s,]+/)
        .map((u) => u.trim())
        .filter(Boolean)
    : undefined;
  const parsedTimeout = Number.parseInt(env.DESK_SCHEDULE_PROBE_TIMEOUT_MS?.trim() ?? "", 10);
  return createHttpScheduleExternalProbe({
    ...(urls?.length ? { urls } : {}),
    ...(Number.isFinite(parsedTimeout) && parsedTimeout > 0 ? { timeoutMs: parsedTimeout } : {}),
  });
}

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

function readSvgTextPreview(wp: string, relPath: string): unknown {
  const raw = readWorkspaceRawFile(wp, relPath, { maxBytes: MAX_SVG_PREVIEW_BYTES + 1 });
  if (!raw.ok) return raw;
  const truncated = raw.size > MAX_SVG_PREVIEW_BYTES;
  const content = (truncated ? raw.bytes.subarray(0, MAX_SVG_PREVIEW_BYTES) : raw.bytes).toString(
    "utf8",
  );
  return {
    ok: true,
    preview: {
      previewKind: "text" as const,
      path: raw.path,
      size: raw.size,
      mtimeMs: raw.mtimeMs,
      content,
      truncated,
    },
    totalLines: content.length === 0 ? 0 : content.split(/\r?\n/).length,
  };
}

function readRasterProjectImage(params: {
  readonly wp: string;
  readonly relPath: string;
  readonly supportsVision: boolean;
  readonly attachmentCas?: AttachmentCasPort | undefined;
  readonly head: Extract<ReturnType<typeof readWorkspaceRawFile>, { ok: true }>;
  readonly raster: ReturnType<typeof ImagePolicy.inspectRasterImage>;
}): unknown {
  const { wp, relPath, supportsVision, attachmentCas, head, raster } = params;
  const baseMeta = {
    ok: true,
    kind: "image",
    path: head.path,
    mimeType: raster.mimeType,
    width: raster.width,
    height: raster.height,
    bytes: head.size,
  };
  if (!supportsVision) {
    return { ...baseMeta, visionInjected: false, note: "Current model has vision disabled" };
  }
  if (!raster.ok) {
    return {
      ...baseMeta,
      visionInjected: false,
      limitExceeded: raster.code,
      note: `Image (${raster.width}x${raster.height}, ${head.size} bytes) exceeds vision limits (max 2000x2000px, <=32MP, <=3538944 bytes). Adjust viewport or downscale via script before reading.`,
    };
  }
  const raw = readWorkspaceRawFile(wp, relPath);
  if (!raw.ok) return raw;
  const verified = ImagePolicy.inspectRasterImage(raw.bytes);
  if (!verified.ok) {
    return {
      ok: true,
      kind: "image",
      path: raw.path,
      mimeType: verified.mimeType,
      width: verified.width,
      height: verified.height,
      bytes: raw.bytes.byteLength,
      visionInjected: false,
      limitExceeded: verified.code,
      note: verified.reason,
    };
  }
  const sha256 = attachmentCas
    ? attachmentCas.putVerifiedImage({
        bytes: raw.bytes,
        mimeType: verified.mimeType,
        width: verified.width,
        height: verified.height,
      }).sha256
    : createHash("sha256").update(raw.bytes).digest("hex");
  return {
    __deskToolImage: { mimeType: verified.mimeType, data: raw.bytes.toString("base64") },
    meta: {
      ok: true,
      kind: "image",
      path: raw.path,
      mimeType: verified.mimeType,
      width: verified.width,
      height: verified.height,
      bytes: raw.bytes.byteLength,
      casSha256: sha256,
      casRef: `cas:${sha256}`,
      visionInjected: true,
    },
  };
}

export function readProjectFileWithVision(params: {
  readonly topicId: string;
  readonly wp: string | null;
  readonly relPath: string;
  readonly env: NodeJS.ProcessEnv;
  readonly attachmentCas?: AttachmentCasPort | undefined;
  readonly options?: { offset?: number; limit?: number; supportsVision?: boolean } | undefined;
}): unknown {
  const { topicId, wp, relPath, env, attachmentCas, options } = params;
  if (!wp) return { ok: false, code: "workspace_not_bound" };
  const head = readWorkspaceRawFile(wp, relPath, { maxBytes: HEADER_PROBE_BYTES });
  if (!head.ok) return head;
  const raster = ImagePolicy.inspectRasterImage(head.bytes, head.size);
  if (raster.matchedRasterHeader) {
    return readRasterProjectImage({
      wp,
      relPath,
      supportsVision: options?.supportsVision ?? ImagePolicy.resolveVisionSupport(env),
      attachmentCas,
      head,
      raster,
    });
  }
  if (!raster.isSvgText && RASTER_IMAGE_EXTS.has(head.ext)) {
    return {
      ok: false,
      code: "unsupported_image_format",
      path: head.path,
      bytes: head.size,
      note: raster.reason,
    };
  }
  if (options?.offset !== undefined || options?.limit !== undefined) {
    return readWorkspaceFileRange(wp, relPath, options);
  }
  if (head.ext === ".svg" || raster.isSvgText) return readSvgTextPreview(wp, relPath);
  const res = previewWorkspaceFile(wp, topicId, relPath);
  if (res.ok && "content" in res.preview) {
    const c = res.preview.content;
    return { ...res, totalLines: c.length === 0 ? 0 : c.split(/\r?\n/).length };
  }
  return res;
}

export function createWorkspaceHooks(env: NodeJS.ProcessEnv, attachmentCas?: AttachmentCasPort) {
  return {
    listProjectFiles: (_topicId: string, wp: string | null) =>
      isBoundWorkspaceDir(wp)
        ? { ok: true, entries: listWorkspaceTree(wp) }
        : { ok: false, code: "workspace_not_bound" },
    readProjectFile: (
      topicId: string,
      wp: string | null,
      relPath: string,
      options?: { offset?: number; limit?: number; supportsVision?: boolean },
    ) => readProjectFileWithVision({ topicId, wp, relPath, env, attachmentCas, options }),
    writeProjectFile: (_topicId: string, wp: string | null, relPath: string, content: string) =>
      wp ? writeWorkspaceFile(wp, relPath, content) : { ok: false, code: "workspace_not_bound" },
    editProjectFile: (_topicId: string, wp: string | null, input: EditProjectFileInput) =>
      wp ? editWorkspaceFile(wp, input.path, input) : { ok: false, code: "workspace_not_bound" },
    grepProjectFiles: (
      _topicId: string,
      wp: string | null,
      input: {
        pattern: string;
        path?: string;
        glob?: string;
        caseSensitive?: boolean;
        maxResults?: number;
      },
    ) => (wp ? grepWorkspaceFiles(wp, input) : { ok: false, code: "workspace_not_bound" }),
    findProjectFiles: (
      _topicId: string,
      wp: string | null,
      input: { pattern?: string; path?: string; maxResults?: number },
    ) => (wp ? findWorkspaceFiles(wp, input) : { ok: false, code: "workspace_not_bound" }),
    runProjectScript: async (
      wp: string | null,
      input: {
        command: string;
        args?: string[];
        cwd?: string;
        timeoutMs?: number;
        signal?: AbortSignal;
        executionRootDir?: string | null;
        readonlyMounts?: readonly CowReadonlyMount[];
        activatedGlobalSkillDirs?: readonly string[];
      },
    ) => {
      const execRoot =
        input.executionRootDir && input.executionRootDir.length > 0 ? input.executionRootDir : wp;
      const readonlyMounts = input.readonlyMounts ?? resolveVerifiedCowSandboxMounts(execRoot, wp);
      const result = await runProjectScript({
        rootDir: execRoot,
        ...(readonlyMounts.length > 0 ? { readonlyMounts } : {}),
        command: input.command,
        ...(input.args ? { args: input.args } : {}),
        ...(input.cwd ? { cwd: input.cwd } : {}),
        ...(input.timeoutMs !== undefined ? { timeoutMs: input.timeoutMs } : {}),
        ...(input.signal ? { signal: input.signal } : {}),
        ...(input.activatedGlobalSkillDirs
          ? { activatedGlobalSkillDirs: input.activatedGlobalSkillDirs }
          : {}),
        env,
      });
      if (execRoot && isBoundWorkspaceDir(execRoot) && result.code !== "workspace_not_bound") {
        return {
          ...result,
          postExecTreeSha256: computeManifestTreeSha256(scanWorkspaceManifest(execRoot)),
        };
      }
      return result;
    },
  };
}
