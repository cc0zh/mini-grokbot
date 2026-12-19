import { randomUUID } from "node:crypto";
import { Worker } from "node:worker_threads";
import { type Clock, systemClock, type UnrefTimer } from "../../infra/timers.js";
import {
  type ChildRecord,
  childFailure,
  PTC_LIMITS,
  type PtcChildResult,
  type PtcError,
  type PtcExecution,
  type PtcHostPort,
  type PtcInbound,
  type PtcLimits,
  type PtcOutbound,
  type PtcStart,
  type PtcTool,
  type PtcWrite,
  programWallClock,
  utf8Prefix,
} from "./contracts.js";
import { createGuestSetup } from "./guest-setup.js";
import { PtcSubcallScheduler } from "./subcall-scheduler.js";
import { PTC_DIRECT_ONLY } from "./tool-sdk.js";

interface Program {
  readonly code: string;
  readonly parentToolCallId: string;
  readonly tools: readonly PtcTool[];
  readonly directOnly?: readonly string[];
  readonly host: PtcHostPort;
  readonly signal?: AbortSignal;
  readonly timeoutMs?: number;
  readonly clock?: Clock;
  readonly workerUrl?: URL;
  readonly limits?: Partial<PtcLimits>;
  onDraining?(done: Promise<void>): void;
}

type Terminal = Extract<PtcOutbound, { type: "end" }>;
const safeName = (name: string) =>
  name.length > 0 && !["constructor", "__proto__", "prototype"].includes(name);
function parseArgs(json: string) {
  const args: unknown = JSON.parse(json);
  const validate = (value: unknown, depth: number): boolean => {
    if (depth > 100) return false;
    if (value === null || typeof value !== "object")
      return typeof value !== "number" || Number.isFinite(value);
    if (Array.isArray(value)) return value.every((item) => validate(item, depth + 1));
    return Object.entries(value).every(([key, item]) => safeName(key) && validate(item, depth + 1));
  };
  if (!args || typeof args !== "object" || Array.isArray(args) || !validate(args, 0))
    throw new Error("Expected JSON arguments with safe property names");
  return args as Record<string, unknown>;
}

function workerEntry() {
  return new URL(
    import.meta.url.endsWith(".ts") ? "./quickjs-worker.ts" : "./quickjs-worker.js",
    import.meta.url,
  );
}

class PtcProgram {
  private readonly input: Program;
  private readonly clock: Clock;
  private readonly limits: PtcLimits;
  private readonly scheduler: PtcSubcallScheduler;
  private readonly tools = new Map<string, PtcTool>();
  private readonly directOnly: ReadonlySet<string>;
  private readonly calls = new Map<number, ChildRecord>();
  private readonly replies = new Map<number, number>();
  private readonly staged = new Map<string, PtcWrite>();
  private readonly diagnostics: string[] = [];
  private readonly stopWord = new Int32Array(new SharedArrayBuffer(4));
  private readonly index: PtcStart["index"];
  private worker?: Worker;
  private console = "";
  private consoleTruncated = false;
  private pendingBytes = 0;
  private terminal?: Terminal;
  private stopped?: PtcError;
  private exited = false;
  private drained = false;
  private done = false;
  private terminated = false;
  private wallTimer?: UnrefTimer;
  private graceTimer?: UnrefTimer;
  private computeTimer?: UnrefTimer;
  private computeMs = 0;
  private deadline = 0;
  private approvals = 0;
  private pausedAt = 0;
  private resolveResult!: (result: PtcExecution) => void;

  constructor(input: Program) {
    this.input = input;
    this.clock = input.clock ?? systemClock;
    this.limits = {
      ...PTC_LIMITS,
      maxWallClockMs: programWallClock(input.timeoutMs),
      ...input.limits,
    };
    this.scheduler = new PtcSubcallScheduler(this.limits.maxConcurrentToolCalls);
    this.directOnly = new Set([...PTC_DIRECT_ONLY, ...(input.directOnly ?? [])]);
    for (const tool of input.tools) {
      if (this.directOnly.has(tool.name)) continue;
      if (!safeName(tool.name) || this.tools.has(tool.name))
        throw new Error("Invalid PTC tool catalog");
      this.tools.set(tool.name, tool);
    }
    this.index = input.host.store?.index() ?? [];
  }
  run() {
    return new Promise<PtcExecution>((resolve) => {
      this.resolveResult = resolve;
      const { input, limits } = this;
      const tools = [...this.tools.keys()].sort();
      const data: PtcStart = {
        code: input.code,
        tools,
        setup: createGuestSetup(
          tools,
          [...this.directOnly].sort(),
          limits.maxKeyLength,
          tools.filter((name) => this.tools.get(name)?.hidden),
        ),
        limits,
        index: this.index,
        stop: this.stopWord.buffer as SharedArrayBuffer,
      };
      this.deadline = this.clock.nowPerfMs() + limits.maxWallClockMs;
      if (input.signal?.aborted) {
        this.exited = true;
        this.onAbort();
        return;
      }
      input.signal?.addEventListener("abort", this.onAbort, { once: true });
      this.armWallTimer();
      try {
        const worker = new Worker(input.workerUrl ?? workerEntry(), {
          workerData: data,
          execArgv: [],
          env: {},
          name: "ptc-quickjs",
        });
        this.worker = worker;
        worker.on("error", this.onError);
        worker.on("messageerror", this.onError);
        worker.on("message", (message: PtcOutbound) => {
          try {
            this.receive(message);
          } catch (error) {
            this.onError(error);
          }
        });
        worker.on("exit", (code) => {
          this.exited = true;
          if (!this.stopped && (code !== 0 || !this.terminal))
            this.onError(new Error(`PTC worker exited with code ${code}`));
          this.finish();
        });
      } catch (error) {
        this.exited = true;
        this.onError(error);
      }
    });
  }

  private post(message: PtcInbound) {
    if (!this.done && !this.exited) this.worker?.postMessage(message);
  }
  private readonly onError = (error: unknown) =>
    this.stop({ code: "worker_error", message: utf8Prefix(String(error), 1024) });
  private readonly onAbort = () => this.stop({ code: "cancelled", message: "PTC cancelled" });
  private readonly onWall = () =>
    this.stop({ code: "wall_clock_exceeded", message: "PTC wall clock expired" });
  private readonly onCompute = () =>
    this.stop({ code: "compute_budget_exceeded", message: "JavaScript compute budget exceeded" });

  private armWallTimer() {
    this.wallTimer?.clear();
    if (!this.approvals && !this.done && !this.stopped)
      this.wallTimer = this.clock.timer(
        this.onWall,
        Math.max(0, this.deadline - this.clock.nowPerfMs()),
      );
  }
  private async waitForApproval<T>(promise: Promise<T>) {
    if (this.approvals++ === 0) {
      this.wallTimer?.clear();
      this.pausedAt = this.clock.nowPerfMs();
    }
    try {
      return await promise;
    } finally {
      if (--this.approvals === 0) {
        this.deadline += this.clock.nowPerfMs() - this.pausedAt;
        this.armWallTimer();
      }
    }
  }

  private receive(message: PtcOutbound) {
    if (this.done) return;
    if (message.type === "diagnostic") {
      this.diagnostics.push(message.message);
      console.warn("PTC teardown", message.message);
      return;
    }
    if (message.type === "load") {
      this.load(message);
      return;
    }
    if (message.type === "console") {
      if (this.consoleTruncated) return;
      const remaining = this.limits.maxConsoleBytes - Buffer.byteLength(this.console);
      const text = utf8Prefix(message.text, remaining);
      this.console += text;
      this.consoleTruncated = message.truncated || text !== message.text;
      return;
    }
    if (this.stopped || this.terminal) return;
    if (!this.approvals && this.clock.nowPerfMs() >= this.deadline) {
      this.onWall();
      return;
    }
    switch (message.type) {
      case "activity":
        this.computeTimer?.clear();
        this.computeMs = Math.max(this.computeMs, message.elapsedMs);
        if (this.computeMs >= this.limits.maxComputeMs) this.onCompute();
        else if (message.active)
          this.computeTimer = this.clock.timer(
            this.onCompute,
            this.limits.maxComputeMs - this.computeMs,
          );
        break;
      case "call":
        void this.invoke(message).catch(this.onError);
        break;
      case "consumed":
        this.pendingBytes -= this.replies.get(message.id) ?? 0;
        this.replies.delete(message.id);
        break;
      case "stage":
        this.staged.set(message.write.key, message.write);
        break;
      case "end":
        this.terminal = message;
        for (const id of message.pendingRequestIds) {
          const call = this.calls.get(id);
          if (call) call.status = "outcome_unknown";
        }
        if (message.pendingRequestIds.length)
          this.stop({
            code: "guest_finished_with_pending_calls",
            message: "Await every child tool call before returning.",
          });
        else if (message.error && message.error.code !== "guest_error") this.stop(message.error);
        else this.beginDrain();
    }
  }

  private load(message: Extract<PtcOutbound, { type: "load" }>) {
    const header = new Int32Array(message.buffer, 0, 2);
    let state = 2;
    try {
      if (this.stopped || this.terminal) return;
      const entry = this.index.find((item) => item.key === message.key);
      const json = entry ? this.input.host.store?.read(entry.key, entry.seq) : undefined;
      if (json === undefined) Atomics.store(header, 1, -1);
      else {
        const bytes = Buffer.from(json);
        if (bytes.length !== message.buffer.byteLength - 8)
          throw new Error("Stored value size changed");
        new Uint8Array(message.buffer, 8).set(bytes);
        Atomics.store(header, 1, bytes.length);
      }
      state = 1;
    } finally {
      Atomics.store(header, 0, state);
      Atomics.notify(header, 0);
    }
  }

  private async invoke({ id, name, argsJson }: Extract<PtcOutbound, { type: "call" }>) {
    const tool = this.tools.get(name);
    const { parentToolCallId, host } = this.input;
    const childToolCallId = `ptc_${randomUUID()}`;
    const fail = (code: string, message: string) => childFailure(childToolCallId, code, message);
    if (this.calls.size >= this.limits.maxToolCalls) {
      this.reply(id, childToolCallId, fail("PTC_TOOL_CALL_LIMIT_EXCEEDED", "Call limit reached"));
      return;
    }
    if (!tool || this.calls.has(id)) throw new Error("Unregistered or repeated PTC request");
    const record: ChildRecord = {
      childToolCallId,
      parentToolCallId,
      name,
      status: "outcome_unknown",
    };
    this.calls.set(id, record);
    let result: PtcChildResult;
    try {
      if (Buffer.byteLength(argsJson) > this.limits.maxBridgeMessageBytes)
        throw new Error("PTC arguments too large");
      const args = parseArgs(argsJson);
      result = await this.scheduler.run(tool.executionMode, (signal) =>
        host.dispatch({
          name,
          args,
          childToolCallId,
          parentToolCallId,
          signal,
          waitForApproval: (approval) => this.waitForApproval(approval),
        }),
      );
    } catch (error) {
      result = fail("PTC_TOOL_FAILED", error instanceof Error ? error.message : String(error));
    }
    if (this.stopped || this.done || this.terminal) return;
    record.status = result.isError ? "failed" : "completed";
    this.reply(id, childToolCallId, result);
  }
  private reply(id: number, childToolCallId: string, result: PtcChildResult) {
    let json: string;
    try {
      json = JSON.stringify(result);
    } catch {
      json = JSON.stringify(
        childFailure(childToolCallId, "PTC_INVALID_RESULT", "Result cannot be represented as JSON"),
      );
    }
    const bytes = Buffer.byteLength(json);
    if (
      bytes > this.limits.maxBridgeMessageBytes ||
      this.pendingBytes + bytes > this.limits.maxBridgeResultBytes
    ) {
      json = JSON.stringify(
        childFailure(
          childToolCallId,
          "PTC_RESULT_TOO_LARGE",
          `Tool ran but its ${bytes}-byte result exceeded a bridge limit. Request smaller pages.`,
        ),
      );
    } else {
      this.pendingBytes += bytes;
      this.replies.set(id, bytes);
    }
    this.post({ type: "reply", id, json });
  }

  private stop(error: PtcError) {
    if (this.done || this.stopped) return;
    this.stopped = error;
    this.staged.clear();
    this.computeTimer?.clear();
    this.wallTimer?.clear();
    Atomics.store(this.stopWord, 0, 1);
    this.post({ type: "stop" });
    this.beginDrain();
  }
  private beginDrain() {
    if (this.graceTimer) return;
    this.scheduler.stop();
    const drain = this.scheduler.drain();
    void drain.then(() => {
      this.drained = true;
      this.finish();
    });
    this.graceTimer = this.clock.timer(() => {
      if (this.done) return;
      if (!this.drained) this.input.onDraining?.(drain);
      this.drained = true;
      if (!this.exited && this.worker) {
        this.terminated = true;
        this.stopped ??= { code: "worker_error", message: "Worker failed to exit" };
        void this.worker.terminate().catch((error) => {
          this.exited = true;
          this.diagnostics.push(String(error));
          this.finish();
        });
      }
      this.finish();
    }, this.limits.shutdownGraceMs);
  }
  private finish() {
    if (this.done || !this.exited || !this.drained) return;
    this.wallTimer?.clear();
    this.computeTimer?.clear();
    this.graceTimer?.clear();
    const { input, terminal } = this;
    const canPublish = () =>
      !this.stopped && !input.signal?.aborted && this.clock.nowPerfMs() < this.deadline;
    if (!canPublish() && !this.stopped) {
      this.stopped = input.signal?.aborted
        ? { code: "cancelled", message: "PTC cancelled" }
        : { code: "wall_clock_exceeded", message: "PTC wall clock expired" };
    }
    let error = this.stopped ?? terminal?.error;
    const storedKeys: string[] = [];
    if (terminal && canPublish() && this.staged.size && (!error || error.code === "guest_error")) {
      try {
        if (!input.host.store) throw new Error("PTC store unavailable");
        input.host.store.commit([...this.staged.values()], canPublish);
        storedKeys.push(...this.staged.keys());
      } catch (e) {
        error = this.stopped ?? {
          code: canPublish()
            ? "store_error"
            : input.signal?.aborted
              ? "cancelled"
              : "wall_clock_exceeded",
          message: String(e),
        };
      }
    }
    this.done = true;
    this.staged.clear();
    input.signal?.removeEventListener("abort", this.onAbort);
    this.resolveResult({
      ...(error ? { error } : {}),
      ...(error || terminal?.valueJson === undefined ? {} : { valueJson: terminal.valueJson }),
      calls: [...this.calls.values()],
      console: this.console,
      consoleTruncated: this.consoleTruncated,
      storedKeys,
      computeMs: this.computeMs,
      terminated: this.terminated,
      diagnostics: this.diagnostics,
    });
  }
}

export function executePtcQuickJs(input: Program) {
  return new PtcProgram(input).run();
}
