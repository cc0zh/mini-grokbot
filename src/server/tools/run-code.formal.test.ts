import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { expect, it, onTestFinished } from "vitest";
import { PTC_LIMITS } from "../../shared/session-protocol.js";
import { createDeterministicVirtualClock } from "../infra/virtual-clock.js";
import { ALL_DEFINED_TOOLS, ALL_TOOL_POLICY_VIEW } from "./registry.js";
import {
  createPtcDispatcher,
  executePtcQuickJs,
  type PtcHostPort,
  PtcKernel,
  ptcStoreKeysBlock,
} from "./run-code.js";
import { bindWorkerToolsForTopic, createTopicCapabilityRegistry } from "./tool-core.js";
import { createToolGate, wrapToolsWithGate } from "./tool-gate.js";

const { PtcSubcallScheduler, renderPtcToolSdk, ptcCatalog, childFailure, programWallClock } =
  PtcKernel;

function tempWorkspace() {
  const dir = mkdtempSync(join(tmpdir(), "mgb-ptc-formal-"));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function latch() {
  let release: () => void = () => {
    throw new Error("Latch not ready");
  };
  const promise = new Promise<void>((done) => {
    release = done;
  });
  return { promise, release };
}

it("preserves the FIFO writer barrier under concurrent reads, withdrawn writers, 16-way cap and formal interleavings", async () => {
  const q = new PtcSubcallScheduler();
  const trace: string[] = [];
  const reads = [latch(), latch()];
  const writer = latch();
  const ready = latch();
  const submit = (
    id: string,
    mode: "parallel" | "sequential" | undefined,
    gate?: ReturnType<typeof latch>,
  ) =>
    q.run(mode, async () => {
      trace.push(`start ${id}`);
      if (id === "write1") ready.release();
      if (gate) await gate.promise;
      trace.push(`end ${id}`);
      return id;
    });
  const calls = [
    submit("read1", "parallel", reads[0]),
    submit("read2", "parallel", reads[1]),
    submit("write1", "sequential", writer),
    submit("read3", "parallel"),
  ];
  const all = Promise.all(calls);
  expect(trace).toEqual(["start read1", "start read2"]);
  reads[1]?.release();
  await calls[1];
  expect(trace).toEqual(["start read1", "start read2", "end read2"]);
  reads[0]?.release();
  await ready.promise;
  expect(trace).toEqual(["start read1", "start read2", "end read2", "end read1", "start write1"]);
  writer.release();
  expect(await all).toEqual(["read1", "read2", "write1", "read3"]);
  await q.drain();
  expect(trace.slice(-3)).toEqual(["end write1", "start read3", "end read3"]);

  const capped = new PtcSubcallScheduler();
  const gate = latch();
  const active = new Set<number>();
  const first = capped.run(undefined, async () => gate.promise);
  const batch = Array.from({ length: 24 }, (_, i) =>
    capped.run(
      "parallel",
      (signal) =>
        new Promise<void>((resolve) => {
          active.add(i);
          signal.addEventListener("abort", () => resolve(), { once: true });
        }),
    ),
  );
  const results = Promise.allSettled(batch);
  expect(active.size).toBe(0);
  gate.release();
  await first;
  expect(active.size).toBe(16);
  capped.stop();
  await capped.drain();
  const done = await results;
  expect(done.filter((row) => row.status === "rejected")).toHaveLength(8);
  expect(active.size).toBe(16);
  await expect(capped.run("parallel", async () => 1)).rejects.toThrow("stopped");

  const wake = new PtcSubcallScheduler(2);
  const hold = latch();
  const r1 = wake.run("parallel", async () => hold.promise);
  const controller = new AbortController();
  const w2 = wake.run(undefined, async () => 2, controller.signal);
  const r3 = wake.run("parallel", async () => 3);
  controller.abort(new Error("withdrawn"));
  await expect(w2).rejects.toThrow("withdrawn");
  expect(await r3).toBe(3);
  hold.release();
  await r1;
  await wake.drain();

  // Formal seeded interleavings: active writers never overlap anything, and no task starts past an uncancelled older writer.
  let seed = 0x5f3759df;
  const nextRand = () => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return seed;
  };
  for (let trial = 0; trial < 24; trial++) {
    const cap = (nextRand() % 4) + 1;
    const sched = new PtcSubcallScheduler(cap);
    let activeReads = 0;
    let activeWrites = 0;
    const waitingWriters = new Set<number>();
    const gates: Array<ReturnType<typeof latch>> = [];
    const aborts: AbortController[] = [];
    const tasks: Promise<unknown>[] = [];
    for (let id = 0; id < 14; id++) {
      const isWrite = nextRand() % 3 === 0;
      const g = latch();
      const ac = new AbortController();
      gates.push(g);
      aborts.push(ac);
      if (isWrite) waitingWriters.add(id);
      tasks.push(
        sched
          .run(
            isWrite ? "sequential" : "parallel",
            async () => {
              if (isWrite) {
                waitingWriters.delete(id);
                expect(activeReads).toBe(0);
                expect(activeWrites).toBe(0);
                activeWrites++;
              } else {
                expect(activeWrites).toBe(0);
                expect(activeReads).toBeLessThan(cap);
                for (const w of waitingWriters) expect(w).toBeGreaterThan(id);
                activeReads++;
              }
              try {
                await g.promise;
              } finally {
                if (isWrite) activeWrites--;
                else activeReads--;
              }
            },
            ac.signal,
          )
          .catch(() => {
            waitingWriters.delete(id);
          }),
      );
      if (id > 1 && nextRand() % 4 === 0) {
        const target = nextRand() % id;
        waitingWriters.delete(target);
        aborts[target]?.abort(new Error("cancel"));
      }
      if (nextRand() % 2 === 0) gates[nextRand() % (id + 1)]?.release();
    }
    for (const g of gates) g.release();
    await Promise.allSettled(tasks);
    await sched.drain();
    expect(activeReads).toBe(0);
    expect(activeWrites).toBe(0);
  }
});

const schema = (parameters: object, id = "example") => ({
  descriptor: { id, label: id, progressPhrase: id, risk: "read" as const, workerBuiltIn: true },
  parameters,
});

it("renders each pointer once, guards alias cycles, cuts depth at 12 and sorts the mounted SDK byte-for-byte", () => {
  const sdk = renderPtcToolSdk([
    schema({
      type: "object",
      required: ["items"],
      additionalProperties: false,
      properties: {
        items: {
          type: "array",
          items: { $ref: "#/$defs/Pair" },
          description: "line one\nline two\u2028third",
        },
        copy: { $ref: "#/$defs/Pair" },
        "bad-key": { $ref: "#/definitions/Pair" },
        choice: { enum: ["single", "double", null] },
        link: { $ref: "#/$defs/a~1b~0" },
        foreign: { $ref: "https://remote.invalid/defs" },
        unknown: { $ref: "#/$defs/constructor" },
      },
      $defs: {
        Pair: {
          anyOf: [
            { type: "object", properties: { value: { $ref: "#/$defs/Other" } } },
            { $ref: "#/$defs/Other" },
          ],
        },
        Other: { oneOf: [{ $ref: "#/$defs/Pair" }, { type: "null" }] },
        "a/b~": { type: "integer" },
      },
      definitions: { Pair: { type: "array", items: { $ref: "#/definitions/Pair" } } },
    }),
  ]);
  expect(
    sdk.startsWith(
      "type ToolResult<T = Record<string, unknown> | undefined> = { status: 'succeeded' | 'failed';",
    ),
  ).toBe(true);
  expect(sdk.match(/type T_example_Pair =/gu)).toHaveLength(1);
  expect(sdk).toContain("items: Array<T_example_Pair>; // line one line two third");
  expect(sdk).toContain("copy?: T_example_Pair;");
  expect(sdk).toContain('"bad-key"?: T_example_Pair_2;');
  expect(sdk).toContain("type T_example_Pair_2 = Array<T_example_Pair_2>;");
  expect(sdk).toContain("value?: T_example_Other;");
  expect(sdk).toContain("type T_example_Other = (T_example_Pair) | (null);");
  expect(sdk).toContain(" | (unknown);");
  expect(sdk).toContain("type T_example_a_b_ = number;");
  expect(sdk).toContain("foreign?: unknown;");
  expect(sdk).toContain("unknown?: unknown;");
  expect(sdk).toContain('choice?: "single" | "double" | null;');
  expect(sdk).not.toContain("$defs");

  let nested: object = { type: "boolean" };
  for (let i = 0; i < 80; i++) nested = { type: "array", items: nested };
  const deep = renderPtcToolSdk([
    schema(nested),
    schema(
      {
        $ref: "#/definitions/x",
        definitions: { x: { $ref: "#/definitions/y" }, y: { $ref: "#/definitions/x" } },
      },
      "cycle",
    ),
  ]);
  expect(deep.match(/Array</gu)).toHaveLength(13);
  expect(deep).not.toContain("Array<boolean>");
  expect(deep).toContain("type T_cycle_y = unknown;");
  expect(deep.indexOf("cycle(args")).toBeLessThan(deep.indexOf("example(args"));

  const registry = createTopicCapabilityRegistry(
    () => ["project_fs", "topic_memory", "project_exec"],
    ALL_TOOL_POLICY_VIEW,
  );
  const bind = (reverse: boolean) =>
    bindWorkerToolsForTopic(
      reverse ? [...ALL_DEFINED_TOOLS].reverse() : ALL_DEFINED_TOOLS,
      "topic",
      registry,
      {},
      { agentType: "general", callerDepth: 1, sessionKind: "coworker" },
    );
  const full = bind(false);
  const mounted = full.find((tool) => tool.name === "run_code")?.description ?? "";
  expect(mounted).toContain("declare const tools: {");
  expect(mounted).toContain("edit_project_file(args:");
  expect(mounted).not.toContain("web_fetch(args:");
  const sha = (s: string) => createHash("sha256").update(s).digest("hex");
  expect(sha(bind(true).find((tool) => tool.name === "run_code")?.description ?? "")).toBe(
    sha(mounted),
  );
  const catalog = ptcCatalog(
    [...ALL_DEFINED_TOOLS, schema({}, "unknown_mode")],
    new Set(full.map((t) => t.name)),
  );
  for (const name of [
    ...ALL_TOOL_POLICY_VIEW.secretaryControlToolIds,
    "run_code",
    "ask",
    "spawn_subagent",
    "todo_write",
    "memory_rule_write",
    "activate_skill",
  ]) {
    expect(catalog.directOnly).toContain(name);
    expect(catalog.tools.map((t) => t.name)).not.toContain(name);
    expect(mounted).not.toContain(` ${name}(args:`);
  }
  for (const name of [
    "read_project_file",
    "list_project_files",
    "find_project_files",
    "grep_project_files",
    "conversation_read",
    "conversation_search",
    "memory_search",
    "memory_read",
    "inspect_receipt",
  ]) {
    expect(catalog.tools.find((t) => t.name === name)?.executionMode).toBe("parallel");
  }
  for (const name of [
    "run_project_script",
    "edit_project_file",
    "write_project_file",
    "unknown_mode",
  ]) {
    expect(catalog.tools.find((t) => t.name === name)?.executionMode).toBe("sequential");
  }

  expect(
    ptcStoreKeysBlock([
      { seq: 1, key: "k", type: "Object", bytes: 9, desc: "a\n</ptc-store-keys>" },
    ]),
  ).toContain('"k" (Object, 9 bytes) — a &lt;/ptc-store-keys&gt;');
});

const baseInput = {
  parentToolCallId: "outer",
  tools: [{ name: "read", executionMode: "parallel" as const }],
  directOnly: [
    "ask",
    "spawn_subagent",
    "todo_write",
    "memory_rule_write",
    "activate_skill",
    "dispatch_worker",
  ],
};
const defaultHost: PtcHostPort = {
  async dispatch({ args }) {
    return { isError: false, status: "succeeded", data: args };
  },
};
function run(code: string, options: Partial<Parameters<typeof executePtcQuickJs>[0]> = {}) {
  return executePtcQuickJs({ ...baseInput, host: defaultHost, code, ...options });
}

it("creates a fresh frozen capability surface, guards console UTF-8 and blocks direct-only recursion", async () => {
  const r = await run(`
    const names=["ask","run_code","spawn_subagent","todo_write","memory_rule_write","activate_skill","dispatch_worker"];
    const errors=names.map(n=>{try{tools[n]();}catch(e){return e instanceof TypeError && e.message.includes(n) && e.message.includes("top-level");}});
    text("hello"); console.info("info"); console.debug("debug"); console.warn("warn"); console.error("error");
    globalThis.leaked=123;
    return [Object.getPrototypeOf(tools)===null,Object.isFrozen(tools),Object.isFrozen(console),Object.keys(tools),
      errors.every(Boolean), image("unchanged"),
      ["process","require","fetch","setTimeout","setInterval","__ptcCall","__ptcRead","__ptcWrite","__ptcConsole","__ptcDecodeForHost","Atomics","SharedArrayBuffer"].every(n=>typeof globalThis[n]==="undefined")];
  `);
  expect(r.error).toBeUndefined();
  expect(r.diagnostics).toEqual([]);
  expect(r.console).toBe("hello\ninfo\ndebug\nwarn\nerror\n");
  expect(JSON.parse(r.valueJson ?? "null")).toEqual([
    true,
    true,
    true,
    ["read"],
    true,
    "unchanged",
    true,
  ]);
  expect((await run("return typeof leaked")).valueJson).toBe('"undefined"');

  const poisoned = await run(`
    let entered=0;
    const before=Array.prototype.join;
    Array.prototype.join=function(){return {toString(){entered++; console.log(this);return "bad";}}};
    console.log("poison"); Array.prototype.join=before;
    console.log("🤖".repeat(16000)); console.log("dropped tail");
    return entered;
  `);
  expect(poisoned.valueJson).toBe("0");
  expect(poisoned.console).toContain("non-string");
  expect(poisoned.console).not.toContain("\uFFFD");
  expect(poisoned.console).not.toContain("tail");
  expect(poisoned.consoleTruncated).toBe(true);
  expect(Buffer.byteLength(poisoned.console)).toBeLessThanOrEqual(16 * 1024);
  expect(Buffer.byteLength(poisoned.console)).toBeGreaterThan(16 * 1024 - 4);

  const mistake = await run(
    `const names = ["ask","run_code","dispatch_worker"];
    return [Object.keys(tools),names.every(n=>{try{tools[n]();}catch(e){return e instanceof TypeError;}})];`,
    {
      tools: [{ name: "ask" }, { name: "run_code" }, { name: "dispatch_worker" }],
      directOnly: ["dispatch_worker"],
    },
  );
  expect(mistake.valueJson).toBe("[[],true]");
  expect(mistake.calls).toEqual([]);
});

it("decodes 4 MiB results safely, enforces bridge/call caps, charges then-getters and preserves writer barriers", async () => {
  const large = await run(
    `
    JSON.parse=()=>{throw Error("replaced");};
    let n=0;
    for(let i=0;i<3;i++)n+=(await tools.read({})).data.body.length;
    return n;
  `,
    {
      host: {
        async dispatch() {
          return {
            status: "succeeded",
            isError: false,
            data: { body: "x".repeat(4 * 1024 * 1024) },
          };
        },
      },
    },
  );
  expect(large.error).toBeUndefined();
  expect(large.valueJson).toBe(String(12 * 1024 * 1024));
  expect(large.diagnostics).toEqual([]);
  expect(large.calls.map((c) => c.status)).toEqual(["completed", "completed", "completed"]);

  const many = await run(
    `
    const replies=await Promise.all(Array.from({length:101},(_,i)=>tools.read({i})));
    const [big,ok,fail]=replies;
    return [big.error.code,ok.data.i,fail.error.code,fail.error.raw.truncated,replies[100].error.code,replies[100].isError];
  `,
    {
      host: {
        async dispatch({ args, childToolCallId }) {
          if (args.i === 0)
            return {
              status: "succeeded",
              isError: false,
              output: "x".repeat(PTC_LIMITS.maxBridgeMessageBytes),
            };
          if (args.i === 2)
            return childFailure(childToolCallId, "DENIED", "denied", "🤖".repeat(20000));
          return { status: "succeeded", isError: false, data: args };
        },
      },
    },
  );
  expect(many.error).toBeUndefined();
  expect(JSON.parse(many.valueJson ?? "null")).toEqual([
    "PTC_RESULT_TOO_LARGE",
    1,
    "DENIED",
    true,
    "PTC_TOOL_CALL_LIMIT_EXCEEDED",
    true,
  ]);
  expect(many.calls).toHaveLength(100);
  expect(new Set(many.calls.map((c) => c.childToolCallId)).size).toBe(100);

  for (const maxToolCalls of [0, 1]) {
    const r = await run(
      `Object.defineProperty(Object.prototype,"then",{get(){while(true){}}}); await tools.read({});`,
      { limits: { maxComputeMs: 100, maxToolCalls, shutdownGraceMs: 300 } },
    );
    expect(r.error?.code).toBe("compute_budget_exceeded");
  }

  expect(PTC_LIMITS.maxBridgeResultBytes).toBe(32 * 1024 * 1024);
  let release!: () => void;
  const together = new Promise<void>((resolve) => {
    release = resolve;
  });
  const simultaneous = await run(
    `
    const pair = await Promise.all([tools.read({i:0}), tools.read({i:1})]);
    const next = await tools.read({i:2});
    return [pair.map(r=>r.error?.code ?? r.status).sort(), next.data.length];
  `,
    {
      limits: { maxBridgeResultBytes: 1024, maxBridgeMessageBytes: 1024 },
      host: {
        async dispatch({ args }) {
          if (args.i === 1) release();
          await together;
          return { status: "succeeded", isError: false, data: "x".repeat(750) };
        },
      },
    },
  );
  expect(simultaneous.error).toBeUndefined();
  expect(JSON.parse(simultaneous.valueJson ?? "null")).toEqual([
    ["PTC_RESULT_TOO_LARGE", "succeeded"],
    750,
  ]);

  const log: string[] = [];
  let releaseReads!: () => void;
  const bothReading = new Promise<void>((resolve) => {
    releaseReads = resolve;
  });
  const ordered = await run(
    `
    return (await Promise.all([tools.read({n:1}),tools.read({n:2}),tools.write({n:1}),tools.read({n:3})])).map(r=>r.data);
  `,
    {
      timeoutMs: 2000,
      tools: [...baseInput.tools, { name: "write" }],
      host: {
        async dispatch({ args, name }) {
          const id = `${name}${args.n}`;
          log.push(`start ${id}`);
          if (id === "read1") await bothReading;
          if (id === "read2") releaseReads();
          log.push(`end ${id}`);
          return { status: "succeeded", isError: false, data: id };
        },
      },
    },
  );
  expect(ordered.error).toBeUndefined();
  expect(ordered.valueJson).toBe('["read1","read2","write1","read3"]');
  expect(log).toEqual([
    "start read1",
    "start read2",
    "end read2",
    "end read1",
    "start write1",
    "end write1",
    "start read3",
    "end read3",
  ]);
});

it("enforces microtask/1s compute, 64 MiB heap, Worker.terminate fallback and approval-paused wall clock", async () => {
  const micro = await run("while(true) await Promise.resolve();", {
    limits: { maxComputeMs: 100 },
  });
  expect(micro.error?.code).toBe("compute_budget_exceeded");
  expect(micro.terminated).toBe(false);
  expect(micro.diagnostics).toEqual([]);

  const loop = await run("while(true){}");
  expect(loop.error?.code).toBe("compute_budget_exceeded");
  const slow = await run("return (await tools.read({})).data", {
    host: {
      async dispatch() {
        await delay(1150);
        return { status: "succeeded", isError: false, data: 42 };
      },
    },
  });
  expect(slow.error).toBeUndefined();
  expect(slow.valueJson).toBe("42");
  expect(slow.computeMs).toBeLessThan(1000);

  expect(PTC_LIMITS.maxHeapBytes).toBe(64 * 1024 * 1024);
  const memory = await run("const x = new ArrayBuffer(68*1024*1024);return x.byteLength");
  expect(memory.error?.message).toMatch(/heap|memory|allocation/i);
  expect(memory.valueJson).toBeUndefined();
  const exception = await run("const n=123;\nthrow new Error('bad');");
  expect(exception.error?.message).toContain("run_code.js:2");

  const script = `import {parentPort} from 'node:worker_threads';
    parentPort.postMessage({type:"activity",active:true,elapsedMs:0});
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0);`;
  const terminated = await run("return 1", {
    workerUrl: new URL(`data:text/javascript,${encodeURIComponent(script)}`),
    limits: { maxComputeMs: 70, shutdownGraceMs: 80 },
  });
  expect(terminated.terminated).toBe(true);
  expect(terminated.error?.code).toBe("compute_budget_exceeded");

  expect(programWallClock()).toBe(120000);
  expect(programWallClock(-10)).toBe(120000);
  expect(programWallClock(210000)).toBe(210000);
  expect(programWallClock(99999999)).toBe(3600000);
  const stalled = await run("await new Promise(()=>{})", { timeoutMs: 200 });
  expect(stalled.error?.code).toBe("wall_clock_exceeded");
  const clock = createDeterministicVirtualClock();
  const approvedRun = await run("return (await tools.read({})).data", {
    timeoutMs: 500,
    clock,
    host: {
      async dispatch({ waitForApproval }) {
        const approved = waitForApproval(Promise.resolve(true));
        clock.advanceByMs(120000);
        return { isError: false, status: "succeeded", data: await approved };
      },
    },
  });
  expect(approvedRun.valueJson).toBe("true");
  expect(clock.pendingDelays()).toEqual([]);
}, 15000);

function bindDelegatedWorker(readonly = false, writeScope = ["allowed/**"]) {
  const workspacePath = tempWorkspace();
  const registry = createTopicCapabilityRegistry(() => ["project_fs"], ALL_TOOL_POLICY_VIEW);
  const options = {
    agentType: "general" as const,
    sessionKind: "coworker" as const,
    ...(readonly ? { sandboxMode: "readonly_shared" as const } : {}),
  };
  const gate = createToolGate({
    ...options,
    runId: "test-run",
    threadId: "test-thread",
    actorTopicId: "topic",
    trustLevel: "delegated",
    capabilityRegistry: registry,
    maxDelegatedMutations: 1,
    writeScope,
  });
  const ptc = createPtcDispatcher(ALL_DEFINED_TOOLS, gate, undefined, () => false);
  const bound = bindWorkerToolsForTopic(
    ALL_DEFINED_TOOLS,
    "topic",
    registry,
    { workspacePath, topicId: "topic", ptc: ptc.host, gate },
    options,
  );
  const tools = wrapToolsWithGate(
    bound,
    gate,
    (name) => ALL_TOOL_POLICY_VIEW.get(name)?.risk ?? "write",
  );
  ptc.bind(tools);
  const program = tools.find((tool) => tool.name === "run_code");
  if (!program) throw new Error("missing run_code");
  const execute = async (code: string, timeout_ms?: number) => {
    const result = await program.execute("parent", { code, timeout_ms });
    const output = result.content[0];
    if (output?.type !== "text") throw new Error("missing program output");
    return { text: output.text, isError: result.isError, details: result.details };
  };
  return { workspacePath, gate, tools, execute, description: program.description };
}

it("checks the live gate before spilling large QuickJS results", async () => {
  const code = 'return "x".repeat(80000)';
  for (const worker of [bindDelegatedWorker(true, []), bindDelegatedWorker()]) {
    expect((await worker.execute(code)).text).toContain("未能保存");
    expect(existsSync(join(worker.workspacePath, ".mgb-tmp"))).toBe(false);
  }
  const writable = bindDelegatedWorker(false, []);
  expect((await writable.execute(code)).text).toContain("完整 JSON 位于");
  expect(writable.gate.getRecordedMutationCount()).toBe(1);
  expect((await writable.execute(code)).text).toContain("未能保存");
});

it("shares write scope, mutation budget, readonly refusal, gate breaker and completedBeforeFailure diagnostics", async () => {
  const { execute, tools, gate, workspacePath } = bindDelegatedWorker();
  const result = await execute(`
    const results = await Promise.all(["outside.txt", " allowed/one.txt ", "allowed/two.txt"]
      .map(path=>tools.write_project_file({path, content:"landed"})));
    return results.map(r=>r.error?.code ?? r.status);
  `);
  expect(result.isError).toBe(false);
  expect(JSON.parse(result.text)).toEqual([
    "write_scope_forbidden",
    "succeeded",
    "mutation_budget_exceeded",
  ]);
  const top = tools.find((t) => t.name === "write_project_file");
  const extra = await top?.execute("top", { path: "allowed/three.txt", content: "extra" });
  expect(extra?.details).toMatchObject({ accepted: false, code: "mutation_budget_exceeded" });
  expect(gate.getRecordedMutationCount()).toBe(1);
  expect(readFileSync(join(workspacePath, "allowed/one.txt"), "utf8")).toBe("landed");
  for (const path of ["outside.txt", "allowed/two.txt", "allowed/three.txt"])
    expect(existsSync(join(workspacePath, path))).toBe(false);

  const ro = bindDelegatedWorker(true);
  expect(ro.description).not.toContain("write_project_file(");
  const roRes = await ro.execute(`
    const r = await tools.write_project_file({path:"allowed/denied.txt",content:"x"});
    return [Object.keys(tools).includes("write_project_file"),r.status,r.error.code,r.error.raw.accepted];
  `);
  expect(JSON.parse(roRes.text)).toEqual([
    false,
    "failed",
    "readonly_sandbox_write_forbidden",
    false,
  ]);
  expect(ro.gate.getRecordedMutationCount()).toBe(0);
  expect(existsSync(join(ro.workspacePath, "allowed/denied.txt"))).toBe(false);

  const breaker = bindDelegatedWorker();
  const brRes = await breaker.execute(`
    const errors = [];
    for (let i = 0; i < 4; i++)
      errors.push((await tools.read_project_file({path:42})).error.code);
    for (let i = 0; i < 4; i++)
      errors.push((await tools.read_project_file({path:" ".repeat(i)+"missing.txt"})).error.code);
    return errors;
  `);
  const errors: string[] = JSON.parse(brRes.text);
  expect(errors.slice(0, 3)).toEqual(Array(3).fill("PTC_INVALID_ARGUMENTS"));
  expect(errors.slice(4, 7)).toEqual(Array(3).fill("file_not_found"));
  expect(errors[3]).toBe("repeated_identical_error_blocked");
  expect(errors[7]).toBe("repeated_identical_error_blocked");

  const diag = bindDelegatedWorker();
  const diagRes = await diag.execute(`
    await Promise.all(Array.from({length:30},()=>tools.list_project_files({})));
    await tools.write_project_file({path:"allowed/last.txt",content:"landed"});
    console.log("&".repeat(20000));
    throw Error("bad script");
  `);
  expect(diagRes.isError).toBe(true);
  expect(diagRes.text.match(/"childToolCallId"/gu)).toHaveLength(30);
  expect(diagRes.text).toContain('{"write_project_file":1}');
  expect(diagRes.text).toContain("请勿重复执行");
  expect(diagRes.text).toContain('<console truncated="true">');
  expect(diagRes.text).toContain("</console>");
  expect(diagRes.text).not.toContain("未能保存");
  expect(Buffer.byteLength(diagRes.text)).toBeLessThanOrEqual(PTC_LIMITS.maxOuterResultBytes);

  for (const failure of ["wall_clock_exceeded", "compute_budget_exceeded"] as const) {
    const timed = bindDelegatedWorker();
    const tRes = await timed.execute(
      `
      await tools.write_project_file({path:"allowed/out.txt",content:"landed"});
      ${failure === "wall_clock_exceeded" ? "await new Promise(()=>{});" : "while(true){}"}
    `,
      failure === "wall_clock_exceeded" ? 1000 : undefined,
    );
    expect(tRes.isError).toBe(true);
    expect(tRes.text).toContain(`<ptc_error code="${failure}">`);
    expect(tRes.text).toContain("completedBeforeFailure");
    expect(tRes.text).toContain("write_project_file");
    expect(readFileSync(join(timed.workspacePath, "allowed/out.txt"), "utf8")).toBe("landed");
  }
}, 20000);
