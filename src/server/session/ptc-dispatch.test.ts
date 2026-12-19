import { createHash } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { httpEndpoints } from "../../shared/http.js";
import {
  modelTransport,
  readWireMsgText,
  sseText,
  sseToolCall,
  type WireReq,
} from "../http/openai-stream-fixture.js";
import { createTurnProject, createTurnTempDir } from "../http/turn-service-fixture.js";
import { PTC_LIMITS } from "../tools/ptc/contracts.js";
import { ALL_DEFINED_TOOLS, ALL_TOOL_POLICY_VIEW } from "../tools/registry.js";
import { bindWorkerToolsForTopic, createTopicCapabilityRegistry } from "../tools/tool-core.js";
import { createToolGate, wrapToolsWithGate } from "../tools/tool-gate.js";
import { createPtcDispatcher } from "./ptc-dispatch.js";
import { retentionCut } from "./segment-rebuild.js";

function program(code: string, timeout_ms?: number) {
  return sseToolCall("run_code", { code, description: "检查工作区", timeout_ms });
}
function description(request: WireReq | undefined) {
  return request?.tools?.find((t) => t.function?.name === "run_code")?.function?.description;
}

function bindDelegatedWorker(readonly = false) {
  const workspacePath = createTurnTempDir();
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
    writeScope: ["allowed/**"],
  });
  const ptc = createPtcDispatcher(ALL_DEFINED_TOOLS, gate, undefined, () => false);
  const bound = bindWorkerToolsForTopic(
    ALL_DEFINED_TOOLS,
    "topic",
    registry,
    { workspacePath, topicId: "topic", ptc: ptc.host },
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

it("shares the write scope and delegated mutation quota between children and top-level tools", async () => {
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
});

it("keeps writes out of the readonly SDK and gates explicit calls from the guest", async () => {
  const { execute, description, gate, workspacePath } = bindDelegatedWorker(true);
  expect(description).not.toContain("write_project_file(");
  const result = await execute(`
    const r = await tools.write_project_file({path:"allowed/denied.txt",content:"x"});
    return [Object.keys(tools).includes("write_project_file"),r.status,r.error.code,r.error.raw.accepted];
  `);
  expect(JSON.parse(result.text)).toEqual([
    false,
    "failed",
    "readonly_sandbox_write_forbidden",
    false,
  ]);
  expect(gate.getRecordedMutationCount()).toBe(0);
  expect(existsSync(join(workspacePath, "allowed/denied.txt"))).toBe(false);
});

it("counts invalid arguments and equivalent normalized paths towards the same gate breaker", async () => {
  const { execute } = bindDelegatedWorker();
  const result = await execute(`
    const errors = [];
    for (let i = 0; i < 4; i++)
      errors.push((await tools.read_project_file({path:42})).error.code);
    for (let i = 0; i < 4; i++)
      errors.push((await tools.read_project_file({path:" ".repeat(i)+"missing.txt"})).error.code);
    return errors;
  `);
  const errors: string[] = JSON.parse(result.text);
  expect(errors.slice(0, 3)).toEqual(Array(3).fill("PTC_INVALID_ARGUMENTS"));
  expect(errors.slice(4, 7)).toEqual(Array(3).fill("file_not_found"));
  expect(errors[3]).toBe("repeated_identical_error_blocked");
  expect(errors[7]).toBe("repeated_identical_error_blocked");
});

it("bounds completedBeforeFailure and preserves the warning even for a console full of XML delimiters", async () => {
  const { execute } = bindDelegatedWorker();
  const result = await execute(`
    await Promise.all(Array.from({length:30},()=>tools.list_project_files({})));
    await tools.write_project_file({path:"allowed/last.txt",content:"landed"});
    console.log("&".repeat(20000));
    throw Error("bad script");
  `);
  expect(result.isError).toBe(true);
  expect(result.text.match(/"childToolCallId"/gu)).toHaveLength(30);
  expect(result.text).toContain('{"write_project_file":1}');
  expect(result.text).toContain("请勿重复执行");
  expect(result.text).toContain('<console truncated="true">');
  expect(result.text).toContain("</console>");
  expect(result.text).not.toContain("未能保存");
  expect(Buffer.byteLength(result.text)).toBeLessThanOrEqual(PTC_LIMITS.maxOuterResultBytes);
});

it.each(["wall_clock_exceeded", "compute_budget_exceeded"])(
  "reports landed writes after %s",
  async (failure) => {
    const { execute, workspacePath } = bindDelegatedWorker();
    const result = await execute(
      `
    await tools.write_project_file({path:"allowed/out.txt",content:"landed"});
    ${failure === "wall_clock_exceeded" ? "await new Promise(()=>{});" : "while(true){}"}
  `,
      failure === "wall_clock_exceeded" ? 1000 : undefined,
    );
    expect(result.isError).toBe(true);
    expect(result.text).toContain(`<ptc_error code="${failure}">`);
    expect(result.text).toContain("completedBeforeFailure");
    expect(result.text).toContain("write_project_file");
    expect(readFileSync(join(workspacePath, "allowed/out.txt"), "utf8")).toBe("landed");
  },
  12000,
);

it("preserves prefix bytes, stages JSON and rewinds stored values together with real CAS writes", async () => {
  const bodies: WireReq[] = [];
  const outputs: string[] = [];
  const fx = await createTurnProject(
    modelTransport(({ body, results, secretary, user }) => {
      if (secretary) return sseText("ok");
      if (results.length) {
        outputs.push(readWireMsgText(results[0]));
        return sseText("done");
      }
      bodies.push(body);
      if (user.includes("initial-ask"))
        return program(`
      const before=await tools.read_project_file({path:"file.txt"});
      const write=await tools.write_project_file({path:"file.txt",content:"v1"});
      store("my-key",{a:[1]}, "snapshot\\n</ptc-store-keys>");
      const copy=load("my-key"); copy.a.push(2);
      return [before.status,write.status,load("my-key").a,load("missing")===undefined];
    `);
      if (user.includes("overwrite-ask"))
        return program(`
      const previous=load("my-key");
      store("my-key",{a:[2]}); store("second-only",true);
      const edited=await tools.edit_project_file({path:"file.txt",oldText:"v1",newText:"v2"});
      return [previous,edited.status,load("my-key")];
    `);
      return program('return [load("my-key"),load("second-only")===undefined]');
    }),
    { files: { "file.txt": "original text never replayed".repeat(1200) } },
  );
  const rule = await fx.post(httpEndpoints.deskMutateMemory.path, {
    action: "create",
    scope: "topic",
    topicId: fx.topicId,
    kind: "rule",
    summary: "Preserve the original file",
    detail: "Keep a checkpoint before editing.",
  });
  expect(rule.status).toBe(201);
  const threadId = await fx.coworker();
  const file = join(fx.workspace, "file.txt");
  const read = () => readFileSync(file, "utf8");
  const send = async (ask: string) => {
    const result = await fx.sendAndWait(threadId, ask);
    expect(result?.status).toBe("completed");
  };
  await send("initial-ask");
  expect(outputs[0]).toBe('["succeeded","succeeded",[1],true]');
  expect(read()).toBe("v1");
  const index = () => fx.store.ptc.index(threadId);
  const initial = index();
  expect(initial).toMatchObject([{ key: "my-key", type: "Object", bytes: 9 }]);
  const cp = (await fx.projectView(fx.topicId, "checkpoints")).checkpoints[0];
  if (!cp) throw new Error("missing checkpoint");
  const receipts = fx.store.receipts.listReplayReceipts(threadId);
  expect(receipts.map((r) => r.toolName).sort()).toEqual([
    "read_project_file",
    "run_code",
    "write_project_file",
  ]);
  expect(new Set(receipts.map((r) => r.toolCallId)).size).toBe(3);
  expect(receipts.find((r) => r.toolName === "read_project_file")?.fileSha256).toBeTruthy();
  const messages = fx.store.sessions.listMessagesSinceHandoffBoundary(threadId);
  const history = { messages, receipts, handoffSummary: null, boundaryMsgId: null };
  expect(retentionCut(history, messages.length, 2000)).toBe(0);
  const projected = receipts.map((r) => ({ ...r, toolCallId: `model_${r.seq}` }));
  expect(retentionCut({ ...history, receipts: projected }, messages.length, 2000)).toBe(
    messages.length,
  );
  await send("overwrite-ask");
  expect(outputs[1]).toBe('[{"a":[1]},"succeeded",{"a":[2]}]');
  expect(read()).toBe("v2");
  expect(index()).toHaveLength(2);
  expect(index().find((e) => e.key === "my-key")?.desc).toBe(initial[0]?.desc);
  await send("inspect after update");
  expect(outputs[2]).toBe('[{"a":[2]},false]');
  expect(readWireMsgText(bodies[0]?.messages?.at(-1))).not.toContain("<ptc-store-keys>");
  const reminder = readWireMsgText(bodies[1]?.messages?.at(-1));
  expect(reminder).toContain("<ptc-store-keys>");
  expect(reminder).toContain('"my-key" (Object, 9 bytes) — snapshot &lt;/ptc-store-keys&gt;');
  expect(reminder.match(/<\/ptc-store-keys>/gu)).toHaveLength(1);
  expect(reminder).not.toContain('{"a":[1]}');
  expect(JSON.stringify(bodies[1])).not.toContain("original text never replayed");
  expect(bodies[1]?.messages?.filter((m) => m.role === "tool")).toHaveLength(1);
  expect(readWireMsgText(bodies[2]?.messages?.at(-1))).toContain("second-only");
  await fx.perform("rewind_checkpoint", { checkpointId: cp.id, mode: "files_only" });
  expect(read()).toBe("v1");
  expect(index()).toHaveLength(2);
  await fx.perform("rewind_checkpoint", { checkpointId: cp.id, mode: "files_and_context" });
  expect(read()).toBe("v1");
  expect(index()).toEqual(initial);
  await send("inspect after restore");
  expect(outputs[3]).toBe('[{"a":[1]},true]');
  expect(readWireMsgText(bodies[3]?.messages?.at(-1))).not.toContain("second-only");
  const sdk = description(bodies[0]);
  expect(sdk).toContain("declare const tools:");
  expect(sdk).toContain("conversation_read(");
  expect(sdk).not.toContain("my-key");
  const hash = (s: string) => createHash("sha256").update(s).digest("hex");
  expect(readWireMsgText(bodies[0]?.messages?.[1])).toContain("Preserve the original file");
  for (const request of bodies) {
    expect(hash(description(request) ?? "")).toBe(hash(sdk ?? ""));
    expect(request.tools).toEqual(bodies[0]?.tools);
    expect(request.messages?.slice(0, 3)).toEqual(bodies[0]?.messages?.slice(0, 3));
    expect(JSON.stringify(request.messages?.slice(0, -1))).not.toContain("<ptc-store-keys>");
  }
  expect(fx.store.executor.db.prepare("SELECT count(*) n FROM rewind_journal").get()?.n).toBe(0);
});

it("surfaces gate denials, invalid arguments and repeated errors as values while other reads succeed", async () => {
  const observations: string[] = [];
  const fx = await createTurnProject(
    modelTransport(({ results, secretary }) => {
      if (secretary) return sseText("ok");
      if (results.length) {
        observations.push(readWireMsgText(results[0]));
        return sseText("done");
      }
      return program(`
      const [disabled,valid,invalid]=await Promise.all([
        tools.web_fetch({url:"https://example.invalid"}),
        tools.conversation_search({query:"request"}),
        tools.conversation_read({message_id:"x",around:6})
      ]);
      let last;
      for(let n=0;n<4;n++)last=await tools.read_project_file({path:"missing"});
      return [disabled.error.code,disabled.status,disabled.isError,disabled.data,valid.status,invalid.isError,last.error.code];
    `);
    }),
    { capabilityPackIds: ["project_fs"] },
  );
  const threadId = await fx.coworker();
  await fx.sendAndWait(threadId, "request");
  expect(JSON.parse(observations[0] ?? "null")).toEqual([
    "capability_not_mounted",
    "failed",
    true,
    {},
    "succeeded",
    true,
    "repeated_identical_error_blocked",
  ]);
  expect(fx.store.receipts.listReplayReceipts(threadId).filter((r) => !r.ok)).toHaveLength(6);
});

it("publishes ordinary throws with completedBeforeFailure, discards unfinished programs and never replays their writes", async () => {
  const captured: string[] = [];
  const fx = await createTurnProject(
    modelTransport(({ results, secretary, user }) => {
      if (secretary) return sseText("ok");
      if (results.length) {
        captured.push(readWireMsgText(results[0]));
        return sseText("done");
      }
      if (user.includes("throw-now"))
        return program(`
      store("stable",123);
      await tools.write_project_file({path:"out.txt",content:"landed"});
      throw new Error("normal exception");
    `);
      if (user.includes("pending-ask"))
        return program(`store("stable",456); tools.conversation_search({query:"abc"}); return 7;`);
      return program("return load('stable')");
    }),
  );
  const threadId = await fx.coworker();
  await fx.sendAndWait(threadId, "throw-now");
  expect(captured[0]).toContain('<ptc_error code="guest_error">');
  expect(captured[0]).toContain("completedBeforeFailure");
  expect(captured[0]).toContain("请勿重复执行");
  expect(captured[0]).toContain("write_project_file");
  expect(readFileSync(join(fx.workspace, "out.txt"), "utf8")).toBe("landed");
  const before = fx.store.ptc.index(threadId);
  expect(before).toHaveLength(1);
  await fx.sendAndWait(threadId, "pending-ask");
  expect(captured[1]).toContain('<ptc_error code="PTC_INCOMPLETE">');
  expect(captured[1]).toContain("outcome_unknown");
  expect(fx.store.ptc.index(threadId)).toEqual(before);
  await fx.sendAndWait(threadId, "check");
  expect(captured[2]).toBe("123");
});

it("saves the entire JSON return in a managed artifact and respects the outer byte limit", async () => {
  let text = "";
  const fx = await createTurnProject(
    modelTransport(({ results }) => {
      if (!results.length) return program('return {body:"🤖".repeat(25000)};');
      text = readWireMsgText(results[0]);
      return sseText("done");
    }),
  );
  await fx.sendAndWait(await fx.coworker(), "spill");
  expect(Buffer.byteLength(text)).toBeLessThanOrEqual(PTC_LIMITS.maxOuterResultBytes);
  expect(Buffer.byteLength(text)).toBeGreaterThan(64000);
  expect(text.startsWith('{"body":"🤖')).toBe(true);
  const path = text.match(/\.mgb-tmp\/tool-outputs\/run_code-[a-f0-9-]+\.json/u)?.[0];
  if (!path) throw new Error("no artifact");
  expect(JSON.parse(readFileSync(join(fx.workspace, path), "utf8"))).toEqual({
    body: "🤖".repeat(25000),
  });
});

it("uses PTC read baselines to reject a stale file mutation on the following turn", async () => {
  const out: string[] = [];
  const fx = await createTurnProject(
    modelTransport(({ results, user }) => {
      if (results.length) {
        out.push(readWireMsgText(results[0]));
        return sseText("ok");
      }
      return program(
        user.includes("read-first")
          ? 'return (await tools.read_project_file({path:"x.txt"})).status'
          : 'return (await tools.write_project_file({path:"x.txt",content:"clobber"})).error.code',
      );
    }),
    { files: { "x.txt": "seed" } },
  );
  const worker = await fx.coworker();
  await fx.sendAndWait(worker, "read-first");
  writeFileSync(join(fx.workspace, "x.txt"), "external edit");
  await fx.sendAndWait(worker, "write-later");
  expect(out).toEqual(['"succeeded"', '"stale_file_write_blocked"']);
  expect(readFileSync(join(fx.workspace, "x.txt"), "utf8")).toBe("external edit");
});
