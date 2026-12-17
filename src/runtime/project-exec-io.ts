import { randomUUID } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import {
  TOOL_OUTPUT_SPILL_MAX_BYTES,
  TOOL_OUTPUT_SPILL_REL_DIR,
  truncateToolOutputText,
} from "../contracts/tool-output.js";

const MAX_EXEC_SPILL_CAPTURE_BYTES = TOOL_OUTPUT_SPILL_MAX_BYTES;
const MAX_EXEC_COMBINED_LINES = 1_850;
const MAX_EXEC_COMBINED_BYTES = 44 * 1024;

export function appendBoundedStreamChunk(
  chunks: Buffer[],
  totalBytes: number,
  chunk: Buffer,
): number {
  if (totalBytes >= MAX_EXEC_SPILL_CAPTURE_BYTES) return totalBytes;
  const remaining = MAX_EXEC_SPILL_CAPTURE_BYTES - totalBytes;
  if (chunk.length <= remaining) {
    chunks.push(chunk);
    return totalBytes + chunk.length;
  }
  chunks.push(chunk.subarray(0, remaining));
  return MAX_EXEC_SPILL_CAPTURE_BYTES;
}

export function decodeBoundedUtf8Buffer(
  chunks: readonly Buffer[],
  captureTruncated: boolean,
): string {
  const buf = Buffer.concat(chunks);
  if (!captureTruncated || buf.length === 0) {
    return buf.toString("utf8");
  }
  // Drop an incomplete trailing UTF-8 codepoint created by the hard 2 MiB byte slice.
  let end = buf.length;
  let contBytes = 0;
  while (end > 0 && contBytes < 3 && ((buf[end - 1] ?? 0) & 0xc0) === 0x80) {
    end -= 1;
    contBytes += 1;
  }
  if (end > 0 && contBytes > 0) {
    const lead = buf[end - 1] ?? 0;
    const expectedLen =
      (lead & 0xe0) === 0xc0 ? 2 : (lead & 0xf0) === 0xe0 ? 3 : (lead & 0xf8) === 0xf0 ? 4 : 1;
    if (buf.length - (end - 1) < expectedLen) {
      return buf.subarray(0, end - 1).toString("utf8");
    }
  } else if (end > 0) {
    const last = buf[end - 1] ?? 0;
    if ((last & 0xe0) === 0xc0 || (last & 0xf0) === 0xe0 || (last & 0xf8) === 0xf0) {
      return buf.subarray(0, end - 1).toString("utf8");
    }
  }
  return buf.toString("utf8");
}

function spillFullExecOutput(
  rootDir: string,
  stdout: string,
  stderr: string,
): { readonly ok: true; readonly relPath: string } | { readonly ok: false } {
  try {
    const fileName = `exec-${Date.now()}-${randomUUID().slice(0, 8)}.log`;
    const spillAbs = path.join(rootDir, TOOL_OUTPUT_SPILL_REL_DIR, fileName);
    mkdirSync(path.dirname(spillAbs), { recursive: true });
    const body =
      stdout && stderr
        ? `=== STDOUT ===\n${stdout}\n=== STDERR ===\n${stderr}\n`
        : stdout || stderr;
    writeFileSync(spillAbs, body, "utf8");
    return { ok: true, relPath: `${TOOL_OUTPUT_SPILL_REL_DIR}/${fileName}` };
  } catch {
    return { ok: false };
  }
}

export function finalizeBoundedExecOutputs(
  rootDir: string,
  stdoutRaw: string,
  stderrRaw: string,
  meta?: {
    readonly stdoutCaptureTruncated?: boolean;
    readonly stderrCaptureTruncated?: boolean;
  },
): {
  readonly stdout: string;
  readonly stderr: string;
  readonly spilledOutputPath?: string;
  readonly outputTruncated: boolean;
  readonly captureTruncated: boolean;
  readonly spillFailed: boolean;
  readonly outputIncomplete: boolean;
} {
  const captureTruncated =
    meta?.stdoutCaptureTruncated === true || meta?.stderrCaptureTruncated === true;
  const stdoutProbe = truncateToolOutputText(stdoutRaw, {
    mode: "head_tail",
    maxLines: MAX_EXEC_COMBINED_LINES,
    maxBytes: MAX_EXEC_COMBINED_BYTES,
  });
  const stderrProbe = truncateToolOutputText(stderrRaw, {
    mode: "head_tail",
    maxLines: MAX_EXEC_COMBINED_LINES,
    maxBytes: MAX_EXEC_COMBINED_BYTES,
  });
  const combinedLines = stdoutProbe.totalLines + stderrProbe.totalLines;
  const combinedBytes = stdoutProbe.totalBytes + stderrProbe.totalBytes;
  if (
    !captureTruncated &&
    combinedLines <= MAX_EXEC_COMBINED_LINES &&
    combinedBytes <= MAX_EXEC_COMBINED_BYTES
  ) {
    return {
      stdout: stdoutRaw,
      stderr: stderrRaw,
      outputTruncated: false,
      captureTruncated: false,
      spillFailed: false,
      outputIncomplete: false,
    };
  }
  const spillRes = spillFullExecOutput(rootDir, stdoutRaw, stderrRaw);
  const spillRel = spillRes.ok ? spillRes.relPath : undefined;
  const spillFailed = !spillRes.ok;
  const outputIncomplete = captureTruncated || spillFailed;
  const stderrLineBudget = stderrRaw
    ? Math.max(120, Math.min(Math.floor(MAX_EXEC_COMBINED_LINES / 3), stderrProbe.totalLines))
    : 0;
  const stderrByteBudget = stderrRaw
    ? Math.max(2048, Math.min(Math.floor(MAX_EXEC_COMBINED_BYTES / 3), stderrProbe.totalBytes))
    : 0;
  const stdoutLineBudget = Math.max(200, MAX_EXEC_COMBINED_LINES - stderrLineBudget);
  const stdoutByteBudget = Math.max(4096, MAX_EXEC_COMBINED_BYTES - stderrByteBudget);
  const boundedStdout = stdoutRaw
    ? truncateToolOutputText(stdoutRaw, {
        mode: "head_tail",
        maxLines: stdoutLineBudget,
        maxBytes: stdoutByteBudget,
        ...(spillRel ? { spillRelPath: spillRel } : {}),
        ...(meta?.stdoutCaptureTruncated ? { captureTruncated: true } : {}),
        ...(spillFailed ? { spillFailed: true } : {}),
      }).text
    : "";
  const boundedStderr = stderrRaw
    ? truncateToolOutputText(stderrRaw, {
        mode: "head_tail",
        maxLines: stderrLineBudget,
        maxBytes: stderrByteBudget,
        ...(spillRel ? { spillRelPath: spillRel } : {}),
        ...(meta?.stderrCaptureTruncated ? { captureTruncated: true } : {}),
        ...(spillFailed ? { spillFailed: true } : {}),
      }).text
    : "";
  return {
    stdout: boundedStdout,
    stderr: boundedStderr,
    ...(spillRel ? { spilledOutputPath: spillRel } : {}),
    outputTruncated: true,
    captureTruncated,
    spillFailed,
    outputIncomplete,
  };
}
