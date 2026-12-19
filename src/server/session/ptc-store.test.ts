import { join } from "node:path";
import { expect, it } from "vitest";
import { createTurnTempDir } from "../http/turn-service-fixture.js";
import { openDatabase } from "../infra/sqlite-executor.js";
import { PTC_LIMITS, type PtcHostPort } from "../tools/ptc/contracts.js";
import { executePtcQuickJs } from "../tools/ptc/quickjs-executor.js";
import { createSessionStore } from "./session-store.js";

function createDatabase(file = ":memory:") {
  const db = openDatabase(file);
  const store = createSessionStore(db);
  const topic = store.createTopic({ title: "topic", autoDispatch: false, capabilityPackIds: [] });
  const make = (name: string) => {
    const threadId = store.createWorkerSession({ topicId: topic.id, name }).id;
    const { runId, inputMessage } = store.startRun({
      threadId,
      userText: name,
      submissionId: name,
    });
    const port = store.ptc.forRun(threadId, runId, store.mailbox.getThreadEpoch(threadId));
    return { threadId, runId, port, inputMessage };
  };
  const { threadId, runId, port, inputMessage } = make("thread-a");
  const host: PtcHostPort = {
    store: port,
    async dispatch({ args }) {
      return { isError: false, status: "succeeded", data: args };
    },
  };
  const run = (code: string, options: Partial<Parameters<typeof executePtcQuickJs>[0]> = {}) =>
    executePtcQuickJs({
      parentToolCallId: "parent",
      code,
      tools: [{ name: "read" }],
      host,
      ...options,
    });
  return { db, store, threadId, runId, port, inputMessage, make, host, run };
}
const yes = () => true;
const value = (key: string, value: unknown) => ({ key, valueJson: JSON.stringify(value) });

it("loads a multi-MiB value in a resumed promise job without leaking a QuickJS context", async () => {
  const { run, db, port } = createDatabase();
  try {
    const size = 4 * 1024 * 1024;
    port.commit([value("blob", { body: "x".repeat(size) })], yes);
    const result = await run(
      `
      await tools.read({});
      const copy = load("blob");
      copy.body = "";
      return load("blob").body.length;
    `,
      { limits: { maxComputeMs: 250 } },
    );
    expect(result.error).toBeUndefined();
    expect(result.valueJson).toBe(String(size));
    expect(result.diagnostics).toEqual([]);
  } finally {
    db.close();
  }
});

it("rejects oversized staged values synchronously without losing a prior stage", async () => {
  const { run, db, port } = createDatabase();
  try {
    const result = await run(
      `
      store("existing", 42);
      const errors = [];
      try {store("existing", "x".repeat(1024));} catch(e){errors.push(e.message);}
      store("other","x".repeat(900));
      try {store("last", "y".repeat(900));} catch(e){errors.push(e.message);}
      return [load("existing"),load("last")===undefined,...errors];
    `,
      { limits: { maxBridgeMessageBytes: 1024, maxStoreBytes: 1600 } },
    );
    expect(result.error).toBeUndefined();
    expect(JSON.parse(result.valueJson ?? "null")).toEqual([
      42,
      true,
      expect.stringContaining("16 MiB"),
      expect.stringContaining("32 MiB"),
    ]);
    expect(port.index().map((v) => v.key)).toEqual(["other", "existing"]);
  } finally {
    db.close();
  }
});

it("commits ordinary guest exceptions even when their message mentions memory exhaustion", async () => {
  const { run, db, port } = createDatabase();
  try {
    const result = await run('store("ok", true); throw Error("out of memory")');
    expect(result.error?.code).toBe("guest_error");
    expect(result.storedKeys).toEqual(["ok"]);
    expect(port.index()).toMatchObject([{ key: "ok", type: "Boolean" }]);
  } finally {
    db.close();
  }
});

it("rejects non-JSON values before staging, clones on every read and keeps state across a WAL reopen", async () => {
  const file = join(createTurnTempDir(), "ptc.sqlite");
  const { db, run, make, port, threadId, runId } = createDatabase(file);
  try {
    const result = await run(`
      const cycle={};cycle.me=cycle;
      const bad=[undefined,Symbol(),1n,()=>1, new Map(), new Set(), new Date(), new (class X{})(), /x/,
        cycle, [undefined], {nested:()=>false}, {get value(){return 1}}, {toJSON(){return 1}}, NaN, Infinity, [,,], Promise.resolve(1)];
      const refused=bad.map((v,i)=>{try{store("bad"+i,v);return false;}catch{return true;}});
      for (const key of [null,"","x".repeat(257),35]){
        try{store(key,1);refused.push(false);}catch{}
        try{load(key);refused.push(false);}catch{}
      }
      try{store("bad-desc",0,{});refused.push(false);}catch{}
      store("k\\0ey",{v:["🤖",null]},"test\\0desc");
      store("items", [1,2,3]);
      store("bool",false);store("num",3);store("nil",null);store("s","x");
      JSON.parse=()=>false;
      const copy=load("items"); copy[1]=4;
      return [refused.every(Boolean),load("items"),load("k\\0ey"),load("not-there")===undefined];
    `);
    expect(result.error).toBeUndefined();
    expect(JSON.parse(result.valueJson ?? "null")).toEqual([
      true,
      [1, 2, 3],
      { v: ["🤖", null] },
      true,
    ]);
    expect(result.storedKeys).toHaveLength(6);
    expect(
      port
        .index()
        .map((e) => e.type)
        .sort(),
    ).toEqual(["Array", "Boolean", "Number", "Object", "String", "null"]);
    const seq = port.index().find((entry) => entry.key === "items")?.seq;
    if (!seq) throw new Error("no version");
    const other = make("thread-b");
    expect(other.port.index()).toEqual([]);
    expect(other.port.read("items", seq)).toBeUndefined();
    const loaded = await run(`
      JSON.parse = () => null;
      const copy = load("items");copy.length = 0;
      return [load("k\\0ey"),load("items"),load("bool"),load("num"),load("nil"),load("s")];
    `);
    expect(loaded.diagnostics).toEqual([]);
    expect(JSON.parse(loaded.valueJson ?? "null")).toEqual([
      { v: ["🤖", null] },
      [1, 2, 3],
      false,
      3,
      null,
      "x",
    ]);
  } finally {
    db.close();
  }
  const reopened = openDatabase(file);
  try {
    const store = createSessionStore(reopened);
    const reader = store.ptc.forRun(threadId, runId, store.mailbox.getThreadEpoch(threadId));
    const entry = reader.index().find((row) => row.key === "k\0ey");
    expect(entry?.desc).toBe("test\0desc");
    expect(reader.read("k\0ey", entry?.seq ?? 0)).toBe(JSON.stringify({ v: ["🤖", null] }));
  } finally {
    reopened.close();
  }
});

it("validates a whole version batch, checks the live epoch and rechecks cancellation after writes", () => {
  const { db, store, port, threadId } = createDatabase();
  try {
    port.commit([value("a", 1)], yes);
    const before = port.index();
    let checks = 0;
    expect(() => port.commit([value("a", 2), value("b", true)], () => ++checks === 1)).toThrow(
      "cancelled",
    );
    expect(checks).toBe(2);
    expect(port.index()).toEqual(before);
    expect(() => port.commit([value("b", 1), value("", 1)], yes)).toThrow("key");
    expect(port.index()).toEqual(before);
    port.commit([value("a", 2)], yes);
    const active = port.index();
    expect(active[0]?.seq).toBeGreaterThan(before[0]?.seq ?? 0);
    expect(port.read("a", before[0]?.seq ?? 0)).toBe("1");
    expect(port.read("a", active[0]?.seq ?? 0)).toBe("2");
    store.mailbox.bumpThreadEpoch(threadId);
    expect(() => port.commit([value("a", 4)], yes)).toThrow("stale");
    expect(port.index()).toEqual([]);
    expect(store.ptc.index(threadId)).toEqual(active);
    expect(db.prepare("SELECT count(*) n FROM ptc_store_versions").get()?.n).toBe(2);
  } finally {
    db.close();
  }
});

it("limits a single JSON value to 16 MiB and charges only the newest live version of each key against 32 MiB", () => {
  const { db, port } = createDatabase();
  try {
    const json = JSON.stringify("x".repeat(PTC_LIMITS.maxBridgeMessageBytes - 2));
    expect(() => port.commit([{ key: "large", valueJson: `${json} ` }], yes)).toThrow("16 MiB");
    port.commit(
      [
        { key: "a", valueJson: json },
        { key: "b", valueJson: json },
      ],
      yes,
    );
    const full = port.index();
    expect(full.reduce((s, r) => s + r.bytes, 0)).toBe(PTC_LIMITS.maxStoreBytes);
    expect(() => port.commit([value("c", 1)], yes)).toThrow("32 MiB");
    expect(port.index()).toEqual(full);
    port.commit([value("a", false), value("c", 1)], yes);
    expect(port.index()).toHaveLength(3);
  } finally {
    db.close();
  }
}, 15000);

it.each([
  "cancelled",
  "wall_clock_exceeded",
  "compute_budget_exceeded",
  "guest_finished_with_pending_calls",
  "worker_error",
] as const)("discards every staged key after %s", async (mode) => {
  const { run, db, host, port } = createDatabase();
  const controller = new AbortController();
  try {
    port.commit([value("old", 1)], yes);
    const before = port.index();
    const start = 'store("old",2);store("new",3);';
    const code = {
      cancelled: "await tools.read({});",
      wall_clock_exceeded: "await new Promise(()=>{});",
      compute_budget_exceeded: "while (true) {}",
      guest_finished_with_pending_calls: "tools.read({});throw Error('early');",
      worker_error: "return new ArrayBuffer(70*1024*1024);",
    }[mode];
    const result = await run(start + code, {
      signal: controller.signal,
      host: {
        ...host,
        async dispatch(call) {
          if (mode === "cancelled") controller.abort();
          return host.dispatch(call);
        },
      },
      ...(mode === "wall_clock_exceeded" ? { timeoutMs: 600 } : {}),
      limits: { maxComputeMs: 180, shutdownGraceMs: 200 },
    });
    expect(result.error?.code).toBe(mode);
    expect(result.storedKeys).toEqual([]);
    expect(port.index()).toEqual(before);
    expect(db.prepare("SELECT count(*) n FROM ptc_store_versions").get()?.n).toBe(1);
    if (mode === "guest_finished_with_pending_calls")
      expect(result.calls[0]?.status).toBe("outcome_unknown");
  } finally {
    db.close();
  }
});

it("discards a worker's final staged messages if it crashes before clean shutdown", async () => {
  const { db, run, port } = createDatabase();
  try {
    const script = `import {parentPort} from "node:worker_threads";
      parentPort.postMessage({type:"stage",write:{key:"bad",valueJson:"42"}});
      parentPort.postMessage({type:"end",pendingRequestIds:[],valueJson:"1"});
      process.exit(9);`;
    const r = await run("return 1", {
      workerUrl: new URL(`data:text/javascript,${encodeURIComponent(script)}`),
    });
    expect(r.error?.code).toBe("worker_error");
    expect(r.valueJson).toBeUndefined();
    expect(port.index()).toEqual([]);
  } finally {
    db.close();
  }
});
