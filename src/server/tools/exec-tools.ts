import { randomUUID } from "node:crypto";
import { closeSync, existsSync, mkdirSync, openSync, statSync, writeSync } from "node:fs";
import path from "node:path";
import {
  resolveExecArgv,
  spawnSafeChild,
  TOOL_OUTPUT_MAX_BYTES,
  TOOL_OUTPUT_MAX_LINES,
  TOOL_OUTPUT_SPILL_REL_DIR,
  terminateProcessTree,
} from "../infra/exec-argv.js";
import { computeWorkspaceTreeSha256 } from "../workspace.js";
import type { ToolDefinition } from "./types.js";
import { resolveSafeWorkspacePath } from "./workspace-tools.js";

const TOOL_OUTPUT_SPILL_MAX_BYTES = 1024 * 1024;
const STREAM_MEM_CAP_BYTES = TOOL_OUTPUT_MAX_BYTES * 4;
const HEAD_BYTES = Math.floor(TOOL_OUTPUT_MAX_BYTES / 2);
const TAIL_BYTES = Math.floor(TOOL_OUTPUT_MAX_BYTES / 2);

class BoundedStreamBuffer {
  private totalBytes = 0;
  private memBytes = 0;
  private headBuf = Buffer.alloc(0);
  private tailBuf = Buffer.alloc(0);
  private fullChunks: Buffer[] = [];
  private spillFd: number | null = null;
  private spillRelPath: string | null = null;
  private spillBytesWritten = 0;
  private spilled = false;

  constructor(private readonly workspacePath: string) {}

  get wasSpilled(): boolean {
    return this.spilled;
  }

  get spilledPath(): string | undefined {
    return this.spillRelPath ?? undefined;
  }

  get bytesReceived(): number {
    return this.totalBytes;
  }

  private ensureSpillFile(): void {
    if (this.spillFd !== null) return;
    const spillDir = path.join(path.resolve(this.workspacePath), TOOL_OUTPUT_SPILL_REL_DIR);
    mkdirSync(spillDir, { recursive: true });
    const fileName = `exec-${Date.now()}-${randomUUID().slice(0, 8)}.log`;
    this.spillRelPath = `${TOOL_OUTPUT_SPILL_REL_DIR}/${fileName}`;
    this.spillFd = openSync(path.join(spillDir, fileName), "w");
    this.spilled = true;
    for (const chunk of this.fullChunks) {
      this.writeSpill(chunk);
    }
    this.fullChunks = [];
  }

  private writeSpill(chunk: Buffer): void {
    if (this.spillFd === null) return;
    const remaining = TOOL_OUTPUT_SPILL_MAX_BYTES - this.spillBytesWritten;
    if (remaining <= 0) return;
    const slice = chunk.byteLength > remaining ? chunk.subarray(0, remaining) : chunk;
    writeSync(this.spillFd, slice);
    this.spillBytesWritten += slice.byteLength;
    if (this.spillBytesWritten >= TOOL_OUTPUT_SPILL_MAX_BYTES) {
      const note = Buffer.from(`\n... [spill capped at ${TOOL_OUTPUT_SPILL_MAX_BYTES} bytes]`);
      writeSync(this.spillFd, note);
    }
  }

  push(chunk: Buffer): void {
    if (chunk.byteLength === 0) return;
    this.totalBytes += chunk.byteLength;

    if (this.headBuf.byteLength < HEAD_BYTES) {
      const need = HEAD_BYTES - this.headBuf.byteLength;
      this.headBuf = Buffer.concat([this.headBuf, chunk.subarray(0, need)]);
    }
    if (chunk.byteLength >= TAIL_BYTES) {
      this.tailBuf = Buffer.from(chunk.subarray(chunk.byteLength - TAIL_BYTES));
    } else {
      const combined = Buffer.concat([this.tailBuf, chunk]);
      this.tailBuf =
        combined.byteLength > TAIL_BYTES
          ? combined.subarray(combined.byteLength - TAIL_BYTES)
          : combined;
    }

    if (this.spilled) {
      this.writeSpill(chunk);
      return;
    }

    this.fullChunks.push(chunk);
    this.memBytes += chunk.byteLength;
    if (this.memBytes > STREAM_MEM_CAP_BYTES) {
      this.ensureSpillFile();
    }
  }

  finalize(): { text: string; truncated: boolean; spilledOutputPath?: string; rawFull?: string } {
    if (this.spillFd !== null) {
      try {
        closeSync(this.spillFd);
      } catch {
        // ignore close error
      }
      this.spillFd = null;
    }

    if (this.spilled && this.spillRelPath) {
      const headText = this.headBuf.toString("utf8");
      const tailText = this.tailBuf.toString("utf8");
      const headLines = headText.split(/\r?\n/).slice(0, 60).join("\n");
      const tailLines = tailText.split(/\r?\n/).slice(-60).join("\n");
      return {
        text: [
          headLines,
          `\n... [output truncated: streamed ${this.totalBytes} bytes; full log saved to ${this.spillRelPath}] ...\n`,
          tailLines,
        ].join("\n"),
        truncated: true,
        spilledOutputPath: this.spillRelPath,
      };
    }

    const full = Buffer.concat(this.fullChunks).toString("utf8");
    this.fullChunks = [];
    const lines = full.split(/\r?\n/);
    const byteLen = Buffer.byteLength(full, "utf8");
    if (lines.length <= TOOL_OUTPUT_MAX_LINES && byteLen <= TOOL_OUTPUT_MAX_BYTES) {
      return { text: full, truncated: false, rawFull: full };
    }

    this.ensureSpillFile();
    const fullBuf = Buffer.from(full, "utf8");
    this.writeSpill(fullBuf);
    if (this.spillFd !== null) {
      try {
        closeSync(this.spillFd);
      } catch {
        // ignore close error
      }
      this.spillFd = null;
    }
    const spillRel = this.spillRelPath ?? "";
    const headLines = lines.slice(0, 60).join("\n");
    const tailLines = lines.slice(-60).join("\n");
    return {
      text: [
        headLines,
        `\n... [output truncated: ${lines.length} lines, ${byteLen} bytes; full log saved to ${spillRel}] ...\n`,
        tailLines,
      ].join("\n"),
      truncated: true,
      spilledOutputPath: spillRel,
      rawFull: full,
    };
  }
}

function runDirectScript(params: {
  workspacePath: string;
  cwd?: string;
  command: string;
  args: string[];
  signal: AbortSignal;
}): Promise<{
  ok: boolean;
  exitCode: number;
  stdoutPreview: string;
  stderrPreview: string;
  outputText: string;
  truncated: boolean;
  spilledOutputPath?: string;
  timedOut: boolean;
}> {
  const cwdPath = params.cwd
    ? path.resolve(params.workspacePath, params.cwd)
    : path.resolve(params.workspacePath);
  return new Promise((resolve) => {
    const child = spawnSafeChild(params.command, params.args, {
      cwd: cwdPath,
      stdio: ["ignore", "pipe", "pipe"],
    });
    const combinedBuf = new BoundedStreamBuffer(params.workspacePath);
    const errPreviewChunks: Buffer[] = [];
    let errPreviewBytes = 0;
    let outPreviewChunks: Buffer[] = [];
    let outPreviewBytes = 0;
    let wroteStderrHeader = false;
    let settled = false;

    const onAbort = () => terminateProcessTree(child);
    if (params.signal.aborted) {
      onAbort();
    } else {
      params.signal.addEventListener("abort", onAbort, { once: true });
    }

    const finish = (ok: boolean, exitCode: number, extraError?: string) => {
      if (settled) return;
      settled = true;
      params.signal.removeEventListener("abort", onAbort);
      if (extraError) {
        combinedBuf.push(Buffer.from(extraError, "utf8"));
      }
      const fin = combinedBuf.finalize();
      const stdoutPreview = Buffer.concat(outPreviewChunks).toString("utf8");
      const stderrPreview = `${Buffer.concat(errPreviewChunks).toString("utf8")}${extraError ?? ""}`;
      outPreviewChunks = [];
      resolve({
        ok,
        exitCode,
        stdoutPreview,
        stderrPreview,
        outputText: fin.text,
        truncated: fin.truncated,
        ...(fin.spilledOutputPath ? { spilledOutputPath: fin.spilledOutputPath } : {}),
        timedOut: params.signal.aborted,
      });
    };

    child.stdout?.on("data", (c: Buffer) => {
      combinedBuf.push(c);
      if (outPreviewBytes < TOOL_OUTPUT_MAX_BYTES) {
        const rem = TOOL_OUTPUT_MAX_BYTES - outPreviewBytes;
        const slice = c.byteLength > rem ? c.subarray(0, rem) : c;
        outPreviewChunks.push(slice);
        outPreviewBytes += slice.byteLength;
      }
    });
    child.stderr?.on("data", (c: Buffer) => {
      if (!wroteStderrHeader) {
        wroteStderrHeader = true;
        combinedBuf.push(Buffer.from("\n[stderr]\n", "utf8"));
      }
      combinedBuf.push(c);
      if (errPreviewBytes < TOOL_OUTPUT_MAX_BYTES) {
        const rem = TOOL_OUTPUT_MAX_BYTES - errPreviewBytes;
        const slice = c.byteLength > rem ? c.subarray(0, rem) : c;
        errPreviewChunks.push(slice);
        errPreviewBytes += slice.byteLength;
      }
    });
    child.on("error", (err) => {
      finish(false, -1, err.message);
    });
    child.on("close", (code) => {
      const exitCode = code ?? -1;
      finish(exitCode === 0, exitCode);
    });
  });
}

export const runProjectScriptTool: ToolDefinition = {
  declaration: {
    name: "run_project_script",
    description: "Execute a project command directly without a shell (shell: false argv).",
    mutates: true,
    parameters: {
      type: "object",
      properties: {
        command: { type: "string" },
        args: { type: "array", items: { type: "string" } },
        cwd: { type: "string" },
      },
      required: ["command"],
    },
  },
  async execute(args, ctx, { fail }) {
    const rawCommand = String(args.command ?? "");
    const rawArgs = Array.isArray(args.args) ? args.args.map(String) : undefined;
    const cwdArg = typeof args.cwd === "string" && args.cwd.trim() ? args.cwd.trim() : undefined;
    const parsed = resolveExecArgv(rawCommand, rawArgs);
    if (!parsed.ok) {
      return fail(parsed.message, parsed.code);
    }
    let resolvedCwd: string | undefined;
    if (cwdArg) {
      const cwdCheck = resolveSafeWorkspacePath(ctx.workspacePath, cwdArg, {
        forWrite: false,
        allowRoot: true,
      });
      if (!cwdCheck.ok) return fail(cwdCheck.reason, cwdCheck.code);
      if (!existsSync(cwdCheck.absPath) || !statSync(cwdCheck.absPath).isDirectory()) {
        return fail(`cwd "${cwdArg}" does not exist or is not a directory.`, "invalid_path");
      }
      resolvedCwd = cwdCheck.absPath;
    }

    if (ctx.externalTape?.resolveProjectScript) {
      const taped = ctx.externalTape.resolveProjectScript({
        command: parsed.rawBin,
        args: parsed.argList,
        ...(cwdArg ? { cwd: cwdArg } : {}),
      }) as {
        ok: boolean;
        exitCode?: number;
        stdout?: string;
        stderr?: string;
        timedOut?: boolean;
        code?: string;
      };
      const treeSha = await computeWorkspaceTreeSha256(ctx.workspacePath);
      ctx.onScriptExecuted?.({
        command: parsed.rawBin,
        args: parsed.argList,
        result: { ...taped, postExecTreeSha256: treeSha },
      });
      return {
        content: JSON.stringify({ ...taped, postExecTreeSha256: treeSha }),
        isError: !taped.ok,
      };
    }

    const execRes = await runDirectScript({
      workspacePath: ctx.workspacePath,
      ...(resolvedCwd ? { cwd: resolvedCwd } : {}),
      command: parsed.rawBin,
      args: parsed.argList,
      signal: ctx.signal,
    });
    const treeSha = await computeWorkspaceTreeSha256(ctx.workspacePath);
    ctx.onScriptExecuted?.({
      command: parsed.rawBin,
      args: parsed.argList,
      result: {
        ok: execRes.ok,
        exitCode: execRes.exitCode,
        stdout: execRes.stdoutPreview,
        stderr: execRes.stderrPreview,
        timedOut: execRes.timedOut,
        outputTruncated: execRes.truncated,
        ...(execRes.spilledOutputPath ? { spilledOutputPath: execRes.spilledOutputPath } : {}),
        postExecTreeSha256: treeSha,
      },
    });
    const payload = {
      ok: execRes.ok,
      exitCode: execRes.exitCode,
      timedOut: execRes.timedOut,
      outputTruncated: execRes.truncated,
      ...(execRes.spilledOutputPath ? { spilledOutputPath: execRes.spilledOutputPath } : {}),
      postExecTreeSha256: treeSha,
      output: execRes.outputText,
    };
    return { content: JSON.stringify(payload), isError: !execRes.ok };
  },
};

export const execTools: readonly ToolDefinition[] = [runProjectScriptTool];
