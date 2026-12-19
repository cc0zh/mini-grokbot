import { setTimeout as delay } from "node:timers/promises";
import { expect, it } from "vitest";
import { createDeterministicVirtualClock } from "../../infra/virtual-clock.js";
import { childFailure, PTC_LIMITS, type PtcHostPort, programWallClock } from "./contracts.js";
import { executePtcQuickJs } from "./quickjs-executor.js";

const input = {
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
const host: PtcHostPort = {
  async dispatch({ args }) {
    return { isError: false, status: "succeeded", data: args };
  },
};
function run(code: string, options: Partial<Parameters<typeof executePtcQuickJs>[0]> = {}) {
  return executePtcQuickJs({ ...input, host, code, ...options });
}

it("creates a fresh frozen capability surface with non-enumerable direct-only stubs", async () => {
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
});

it("guards the console sink against a guest formatter returning an object and bounds UTF-8", async () => {
  const r = await run(`
    let entered=0;
    const before=Array.prototype.join;
    Array.prototype.join=function(){return {toString(){entered++; console.log(this);return "bad";}}};
    console.log("poison"); Array.prototype.join=before;
    console.log("🤖".repeat(16000)); console.log("dropped tail");
    return entered;
  `);
  expect(r.valueJson).toBe("0");
  expect(r.console).toContain("non-string");
  expect(r.console).not.toContain("�");
  expect(r.console).not.toContain("tail");
  expect(r.consoleTruncated).toBe(true);
  expect(Buffer.byteLength(r.console)).toBeLessThanOrEqual(16 * 1024);
  expect(Buffer.byteLength(r.console)).toBeGreaterThan(16 * 1024 - 4);
});

it("prevents a host catalog mistake from admitting recursion or a direct-only tool", async () => {
  const result = await run(
    `const names = ["ask","run_code","dispatch_worker"];
    return [Object.keys(tools),names.every(n=>{try{tools[n]();}catch(e){return e instanceof TypeError;}})];`,
    {
      tools: [{ name: "ask" }, { name: "run_code" }, { name: "dispatch_worker" }],
      directOnly: ["dispatch_worker"],
    },
  );
  expect(result.valueJson).toBe("[[],true]");
  expect(result.calls).toEqual([]);
});

it("directly decodes repeated 4 MiB results before settling, even if the guest replaces JSON.parse", async () => {
  const result = await run(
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
  expect(result.error).toBeUndefined();
  expect(result.valueJson).toBe(String(12 * 1024 * 1024));
  expect(result.diagnostics).toEqual([]);
  expect(result.calls.map((c) => c.status)).toEqual(["completed", "completed", "completed"]);
});

it("returns oversized results and calls beyond 100 as values without cancelling siblings", async () => {
  const r = await run(
    `
    const replies=await Promise.all(Array.from({length:101},(_,i)=>tools.read({i})));
    const [large,ok,fail]=replies;
    return [large.error.code,ok.data.i,fail.error.code,fail.error.raw.truncated,replies[100].error.code,replies[100].isError];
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
  expect(r.error).toBeUndefined();
  expect(JSON.parse(r.valueJson ?? "null")).toEqual([
    "PTC_RESULT_TOO_LARGE",
    1,
    "DENIED",
    true,
    "PTC_TOOL_CALL_LIMIT_EXCEEDED",
    true,
  ]);
  expect(r.calls).toHaveLength(100);
  expect(new Set(r.calls.map((c) => c.childToolCallId)).size).toBe(100);
  expect(r.diagnostics).toEqual([]);
});

it("charges then getters on success and asynchronous call-limit refusal to the guest", async () => {
  for (const maxToolCalls of [0, 1]) {
    const r = await run(
      `Object.defineProperty(Object.prototype,"then",{get(){while(true){}}}); await tools.read({});`,
      { limits: { maxComputeMs: 100, maxToolCalls, shutdownGraceMs: 300 } },
    );
    expect(r.error?.code).toBe("compute_budget_exceeded");
  }
});

it("charges simultaneous bridge replies until consumed and releases capacity for the next page", async () => {
  expect(PTC_LIMITS.maxBridgeResultBytes).toBe(32 * 1024 * 1024);
  let release!: () => void;
  const together = new Promise<void>((resolve) => {
    release = resolve;
  });
  const result = await run(
    `
    const pair = await Promise.all([tools.read({i:0}), tools.read({i:1})]);
    const next = await tools.read({i:2});
    return [pair.map(r=>r.error?.code ?? r.status).sort(), next.data.length];
  `,
    {
      limits: { maxBridgeResultBytes: 1024, maxBridgeMessageBytes: 1024 },
      host: {
        async dispatch({ args }) {
          // Release both reads in the same host event-loop turn, before a
          // consumption acknowledgement can arrive from the worker.
          if (args.i === 1) release();
          await together;
          return { status: "succeeded", isError: false, data: "x".repeat(750) };
        },
      },
    },
  );
  expect(result.error).toBeUndefined();
  expect(JSON.parse(result.valueJson ?? "null")).toEqual([
    ["PTC_RESULT_TOO_LARGE", "succeeded"],
    750,
  ]);
});

it("runs Promise.all reads concurrently and waits for a queued writer before the next read", async () => {
  const log: string[] = [];
  let release!: () => void;
  const bothReading = new Promise<void>((resolve) => {
    release = resolve;
  });
  const result = await run(
    `
    return (await Promise.all([tools.read({n:1}),tools.read({n:2}),tools.write({n:1}),tools.read({n:3})])).map(r=>r.data);
  `,
    {
      timeoutMs: 2000,
      tools: [...input.tools, { name: "write" }],
      host: {
        async dispatch({ args, name }) {
          const id = `${name}${args.n}`;
          log.push(`start ${id}`);
          if (id === "read1") await bothReading;
          if (id === "read2") release();
          log.push(`end ${id}`);
          return { status: "succeeded", isError: false, data: id };
        },
      },
    },
  );
  expect(result.error).toBeUndefined();
  expect(result.valueJson).toBe('["read1","read2","write1","read3"]');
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

it("interrupts an endless chain of microtasks without waiting for forced termination", async () => {
  const r = await run("while(true) await Promise.resolve();", { limits: { maxComputeMs: 100 } });
  expect(r.error?.code).toBe("compute_budget_exceeded");
  expect(r.terminated).toBe(false);
  expect(r.diagnostics).toEqual([]);
});

it("interrupts pure computation at one second but excludes longer tool I/O", async () => {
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
}, 12000);

it("enforces a real 64 MiB QuickJS heap and preserves source line numbers", async () => {
  expect(PTC_LIMITS.maxHeapBytes).toBe(64 * 1024 * 1024);
  const memory = await run("const x = new ArrayBuffer(68*1024*1024);return x.byteLength");
  expect(memory.error?.message).toMatch(/heap|memory|allocation/i);
  expect(memory.valueJson).toBeUndefined();
  const exception = await run("const n=123;\nthrow new Error('bad');");
  expect(exception.error?.message).toContain("run_code.js:2");
});

it("uses Worker.terminate after grace if a native operation never cooperates", async () => {
  const script = `import {parentPort} from 'node:worker_threads';
    parentPort.postMessage({type:"activity",active:true,elapsedMs:0});
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0);`;
  const stalled = await run("return 1", {
    workerUrl: new URL(`data:text/javascript,${encodeURIComponent(script)}`),
    limits: { maxComputeMs: 70, shutdownGraceMs: 80 },
  });
  expect(stalled.terminated).toBe(true);
  expect(stalled.error?.code).toBe("compute_budget_exceeded");
});

it("stops a stalled root by wall clock, excluding only time spent waiting for host approval", async () => {
  expect(programWallClock()).toBe(120000);
  expect(programWallClock(-10)).toBe(120000);
  expect(programWallClock(210000)).toBe(210000);
  expect(programWallClock(99999999)).toBe(3600000);
  const stalled = await run("await new Promise(()=>{})", { timeoutMs: 200 });
  expect(stalled.error?.code).toBe("wall_clock_exceeded");
  const clock = createDeterministicVirtualClock();
  const r = await run("return (await tools.read({})).data", {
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
  expect(r.valueJson).toBe("true");
  expect(clock.pendingDelays()).toEqual([]);
});
