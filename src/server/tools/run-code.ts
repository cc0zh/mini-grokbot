import { randomUUID } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { Worker } from "node:worker_threads";
import type { AgentTool } from "@earendil-works/pi-agent-core";
import { z } from "zod";
import {
  PTC_LIMITS,
  type PtcLimits,
  type PtcStoreEntry,
  type PtcStorePort,
  type PtcWrite,
} from "../../shared/session-protocol.js";
import { TOOL_OUTPUT_SPILL_REL_DIR } from "../infra/exec-argv.js";
import { escapePromptData } from "../infra/prompt-xml.js";
import { type Clock, systemClock, type UnrefTimer } from "../infra/timers.js";
import { resolveSafeWorkspacePath } from "../workspace/workspace-fs.js";
import {
  type DefinedTool,
  defineTool,
  formatJsonToolResult,
  type PtcChildCall,
  type PtcChildResult,
  type PtcHostPort,
  type ToolContext,
} from "./tool-core.js";
import { type ToolGate, wrapToolsWithGate } from "./tool-gate.js";

type PtcMode = "parallel" | "sequential";

export interface PtcTool {
  readonly name: string;
  readonly hidden?: boolean;
  readonly executionMode?: PtcMode;
}

export type { PtcHostPort } from "./tool-core.js";

type PtcErrorCode =
  | "guest_error"
  | "worker_error"
  | "compute_budget_exceeded"
  | "wall_clock_exceeded"
  | "cancelled"
  | "guest_finished_with_pending_calls"
  | "store_error";

export interface PtcError {
  readonly code: PtcErrorCode;
  readonly message: string;
}

interface ChildRecord {
  readonly childToolCallId: string;
  readonly parentToolCallId: string;
  readonly name: string;
  status: "completed" | "failed" | "outcome_unknown";
}

export interface PtcExecution {
  readonly valueJson?: string;
  readonly error?: PtcError;
  readonly console: string;
  readonly consoleTruncated: boolean;
  readonly calls: readonly ChildRecord[];
  readonly diagnostics: readonly string[];
  readonly storedKeys: readonly string[];
  readonly computeMs: number;
  readonly terminated: boolean;
}

export interface PtcStart {
  readonly code: string;
  readonly setup: string;
  readonly tools: readonly string[];
  readonly limits: PtcLimits;
  readonly index: readonly PtcStoreEntry[];
  readonly stop: SharedArrayBuffer;
}

export type PtcInbound = { type: "reply"; id: number; json: string } | { type: "stop" };
export type PtcOutbound =
  | { type: "activity"; active: boolean; elapsedMs: number }
  | { type: "call"; id: number; name: string; argsJson: string }
  | { type: "consumed"; id: number }
  | { type: "console"; text: string; truncated: boolean }
  | { type: "load"; key: string; buffer: SharedArrayBuffer }
  | { type: "stage"; write: PtcWrite }
  | { type: "diagnostic"; message: string }
  | { type: "end"; pendingRequestIds: number[]; valueJson?: string; error?: PtcError };

export interface PtcEvents {
  start?: (event: { toolCallId: string; toolName: string; args: unknown }) => void;
  end?: (event: {
    toolCallId: string;
    toolName: string;
    result: unknown;
    isError: boolean;
  }) => void;
}

const PTC_DIRECT_ONLY = Object.freeze([
  "run_code",
  "ask",
  "spawn_subagent",
  "activate_skill",
  "todo_write",
  "memory_rule_write",
]);
const reservedNames = new Set(["__proto__", "prototype", "constructor"]);

function programWallClock(requested?: number) {
  return requested && Number.isFinite(requested) && requested > 0
    ? Math.min(3_600_000, Math.ceil(requested))
    : PTC_LIMITS.maxWallClockMs;
}

function utf8Prefix(text: string, bytes: number) {
  const encoded = Buffer.from(text);
  if (encoded.byteLength <= bytes) return text;
  return new TextDecoder().decode(encoded.subarray(0, Math.max(0, bytes)), { stream: true });
}

function childFailure(
  toolCallId: string,
  code: string,
  message: string,
  raw: unknown = null,
): PtcChildResult {
  let bounded: unknown = null;
  try {
    const json = JSON.stringify(raw);
    if (json !== undefined) {
      bounded =
        Buffer.byteLength(json) <= 16 * 1024
          ? JSON.parse(json)
          : { truncated: true, preview: utf8Prefix(json, 8000) };
      if (Buffer.byteLength(JSON.stringify(bounded)) > 16 * 1024) bounded = { truncated: true };
    }
  } catch {
    bounded = { truncated: true };
  }
  return {
    status: "failed",
    isError: true,
    data: {},
    truncation: { truncated: "unknown" },
    error: {
      code: utf8Prefix(code, 256),
      message: utf8Prefix(message, 4096),
      toolCallId,
      raw: bounded,
    },
  };
}

/** Only the host supplies this prelude. Its closure keeps native callbacks and intrinsics private. */
function createGuestSetup(
  names: readonly string[],
  directOnly: readonly string[],
  maxKeyLength: number,
  hidden: readonly string[],
) {
  return `(() => {
    "use strict";
    const __ptcJsonParse = JSON.parse;
    const stringify = JSON.stringify;
    const invoke = globalThis.__ptcCall;
    const print = globalThis.__ptcConsole;
    const write = globalThis.__ptcWrite;
    const read = globalThis.__ptcRead;
    for (const name of ["__ptcCall", "__ptcConsole", "__ptcWrite", "__ptcRead",
        "require", "process", "fetch", "setTimeout", "setInterval", "SharedArrayBuffer", "Atomics"]) {
      delete globalThis[name];
    }

    const plain = Object.prototype;
    const array = Array.prototype;
    const prototype = Object.getPrototypeOf;
    const internalError = InternalError.prototype;
    const hasOwn = Object.hasOwn;
    const ownKeys = Reflect.ownKeys;
    const descriptor = Object.getOwnPropertyDescriptor;
    const define = Object.defineProperty;
    const isArray = Array.isArray;
    const finite = Number.isFinite;
    const create = Object.create;
    const SetType = Set;
    const has = Function.call.bind(Set.prototype.has);
    const add = Function.call.bind(Set.prototype.add);
    const remove = Function.call.bind(Set.prototype.delete);
    const invalid = reason => { throw new TypeError("PTC requires pure JSON data: " + reason); };

    function encode(value, strict) {
      const seen = new SetType();
      function visit(v, depth) {
        if (v === null || typeof v === "string" || typeof v === "boolean") return v;
        if (typeof v === "number" && finite(v)) return v;
        if (typeof v !== "object") {
          if (!strict && v === undefined) return undefined;
          invalid(typeof v);
        }
        if (depth > 100) invalid("nesting exceeds 100");
        if (has(seen, v)) invalid("circular reference");
        const list = isArray(v);
        const proto = prototype(v);
        if (list ? proto !== array : proto !== plain && proto !== null) invalid("non-plain object");
        add(seen, v);
        const out = list ? [] : create(null);
        if (list) define(out, "toJSON", { __proto__: null, value: undefined });
        const keys = ownKeys(v);
        if (list && keys.length !== v.length + 1) invalid("sparse array");
        for (let i=0; i<keys.length; i++) {
          const key = keys[i];
          if (list && key === "length") continue;
          if (typeof key !== "string" || key === "__proto__" || key === "constructor" || key === "prototype")
            invalid("unsafe property");
          if (list && key !== "" + i) invalid("array property");
          const d = descriptor(v,key);
          if (!d || !d.enumerable || !hasOwn(d,"value")) invalid("non-data property");
          define(out, key, {__proto__:null,value:visit(d.value,depth+1),enumerable:true});
        }
        remove(seen,v);
        return out;
      }
      return stringify(visit(value,0));
    }

    const tools = create(null);
    const hidden = new SetType(${JSON.stringify(hidden)});
    for (const name of ${JSON.stringify(names)}) {
      define(tools, name, {enumerable:!has(hidden,name), value:(args={}) => {
        if (!args || typeof args !== "object" || isArray(args)) throw new TypeError("Tool arguments must be an object");
        return invoke(name, encode(args, false));
      }});
    }
    for (const name of ${JSON.stringify(directOnly)}) {
      define(tools, name, {enumerable:false, value:() => {
        throw new TypeError(name + " 只能在顶层直接调用，不能在 run_code 内调用。Call it as a top-level tool.");
      }});
    }
    const format = value => {
      if (typeof value === "string") return value;
      if (typeof value === "bigint") return "" + value;
      if (value === undefined) return "undefined";
      try { return stringify(value) ?? "[unprintable]"; } catch { return "[unprintable]"; }
    };
    const log = (...args) => print(args.map(format).join(" "));
    define(globalThis, "tools", {value:Object.freeze(tools)});
    define(globalThis, "console", {value:Object.freeze({log, info:log, warn:log, error:log, debug:log})});
    globalThis.text = log;
    globalThis.image = value => value;
    function keyText(key) {
      if (typeof key !== "string" || !key.length || key.length > ${maxKeyLength})
        throw new TypeError("PTC key must be a string of 1..${maxKeyLength} characters");
      return stringify(key);
    }
    globalThis.store = (key,value,desc) => {
      if (desc !== undefined && typeof desc !== "string") throw new TypeError("store description must be a string");
      write(keyText(key), encode(value, true), stringify(desc));
    };
    globalThis.load = key => read(keyText(key));
    return {decode: json => __ptcJsonParse(json), encode: value => encode(value, false),
      describe: error => {
        try {
          const msg = typeof error?.message === "string" ? error.message : String(error);
          if (msg === "out of memory" && prototype(error) === internalError) return undefined;
          return msg + (typeof error?.stack === "string" ? "\\n" + error.stack : "");
        } catch { return "Guest exception"; }
      }};
  })()`;
}

interface WaitingSubcall {
  readonly mode: PtcMode;
  readonly controller: AbortController;
  start(): Promise<void>;
  cancel(reason: unknown): void;
}

/** Admit the head only. A waiting writer fences even reads that could start immediately. */
class PtcSubcallScheduler {
  private readonly queue: WaitingSubcall[] = [];
  private readonly active = new Set<WaitingSubcall>();
  private readonly waiters = new Set<() => void>();
  private readonly maxConcurrent: number;
  private closed = false;

  constructor(maxConcurrent: number = PTC_LIMITS.maxConcurrentToolCalls) {
    if (!Number.isInteger(maxConcurrent) || maxConcurrent < 1)
      throw new RangeError("Invalid PTC concurrency");
    this.maxConcurrent = maxConcurrent;
  }

  run<T>(
    mode: PtcMode | undefined,
    work: (signal: AbortSignal) => Promise<T>,
    signal?: AbortSignal,
  ): Promise<T> {
    if (this.closed || signal?.aborted)
      return Promise.reject(signal?.reason ?? new Error("PTC scheduler stopped"));
    return new Promise<T>((resolve, reject) => {
      const controller = new AbortController();
      const detach = () => signal?.removeEventListener("abort", abort);
      const abort = () => {
        const index = this.queue.indexOf(entry);
        if (index < 0) controller.abort(signal?.reason);
        else {
          this.queue.splice(index, 1);
          entry.cancel(signal?.reason);
          this.pump();
        }
      };
      const entry: WaitingSubcall = {
        mode: mode ?? "sequential",
        controller,
        cancel(reason) {
          detach();
          controller.abort(reason);
          reject(reason);
        },
        start: async () => {
          try {
            controller.signal.throwIfAborted();
            resolve(await work(controller.signal));
          } catch (error) {
            reject(error);
          } finally {
            detach();
            this.active.delete(entry);
            this.pump();
          }
        },
      };
      this.queue.push(entry);
      signal?.addEventListener("abort", abort, { once: true });
      this.pump();
    });
  }

  stop(reason: unknown = new Error("PTC program stopped")) {
    if (this.closed) return;
    this.closed = true;
    for (const item of this.queue.splice(0)) item.cancel(reason);
    for (const item of this.active) item.controller.abort(reason);
    this.pump();
  }

  async drain() {
    if (this.active.size || this.queue.length)
      await new Promise<void>((resolve) => this.waiters.add(resolve));
  }

  private pump() {
    if (!this.active.size && !this.queue.length) {
      for (const resolve of this.waiters) resolve();
      this.waiters.clear();
      return;
    }
    if (this.closed || this.active.values().next().value?.mode === "sequential") return;
    while (this.queue.length && this.active.size < this.maxConcurrent) {
      const next = this.queue[0];
      if (!next || (next.mode === "sequential" && this.active.size > 0)) return;
      this.queue.shift();
      this.active.add(next);
      void next.start();
      if (next.mode === "sequential") return;
    }
  }
}

type SchemaNode = Record<string, unknown>;
type ToolSignature = Pick<DefinedTool, "parameters" | "descriptor">;
const isRecord = (value: unknown): value is SchemaNode =>
  value !== null && typeof value === "object" && !Array.isArray(value);
const quote = (value: string) => JSON.stringify(value);
const literal = (value: unknown) =>
  value === null || ["boolean", "string", "number"].includes(typeof value)
    ? JSON.stringify(value)
    : "unknown";
const identifier = (name: string) => (/^[A-Za-z_$][\w$]*$/u.test(name) ? name : quote(name));
const singleLine = (text: string) => text.replace(/\s+/gu, " ").trim();
const toolResultDecl =
  "type ToolResult<T = Record<string, unknown> | undefined> = { status: 'succeeded' | 'failed'; isError: boolean; output?: string; data?: T; truncation?: { truncated: boolean | 'unknown' }; error?: { code: string; message: string; toolCallId?: string; raw?: unknown } };";

function isPtcChild(tool: ToolSignature) {
  const { descriptor: d } = tool;
  return (
    !PTC_DIRECT_ONLY.includes(d.id) &&
    !reservedNames.has(d.id) &&
    d.controlPlaneGroup !== "control" &&
    d.risk !== "control" &&
    (d.workerBuiltIn === true || d.capabilityPack !== undefined)
  );
}

function resolveJsonPointer(root: unknown, ref: string) {
  if (!/^#\/(?:\$defs|definitions)\//u.test(ref)) return undefined;
  let node = root;
  for (const segment of ref.slice(2).split("/")) {
    const key = segment.replaceAll("~1", "/").replaceAll("~0", "~");
    if (!isRecord(node) || !Object.hasOwn(node, key)) return undefined;
    node = node[key];
  }
  return node;
}

function compileToolSdkSignature(tool: ToolSignature, names: Set<string>) {
  const name = tool.descriptor.id;
  const root: unknown = tool.parameters;
  const aliases = new Map<string, { name: string; expression: string }>();
  const graph = new Map<string, Set<string>>();
  function reaches(from: string, to: string) {
    const visit = [from];
    const seen = new Set<string>();
    while (visit.length) {
      const next = visit.pop();
      if (next === undefined || seen.has(next)) continue;
      if (next === to) return true;
      seen.add(next);
      for (const dep of graph.get(next) ?? []) visit.push(dep);
    }
    return false;
  }
  function reference(ref: unknown, depth: number, owner?: string) {
    if (typeof ref !== "string") return "unknown";
    const target = resolveJsonPointer(root, ref);
    if (target === undefined) return "unknown";
    if (owner !== undefined) {
      if (reaches(ref, owner)) return "unknown";
      graph.get(owner)?.add(ref);
    }
    const known = aliases.get(ref);
    if (known) return known.name;
    const tail = ref
      .slice(ref.lastIndexOf("/") + 1)
      .replaceAll("~1", "/")
      .replaceAll("~0", "~");
    const base = `T_${name}_${tail || "Ref"}`.replace(/[^\w$]/gu, "_");
    let aliasName = base;
    for (let i = 2; names.has(aliasName); i++) aliasName = `${base}_${i}`;
    names.add(aliasName);
    const alias = { name: aliasName, expression: "unknown" };
    aliases.set(ref, alias);
    graph.set(ref, new Set());
    alias.expression = render(target, depth + 1, ref);
    return aliasName;
  }
  function members(node: SchemaNode, depth: number, top: boolean) {
    const required = new Set(Array.isArray(node.required) ? node.required : []);
    const result: string[] = [];
    if (isRecord(node.properties)) {
      for (const [key, value] of Object.entries(node.properties)) {
        const note =
          top && isRecord(value) && typeof value.description === "string"
            ? singleLine(value.description)
            : "";
        result.push(
          `${identifier(key)}${required.has(key) ? "" : "?"}: ${render(value, depth + 1)};${note ? ` // ${note}` : ""}`,
        );
      }
    }
    if (result.length && node.additionalProperties !== false)
      result.push("[key: string]: unknown;");
    return result;
  }
  function render(node: unknown, depth: number, owner?: string): string {
    if (depth > 12) return "unknown";
    if (node === false) return "never";
    if (!isRecord(node)) return "unknown";
    if ("$ref" in node) return reference(node.$ref, depth, owner);
    if ("const" in node) return literal(node.const);
    if (Array.isArray(node.enum)) return node.enum.map(literal).join(" | ") || "never";
    for (const pair of ["oneOf", "anyOf", "allOf"]) {
      const part = node[pair];
      if (Array.isArray(part))
        return (
          part
            .map((v) => `(${render(v, depth + 1, owner)})`)
            .join(pair === "allOf" ? " & " : " | ") || (pair === "allOf" ? "unknown" : "never")
        );
    }
    if (Array.isArray(node.type))
      return (
        node.type.map((type) => render({ ...node, type }, depth + 1, owner)).join(" | ") || "never"
      );
    switch (node.type) {
      case "string":
      case "null":
      case "boolean":
        return node.type;
      case "integer":
      case "number":
        return "number";
      case "array":
        return `Array<${render(node.items, depth + 1)}>`;
      case "object": {
        const fields = members(node, depth, depth === 0);
        if (!fields.length)
          return `Record<string, ${render(node.additionalProperties, depth + 1)}>`;
        return depth === 0 ? `{\n    ${fields.join("\n    ")}\n  }` : `{ ${fields.join(" ")} }`;
      }
      default:
        return "unknown";
    }
  }
  const line = `  ${identifier(name)}(args: ${render(root, 0)}): Promise<ToolResult>;`;
  return { line, aliases: [...aliases.values()].map((a) => `type ${a.name} = ${a.expression};`) };
}

function renderPtcToolSdk(tools: readonly ToolSignature[]) {
  const used = new Set<string>();
  const signatures = tools
    .filter(isPtcChild)
    .sort((a, b) => a.descriptor.id.localeCompare(b.descriptor.id))
    .map((tool) => compileToolSdkSignature(tool, used));
  return [
    toolResultDecl,
    ...signatures.flatMap((s) => s.aliases),
    "declare const tools: {",
    ...signatures.map((s) => s.line),
    "};",
  ].join("\n");
}

function ptcCatalog(all: readonly ToolSignature[], allowed: ReadonlySet<string>) {
  const children = all.filter(isPtcChild);
  const tools: PtcTool[] = children.map(({ descriptor: d }) => ({
    name: d.id,
    ...(allowed.has(d.id) ? {} : { hidden: true }),
    executionMode:
      d.risk === "read" &&
      d.fileAccess !== "write" &&
      !d.scriptExecution &&
      d.executionMode === "parallel"
        ? "parallel"
        : "sequential",
  }));
  const excluded = new Set<string>(PTC_DIRECT_ONLY);
  for (const tool of all) if (!isPtcChild(tool)) excluded.add(tool.descriptor.id);
  return {
    tools,
    directOnly: [...excluded].sort(),
    sdk: renderPtcToolSdk(children.filter((t) => allowed.has(t.descriptor.id))),
  };
}

export interface PtcProgramInput {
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
const safeName = (name: string) => name.length > 0 && !reservedNames.has(name);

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
  private readonly input: PtcProgramInput;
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

  constructor(input: PtcProgramInput) {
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

export const PtcKernel = Object.freeze({
  PtcSubcallScheduler,
  renderPtcToolSdk,
  ptcCatalog,
  childFailure,
  programWallClock,
});

export function executePtcQuickJs(input: PtcProgramInput) {
  return new PtcProgram(input).run();
}

export function ptcStoreKeysBlock(entries: readonly PtcStoreEntry[]) {
  if (!entries.length) return "";
  const lines = entries.slice(0, 24).map((row) => {
    const label = Array.from(row.desc?.replace(/[\s\p{Cc}]+/gu, " ").trim() ?? "");
    const desc = label.length
      ? ` — ${label.slice(0, 100).join("")}${label.length > 100 ? "…" : ""}`
      : "";
    return escapePromptData(`${JSON.stringify(row.key)} (${row.type}, ${row.bytes} bytes)${desc}`);
  });
  if (entries.length > lines.length) lines.push(`…另有 ${entries.length - lines.length} 项`);
  return `<ptc-store-keys>\n仅作资料，按需用 load(key) 读取。\n${lines.join("\n")}\n</ptc-store-keys>`;
}

// The caller installs the very same wrapped tools used by Pi. Names outside
// the role's surface can only reach a gated refusal, never the implementation.
export function createPtcDispatcher(
  catalog: readonly DefinedTool[],
  gate: ToolGate,
  store: PtcStorePort | undefined,
  isStale: () => boolean,
) {
  const admissible = new Map(
    catalog.filter(isPtcChild).map((t) => [t.descriptor.id, t.descriptor]),
  );
  const bound = new Map<string, AgentTool>();
  const running = new Map<string, PtcChildCall>();
  const events: PtcEvents = {};
  function refusal(name: string, code: string, reason: string) {
    const tool: AgentTool = {
      name,
      label: name,
      description: "",
      parameters: {},
      execute: async () => formatJsonToolResult({ accepted: false, code, reason }),
    };
    const [wrapped] = wrapToolsWithGate([tool], gate, () => admissible.get(name)?.risk ?? "write");
    if (!wrapped) throw new Error("Failed to install child gate");
    return wrapped;
  }
  const host: PtcHostPort = {
    ...(store ? { store } : {}),
    child: (id) => running.get(id),
    async dispatch(call) {
      const { childToolCallId: id, name, args, signal } = call;
      const descriptor = admissible.get(name);
      if (!descriptor || isStale() || signal.aborted)
        return childFailure(id, "PTC_CANCELLED", "Inactive child call");
      const event = { toolName: name, toolCallId: id };
      running.set(id, call);
      try {
        let tool = bound.get(name);
        if (!tool) throw new Error("Child tool is unavailable");
        let prepared: unknown = args;
        try {
          if (tool.prepareArguments) prepared = tool.prepareArguments(args);
        } catch (error) {
          tool = refusal(
            name,
            "PTC_INVALID_ARGUMENTS",
            error instanceof Error ? error.message : String(error),
          );
        }
        events.start?.({ ...event, args: prepared });
        let result: Awaited<ReturnType<AgentTool["execute"]>>;
        try {
          result = await tool.execute(id, prepared, signal);
        } catch (error) {
          result = formatJsonToolResult({
            ok: false,
            code: "PTC_TOOL_FAILED",
            message: error instanceof Error ? error.message : String(error),
          });
        }
        const raw: unknown = result.details;
        const fields = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
        const failed = Boolean(result.isError || fields.accepted === false || fields.ok === false);
        events.end?.({ ...event, result, isError: failed });
        const output = result.content
          .map((part) => (part.type === "text" ? part.text : ""))
          .join("");
        if (failed) {
          const message = fields.message ?? fields.reason ?? fields.error ?? output;
          return childFailure(
            id,
            typeof fields.code === "string" ? fields.code : "PTC_TOOL_FAILED",
            typeof message === "string" ? message : "Child tool failed",
            raw,
          );
        }
        return {
          status: "succeeded",
          isError: false,
          output,
          data: raw ?? {},
          truncation: {
            truncated: Boolean(
              fields.truncated ||
                fields.outputTruncated ||
                fields.hasMore ||
                fields.nextOffset != null,
            ),
          },
        };
      } finally {
        running.delete(id);
      }
    },
  };
  return {
    host,
    events,
    bind(gated: readonly AgentTool[]) {
      for (const tool of gated) if (admissible.has(tool.name)) bound.set(tool.name, tool);
      for (const name of admissible.keys()) {
        if (bound.has(name)) continue;
        bound.set(name, refusal(name, "PTC_UNAVAILABLE", "Tool absent from this turn"));
      }
    },
  };
}

const pendingHosts = new WeakSet<PtcHostPort>();
const runCodeDescription = [
  "运行隔离的 JavaScript 异步函数体。用 await tools.name(args) 调用下列工具，每个调用都要 await，检查 isError 和 error，再从 data 或 output 读取结果。返回 JSON 可序列化值。",
  "Promise.all 最多并行 16 项只读调用，写入和命令按队列独占。每次最多执行 100 个子调用。没有 Node、网络、文件系统或定时器全局权限。计算限 1 秒，timeout_ms 默认 120000，最高 3600000。console 最多 16 KiB，返回超过 64 KiB 时按提示读取制品。",
  "同步 store(key, value, desc?) 保存本会话的纯 JSON 值，load(key) 取新副本，缺失返回 undefined。键长 1..256，单值 16 MiB，会话活跃值 32 MiB。脚本自身抛错仍会提交已暂存值。已完成的写入请勿重复。",
].join("\n");

function spillProgramReturn(root: string | null | undefined, json: string) {
  try {
    const target = resolveSafeWorkspacePath(
      root,
      `${TOOL_OUTPUT_SPILL_REL_DIR}/run_code-${randomUUID()}.json`,
    );
    if (!target.ok) return undefined;
    mkdirSync(dirname(target.absPath), { recursive: true });
    writeFileSync(target.absPath, json, { encoding: "utf8", flag: "wx" });
    return target.relPath;
  } catch {
    return undefined;
  }
}

function formatProgramResult(result: PtcExecution, root: string | null | undefined) {
  const notes: string[] = [];
  const completed = result.error ? result.calls.filter((c) => c.status === "completed") : [];
  const completedBeforeFailure = completed.slice(0, 30);
  const unknown = result.calls.filter((c) => c.status === "outcome_unknown");
  if (result.error) {
    const code =
      result.error.code === "guest_finished_with_pending_calls"
        ? "PTC_INCOMPLETE"
        : result.error.code;
    notes.push(`<ptc_error code="${code}">${escapePromptData(result.error.message)}</ptc_error>`);
    if (completedBeforeFailure.length)
      notes.push(
        `completedBeforeFailure 已完成，请勿重复执行已落地的写操作\n${JSON.stringify(completedBeforeFailure.map(({ name, childToolCallId }) => ({ name, childToolCallId })))}`,
      );
    if (completed.length > completedBeforeFailure.length) {
      const counts = new Map<string, number>();
      for (const { name } of completed.slice(completedBeforeFailure.length))
        counts.set(name, (counts.get(name) ?? 0) + 1);
      notes.push(`其余已完成操作（按工具计数）${JSON.stringify(Object.fromEntries(counts))}`);
    }
    if (unknown.length)
      notes.push(
        `outcome_unknown 请先核查执行结果，切勿自动重放\n${unknown.map((c) => `${c.name} ${c.childToolCallId}`).join("\n")}`,
      );
  }
  if (result.console || result.consoleTruncated) {
    const escaped = escapePromptData(result.console);
    const rendered = utf8Prefix(escaped, PTC_LIMITS.maxConsoleBytes).replace(/&[^;]{0,3}$/u, "");
    notes.push(
      `<console truncated="${result.consoleTruncated || rendered !== escaped}">\n${rendered}</console>`,
    );
  }
  const limit = PTC_LIMITS.maxOuterResultBytes;
  const header = notes.length ? `${notes.join("\n")}\n` : "";
  const body = result.error ? "" : (result.valueJson ?? "No return value.");
  let text = header + body;
  let artifact: string | undefined;
  if (Buffer.byteLength(text) > limit) {
    if (!result.error && result.valueJson !== undefined)
      artifact = spillProgramReturn(root, result.valueJson);
    const suffix = artifact
      ? `\n[返回值已截断，完整 JSON 位于 ${artifact}]`
      : "\n[输出已截断，未能保存完整制品]";
    const prefixBudget = limit - Buffer.byteLength(suffix);
    const prefix = utf8Prefix(header, Math.min(prefixBudget, limit - 2048));
    text = prefix + utf8Prefix(body, prefixBudget - Buffer.byteLength(prefix)) + suffix;
  }
  return {
    content: [{ type: "text" as const, text }],
    isError: Boolean(result.error),
    details: {
      ptc: {
        calls: result.calls,
        completedBeforeFailure,
        storedKeys: result.storedKeys,
        ...(result.error ? { error: result.error } : {}),
        ...(artifact ? { artifact } : {}),
      },
    },
  };
}

function refusedRunCode(code: string, message: string) {
  return {
    isError: true,
    details: { code },
    content: [{ type: "text" as const, text: `<ptc_error code="${code}">${message}</ptc_error>` }],
  };
}

const runCodeSchema = z.strictObject({
  code: z.string().min(1),
  description: z.string().trim().min(1).max(1024).optional(),
  timeout_ms: z.number().optional(),
});

const baseRunCodeTool = defineTool({
  descriptor: {
    id: "run_code",
    risk: "read",
    workerBuiltIn: true,
    delegatedPolicy: "allow",
    executionMode: "sequential",
    label: "运行代码",
    progressPhrase: "正在运行隔离脚本",
    detailField: "description",
  },
  description: runCodeDescription,
  schema: runCodeSchema,
  select: () => undefined,
  execute: () => refusedRunCode("PTC_UNAVAILABLE", "需要正在运行的 Worker 回合。"),
});

export const runCodeTool: DefinedTool<typeof runCodeSchema> = Object.freeze({
  ...baseRunCodeTool,
  bindForWorker(
    allTools: readonly DefinedTool[],
    allowedIds: ReadonlySet<string>,
    context: ToolContext,
  ): AgentTool {
    const catalog = ptcCatalog(allTools, allowedIds);
    const { descriptor } = baseRunCodeTool;
    return {
      name: descriptor.id,
      label: descriptor.label,
      description: `${baseRunCodeTool.description}\n\n${catalog.sdk}`,
      parameters: structuredClone(baseRunCodeTool.parameters),
      ...(descriptor.executionMode ? { executionMode: descriptor.executionMode } : {}),
      ...(baseRunCodeTool.prepareArguments
        ? { prepareArguments: baseRunCodeTool.prepareArguments }
        : {}),
      async execute(callId: string, rawArgs: unknown, callSignal?: AbortSignal) {
        await context.beforeToolExecution?.(descriptor.id);
        const signal =
          callSignal && context.signal
            ? AbortSignal.any([callSignal, context.signal])
            : (callSignal ?? context.signal);
        signal?.throwIfAborted();
        const args = runCodeSchema.parse(rawArgs === undefined ? {} : rawArgs);
        const host = context.ptc;
        if (!host) return refusedRunCode("PTC_UNAVAILABLE", "需要正在运行的 Worker 回合。");
        if (pendingHosts.has(host))
          return refusedRunCode("PTC_PREVIOUS_CALL_PENDING", "前一段脚本仍有子调用在排空。");
        pendingHosts.add(host);
        let draining: Promise<void> | undefined;
        try {
          context.onExecStart?.();
          const result = await executePtcQuickJs({
            code: args.code,
            parentToolCallId: callId,
            host,
            tools: catalog.tools,
            directOnly: catalog.directOnly,
            ...(args.timeout_ms === undefined ? {} : { timeoutMs: args.timeout_ms }),
            ...(signal ? { signal } : {}),
            onDraining(done) {
              draining = done;
            },
          });
          return formatProgramResult(result, context.executionRootDir ?? context.workspacePath);
        } finally {
          if (draining) void draining.then(() => pendingHosts.delete(host));
          else pendingHosts.delete(host);
          context.onExecEnd?.();
        }
      },
    };
  },
});
