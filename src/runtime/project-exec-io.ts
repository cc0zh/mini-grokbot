import { randomUUID } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { TOOL_OUTPUT_SPILL_REL_DIR, truncateToolOutputText } from "../contracts/index.js";

const MAX_EXEC_SPILL_CAPTURE_BYTES = 2 * 1024 * 1024;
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

function spillFullExecOutput(rootDir: string, stdout: string, stderr: string): string | undefined {
  try {
    const fileName = `exec-${Date.now()}-${randomUUID().slice(0, 8)}.log`;
    const spillAbs = path.join(rootDir, TOOL_OUTPUT_SPILL_REL_DIR, fileName);
    mkdirSync(path.dirname(spillAbs), { recursive: true });
    const body =
      stdout && stderr
        ? `=== STDOUT ===\n${stdout}\n=== STDERR ===\n${stderr}\n`
        : stdout || stderr;
    writeFileSync(spillAbs, body, "utf8");
    return `${TOOL_OUTPUT_SPILL_REL_DIR}/${fileName}`;
  } catch {
    return undefined;
  }
}

export function finalizeBoundedExecOutputs(
  rootDir: string,
  stdoutRaw: string,
  stderrRaw: string,
): { stdout: string; stderr: string; spilledOutputPath?: string } {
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
  if (combinedLines <= MAX_EXEC_COMBINED_LINES && combinedBytes <= MAX_EXEC_COMBINED_BYTES) {
    return { stdout: stdoutRaw, stderr: stderrRaw };
  }
  const spillRel = spillFullExecOutput(rootDir, stdoutRaw, stderrRaw);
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
      }).text
    : "";
  const boundedStderr = stderrRaw
    ? truncateToolOutputText(stderrRaw, {
        mode: "head_tail",
        maxLines: stderrLineBudget,
        maxBytes: stderrByteBudget,
        ...(spillRel ? { spillRelPath: spillRel } : {}),
      }).text
    : "";
  return {
    stdout: boundedStdout,
    stderr: boundedStderr,
    ...(spillRel ? { spilledOutputPath: spillRel } : {}),
  };
}
