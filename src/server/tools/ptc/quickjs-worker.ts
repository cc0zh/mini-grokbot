import { parentPort, workerData } from "node:worker_threads";
import {
  newQuickJSWASMModule,
  newVariant,
  type QuickJSContext,
  type QuickJSDeferredPromise,
  type QuickJSHandle,
  type QuickJSRuntime,
  RELEASE_SYNC,
} from "quickjs-emscripten";
import type { PtcError, PtcInbound, PtcOutbound, PtcStart, PtcWrite } from "./contracts.js";

// Node exposes WebAssembly, but the server deliberately excludes lib.dom.
declare const WebAssembly: {
  Memory: new (options: {
    initial: number;
    maximum: number;
  }) => {
    readonly buffer: ArrayBuffer;
    grow(delta: number): number;
  };
};

// This file intentionally has only package and type imports. Node can load the
// erasable TypeScript entry directly under Vitest and the emitted ESM in dist.
if (!parentPort) throw new Error("QuickJS must run on a worker thread");
const port = parentPort;
const input: PtcStart = workerData;
const { limits } = input;
const stopFlag = new Int32Array(input.stop);
const send = (message: PtcOutbound) => port.postMessage(message);

function computeClock() {
  let depth = 0;
  let elapsed = 0;
  let started: number | undefined;
  const current = () => elapsed + (started === undefined ? 0 : performance.now() - started);
  const start = () => {
    started = performance.now();
    send({ type: "activity", active: true, elapsedMs: elapsed });
  };
  const pause = () => {
    elapsed = current();
    started = undefined;
    send({ type: "activity", active: false, elapsedMs: elapsed });
  };
  return {
    current,
    measure<T>(operation: () => T): T {
      if (depth++ === 0) start();
      try {
        return operation();
      } finally {
        if (--depth === 0) pause();
      }
    },
    host<T>(operation: () => T): T {
      if (started === undefined) return operation();
      pause();
      try {
        return operation();
      } finally {
        start();
      }
    },
  };
}

function readConsoleLine(context: QuickJSContext, handle: QuickJSHandle) {
  return context.typeof(handle) === "string"
    ? context.getString(handle)
    : "[PTC dropped a non-string console line]";
}

function makeConsole(context: QuickJSContext) {
  let remaining = limits.maxConsoleBytes;
  let exhausted = false;
  return (handle: QuickJSHandle) => {
    if (exhausted) return;
    const line = Buffer.from(`${readConsoleLine(context, handle)}\n`);
    exhausted = line.length > remaining;
    const text = new TextDecoder().decode(line.subarray(0, remaining), { stream: true });
    remaining = Math.max(0, remaining - line.length);
    send({ type: "console", text, truncated: exhausted });
  };
}

function disposeGuest(context: QuickJSContext, runtime: QuickJSRuntime) {
  const report = (step: string, error: unknown) =>
    send({ type: "diagnostic", message: `${step}: ${String(error).slice(0, 200)}` });
  try {
    context.dispose();
  } catch (error) {
    report("context_dispose_failed", error);
  }
  try {
    runtime.dispose();
  } catch (error) {
    report("runtime_dispose_failed", error);
  }
}

function loadFromHost(key: string, bytes: number) {
  const buffer = new SharedArrayBuffer(8 + bytes);
  const state = new Int32Array(buffer, 0, 2);
  send({ type: "load", key, buffer });
  while (!Atomics.load(state, 0) && !Atomics.load(stopFlag, 0)) Atomics.wait(state, 0, 0, 50);
  if (Atomics.load(state, 0) !== 1) throw new Error("PTC load cancelled");
  const length = Atomics.load(state, 1);
  if (length === -1) return undefined;
  if (length !== bytes) throw new Error("PTC stored value size changed");
  return new TextDecoder().decode(new Uint8Array(buffer, 8, length));
}

function programStore() {
  const staged = new Map<string, PtcWrite>();
  const sizes = new Map(input.index.map((row) => [row.key, row.bytes]));
  let total = input.index.reduce((n, row) => n + row.bytes, 0);
  return {
    staged,
    read(key: string) {
      const bytes = sizes.get(key);
      if (bytes === undefined) return undefined;
      return staged.get(key)?.valueJson ?? loadFromHost(key, bytes);
    },
    write(key: string, valueJson: string, desc: string | undefined) {
      const bytes = Buffer.byteLength(valueJson);
      if (bytes > limits.maxBridgeMessageBytes)
        throw new RangeError("PTC stored value exceeds 16 MiB");
      const next = total - (sizes.get(key) ?? 0) + bytes;
      if (next > limits.maxStoreBytes) throw new RangeError("PTC session quota exceeds 32 MiB");
      const label = desc?.slice(0, limits.maxDescriptionLength) ?? staged.get(key)?.desc;
      staged.set(key, { key, valueJson, ...(label === undefined ? {} : { desc: label }) });
      sizes.set(key, bytes);
      total = next;
    },
  };
}

function guestError(message: string): PtcError {
  const clean = message
    .replace(/file:\/\/[^\s)]+/gu, "run_code.js")
    .split("\n")
    .filter((line) => !line.includes("ptc_runtime.js") && !line.includes("at <eval>"))
    .join("\n")
    .replace(/run_code\.js:(\d+)/gu, (_, n) => `run_code.js:${Math.max(1, Number(n) - 1)}`);
  return { code: "guest_error", message: clean.slice(0, 4096) };
}

class HeapLimitError extends Error {}

async function run() {
  // In 0.31.0 executePendingJobs holds a typed-array view across a WASM
  // call. Growing linear memory in a resumed job (e.g. synchronous load)
  // detaches that view and can leak an extra JSContext during teardown.
  // Reserve pages for the QuickJS heap plus transient copies in Emscripten.
  // The separate QuickJS allocation limit below still applies to the guest.
  const pagesPerMiB = 16;
  const wasmMemory = new WebAssembly.Memory({
    initial: 128 * pagesPerMiB,
    maximum: 2048 * pagesPerMiB,
  });
  const module = await newQuickJSWASMModule(newVariant(RELEASE_SYNC, { wasmMemory }));
  const runtime = module.newRuntime();
  runtime.setMemoryLimit(limits.maxHeapBytes);
  const context = runtime.newContext();
  const clock = computeClock();
  const store = programStore();
  const pending = new Map<number, QuickJSDeferredPromise>();
  const refusals = new Map<number, QuickJSDeferredPromise>();
  const names = new Set(input.tools);
  const handles: QuickJSHandle[] = [];
  const own = (handle: QuickJSHandle) => {
    handles.push(handle);
    return handle;
  };
  let requests = 0;
  let finished = false;
  let root: QuickJSHandle;
  let decoder: QuickJSHandle;
  let encoder: QuickJSHandle;
  let describe: QuickJSHandle;
  const exceeded = () => clock.current() >= limits.maxComputeMs;
  runtime.setInterruptHandler(() => Boolean(Atomics.load(stopFlag, 0)) || exceeded());

  function end(error?: PtcError, valueJson?: string) {
    if (finished) return;
    finished = true;
    const pendingRequestIds = [...pending.keys()];
    if (Atomics.load(stopFlag, 0)) error = { code: "cancelled", message: "PTC stopped" };
    else if (exceeded())
      error = { code: "compute_budget_exceeded", message: "JavaScript compute budget exceeded" };
    else if (pendingRequestIds.length)
      error = {
        code: "guest_finished_with_pending_calls",
        message: "Await every child tool call before returning.",
      };
    if (!error || error.code === "guest_error") {
      for (const write of store.staged.values()) send({ type: "stage", write });
    }
    store.staged.clear();
    for (const item of [...pending.values(), ...refusals.values()]) item.dispose();
    pending.clear();
    refusals.clear();
    for (const h of handles.reverse()) if (h.alive) h.dispose();
    disposeGuest(context, runtime);
    send({
      type: "end",
      pendingRequestIds,
      ...(error ? { error } : {}),
      ...(valueJson === undefined ? {} : { valueJson }),
    });
    port.close();
  }

  function unwrap(result: { value: QuickJSHandle } | { error: QuickJSHandle }): QuickJSHandle {
    if ("value" in result) return result.value;
    const error = result.error;
    try {
      if (exceeded()) throw new Error("Compute budget exceeded");
      if (!describe) throw new Error("Failed to initialize PTC bindings");
      const detail = clock.measure(() => context.callFunction(describe, context.undefined, error));
      if (detail.error) {
        detail.error.dispose();
        throw new Error("Unable to read QuickJS exception");
      }
      try {
        if (context.typeof(detail.value) === "undefined") throw new HeapLimitError();
        throw new Error(context.getString(detail.value));
      } finally {
        detail.value.dispose();
      }
    } finally {
      error.dispose();
    }
  }

  function fail(error: unknown) {
    const message = error instanceof Error ? error.message : String(error);
    end(
      error instanceof HeapLimitError
        ? { code: "worker_error", message: "QuickJS heap limit exceeded" }
        : guestError(message),
    );
  }

  function pump() {
    if (finished) return;
    try {
      const state = clock.measure(() => {
        // A chain of tiny jobs need not encounter a QuickJS interrupt point.
        while (runtime.hasPendingJob() && !exceeded() && !Atomics.load(stopFlag, 0)) {
          const jobs = runtime.executePendingJobs(64);
          if (jobs.error) unwrap({ error: jobs.error });
        }
        return context.getPromiseState(root);
      });
      if (exceeded() || Atomics.load(stopFlag, 0)) {
        if (state.type === "fulfilled" && !state.notAPromise) state.value.dispose();
        if (state.type === "rejected") state.error.dispose();
        end();
        return;
      }
      if (state.type === "pending") return;
      if (state.type === "rejected") {
        unwrap(state);
        return;
      }
      if (!state.notAPromise) own(state.value);
      if (pending.size || context.typeof(state.value) === "undefined") {
        end();
        return;
      }
      const encoded = own(
        unwrap(clock.measure(() => context.callFunction(encoder, context.undefined, state.value))),
      );
      if (context.typeof(encoded) !== "string") throw new Error("Return value must be JSON");
      end(undefined, context.getString(encoded));
    } catch (error) {
      fail(error);
    }
  }

  // The captured intrinsic cannot run user code. Always enter it directly
  // from the host, outside the compute clock, for both replies and load().
  function decode(json: string) {
    const text = context.newString(json);
    try {
      return context.callFunction(decoder, context.undefined, text);
    } finally {
      text.dispose();
    }
  }

  // Promise assimilation can invoke a guest 'then' getter, so only settle
  // from a microtask after the native bridge callback has returned.
  function deliver(id: number, json: string) {
    if (finished) return;
    const deferred = pending.get(id) ?? refusals.get(id);
    if (!deferred) return;
    pending.delete(id);
    refusals.delete(id);
    try {
      const decoded = unwrap(decode(json));
      try {
        clock.measure(() => deferred.resolve(decoded));
      } finally {
        decoded.dispose();
      }
    } catch (error) {
      deferred.dispose();
      fail(error);
      return;
    }
    deferred.dispose();
    pump();
  }

  const primitive = (handle: QuickJSHandle) => {
    if (context.typeof(handle) !== "string")
      throw new TypeError("Expected a primitive bridge string");
    return context.getString(handle);
  };
  const keyOf = (handle: QuickJSHandle) => {
    const key: unknown = JSON.parse(primitive(handle));
    if (typeof key !== "string" || !key.length || key.length > limits.maxKeyLength)
      throw new Error("Invalid PTC key");
    return key;
  };
  const bind = (name: string, callback: Parameters<QuickJSContext["newFunction"]>[1]) => {
    const handle = context.newFunction(name, callback);
    try {
      context.setProp(context.global, name, handle);
    } finally {
      handle.dispose();
    }
  };
  port.on("message", (message: PtcInbound) => {
    if (finished) return;
    if (message.type === "stop") {
      end({ code: "cancelled", message: "PTC cancelled" });
      return;
    }
    send({ type: "consumed", id: message.id });
    queueMicrotask(() => deliver(message.id, message.json));
  });
  try {
    bind("__ptcConsole", makeConsole(context));
    bind("__ptcWrite", (key, value, desc) => {
      const label = context.typeof(desc) === "string" ? JSON.parse(primitive(desc)) : undefined;
      store.write(keyOf(key), primitive(value), label);
    });
    bind("__ptcRead", (key) => {
      const name = keyOf(key);
      return clock.host(() => {
        const json = store.read(name);
        return json === undefined ? context.undefined : decode(json);
      });
    });
    bind("__ptcCall", (tool, args) => {
      const name = primitive(tool);
      if (!names.has(name)) throw new Error("Tool not admitted");
      const argsJson = primitive(args);
      const id = ++requests;
      const deferred = context.newPromise();
      if (id > limits.maxToolCalls || Buffer.byteLength(argsJson) > limits.maxBridgeMessageBytes) {
        const code =
          id > limits.maxToolCalls ? "PTC_TOOL_CALL_LIMIT_EXCEEDED" : "PTC_ARGUMENTS_TOO_LARGE";
        refusals.set(id, deferred);
        // Resolve after the native callback unwinds, including the refusal path.
        queueMicrotask(() =>
          deliver(
            id,
            JSON.stringify({
              status: "failed",
              isError: true,
              data: {},
              error: {
                code,
                message: `${code}: call refused before execution`,
                toolCallId: `refused-${id}`,
                raw: null,
              },
            }),
          ),
        );
      } else {
        pending.set(id, deferred);
        clock.host(() => send({ type: "call", id, name, argsJson }));
      }
      return deferred.handle;
    });
    const setup = own(unwrap(context.evalCode(input.setup, "ptc_runtime.js")));
    decoder = own(context.getProp(setup, "decode"));
    encoder = own(context.getProp(setup, "encode"));
    describe = own(context.getProp(setup, "describe"));
    root = own(
      unwrap(
        clock.measure(() =>
          context.evalCode(`(async () => {\n${input.code}\n})()`, "run_code.js", {
            type: "global",
          }),
        ),
      ),
    );
    pump();
  } catch (error) {
    fail(error);
  }
}

void run().catch((error) => {
  send({
    type: "end",
    pendingRequestIds: [],
    error: { code: "worker_error", message: String(error).slice(0, 1024) },
  });
  port.close();
});
