import { mkdtempSync, readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import { openKernelDb } from "../db.js";
import { onTestFinished } from "../infra/test-scope-fixture.js";
import { createDeterministicVirtualClock } from "../infra/virtual-clock.js";
import { rmSafeSync } from "../workspace.js";
import {
  createExecutionTraceRecorder,
  createExecutionTraceStore,
  createSpanId,
  createTraceId,
  EXECUTION_EVENTS_SCHEMA_SQL,
  sanitizeTraceSummary,
} from "./trace.js";

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix));
  onTestFinished(() => rmSafeSync(dir, true));
  return dir;
}

function openTempSqlite(dbPath: string): DatabaseSync {
  const raw = new DatabaseSync(dbPath);
  onTestFinished(() => {
    try {
      raw.close();
    } catch {
      // Already closed explicitly by the test.
    }
  });
  return raw;
}

describe("ExecutionTraceStore & ExecutionTraceRecorder", () => {
  it("generates prefixed trace/span/event IDs and maintains strictly monotonic seq per trace across restart", () => {
    const tmp = makeTempDir("mgb-trace-restart-");
    const dbPath = path.join(tmp, "trace.sqlite");
    const clock = createDeterministicVirtualClock(10_000, 1_770_000_000_000);

    const traceA = createTraceId();
    const traceB = createTraceId();
    const rootSpan = createSpanId();
    expect(traceA).toMatch(/^tr_[0-9a-f]{16}$/);
    expect(rootSpan).toMatch(/^sp_[0-9a-f]{16}$/);

    // First process lifecycle
    const raw1 = openTempSqlite(dbPath);
    const store1 = createExecutionTraceStore(raw1, clock);
    const recorder1 = createExecutionTraceRecorder({ store: store1, clock });

    const e1 = recorder1.record({
      traceId: traceA,
      spanId: rootSpan,
      threadId: "th_1",
      runId: "run_1",
      eventType: "run.started",
      status: "running",
      summary: { turn: 1 },
    });
    clock.advanceByMs(50);
    const e2 = recorder1.record({
      traceId: traceA,
      parentSpanId: rootSpan,
      threadId: "th_1",
      runId: "run_1",
      eventType: "tool.started",
      status: "running",
      summary: { tool: "read_file" },
    });
    const b1 = recorder1.record({
      traceId: traceB,
      threadId: "th_2",
      runId: "run_2",
      eventType: "run.started",
      status: "running",
    });

    expect(e1.id).toMatch(/^evt_[0-9a-f]{16}$/);
    expect(e2.spanId).toMatch(/^sp_[0-9a-f]{16}$/);
    expect(e1.seq).toBe(1);
    expect(e2.seq).toBe(2);
    expect(b1.seq).toBe(1);

    // Simulate process restart by closing and reopening disk SQLite
    raw1.close();

    clock.advanceByMs(120);
    const raw2 = openTempSqlite(dbPath);
    const store2 = createExecutionTraceStore(raw2, clock);
    const recorder2 = createExecutionTraceRecorder({ store: store2, clock });

    const e3 = recorder2.record({
      traceId: traceA,
      parentSpanId: rootSpan,
      threadId: "th_1",
      runId: "run_1",
      eventType: "tool.completed",
      status: "completed",
      durationMs: 120.4,
      summary: { ok: true },
    });
    clock.advanceByMs(30);
    const e4 = recorder2.record({
      traceId: traceA,
      spanId: rootSpan,
      threadId: "th_1",
      runId: "run_1",
      eventType: "run.completed",
      status: "completed",
      durationMs: 200,
    });
    const b2 = recorder2.record({
      traceId: traceB,
      threadId: "th_2",
      runId: "run_2",
      eventType: "run.failed",
      status: "failed",
      errorCode: "timeout",
    });

    expect(e3.seq).toBe(3);
    expect(e3.durationMs).toBe(120);
    expect(e4.seq).toBe(4);
    expect(b2.seq).toBe(2);

    const summaryA = recorder2.getTrace(traceA);
    expect(summaryA).not.toBeNull();
    expect(summaryA?.traceId).toBe(traceA);
    expect(summaryA?.eventCount).toBe(4);
    expect(summaryA?.startedAt).toBe(e1.createdAt);
    expect(summaryA?.endedAt).toBe(e4.createdAt);
    expect(summaryA?.totalDurationMs).toBe(200);
    expect(summaryA?.terminalStatus).toBe("completed");
    expect(summaryA?.events.map((evt) => evt.seq)).toEqual([1, 2, 3, 4]);

    const summaryB = recorder2.getTrace(traceB);
    expect(summaryB?.terminalStatus).toBe("failed");
    expect(summaryB?.events[1]?.errorCode).toBe("timeout");

    expect(recorder2.getTrace("tr_missing")).toBeNull();
  });

  it("deeply redacts sensitive keys in objects/arrays and enforces <= 1024 byte summary budget", () => {
    const nested = sanitizeTraceSummary({
      safe: "visible",
      apiKey: "sk-live-123",
      api_key: "sk-snake",
      "api-key": "sk-kebab",
      nested: {
        accessToken: "tok_secret",
        clientSecret: "sec_999",
        dbPassword: "pw!",
        headers: [
          { Authorization: "Bearer abc", "Set-Cookie": "sid=1", keep: "ok" },
          { awsCredentials: { id: "x", key: "y" }, tag: "item2" },
        ],
      },
      longText: "a".repeat(500),
    });

    expect(nested.safe).toBe("visible");
    expect(nested.apiKey).toBe("[REDACTED]");
    expect(nested.api_key).toBe("[REDACTED]");
    expect(nested["api-key"]).toBe("[REDACTED]");
    expect((nested.nested as Record<string, unknown>).accessToken).toBe("[REDACTED]");
    expect((nested.nested as Record<string, unknown>).clientSecret).toBe("[REDACTED]");
    expect((nested.nested as Record<string, unknown>).dbPassword).toBe("[REDACTED]");

    const headers = (nested.nested as Record<string, unknown>).headers as Array<
      Record<string, unknown>
    >;
    expect(headers[0]?.Authorization).toBe("[REDACTED]");
    expect(headers[0]?.["Set-Cookie"]).toBe("[REDACTED]");
    expect(headers[0]?.keep).toBe("ok");
    expect(headers[1]?.awsCredentials).toBe("[REDACTED]");
    expect(headers[1]?.tag).toBe("item2");

    expect(typeof nested.longText).toBe("string");
    expect((nested.longText as string).length).toBeLessThanOrEqual(240);
    expect((nested.longText as string).endsWith("...")).toBe(true);

    // Verify hard <= 1024 UTF-8 byte boundary even with large multi-byte payloads
    const hugePayload: Record<string, unknown> = {
      secretToken: "must-never-leak",
    };
    for (let i = 0; i < 60; i += 1) {
      hugePayload[`field_${i}`] = "测试中文内容🚀".repeat(40);
    }

    const bounded = sanitizeTraceSummary(hugePayload);
    const serialized = JSON.stringify(bounded);
    expect(Buffer.byteLength(serialized, "utf8")).toBeLessThanOrEqual(1024);
    expect(serialized).not.toContain("must-never-leak");
    expect(bounded.secretToken).toBe("[REDACTED]");

    // Custom tight byte cap
    const tiny = sanitizeTraceSummary(hugePayload, 128);
    expect(Buffer.byteLength(JSON.stringify(tiny), "utf8")).toBeLessThanOrEqual(128);

    // Undefined / empty input safety
    expect(sanitizeTraceSummary(undefined)).toEqual({});
    expect(sanitizeTraceSummary({})).toEqual({});

    // Circular object safety
    const cyclic: Record<string, unknown> = { name: "root", password: "hidden" };
    cyclic.self = cyclic;
    const cleanedCyclic = sanitizeTraceSummary(cyclic);
    expect(cleanedCyclic.password).toBe("[REDACTED]");
    expect(cleanedCyclic.self).toBe("[Circular]");
  });

  it("supports findTraceIdByRunId, listEvents filters, in-progress terminalStatus, and prune by maxRows & maxAgeMs", () => {
    const raw = openTempSqlite(":memory:");
    const clock = createDeterministicVirtualClock(10_000, 1_770_000_000_000);
    const store = createExecutionTraceStore(raw, clock);
    const recorder = createExecutionTraceRecorder({
      store,
      clock,
      maxRows: 3,
      maxAgeMs: 1_000,
    });

    const t1 = createTraceId();
    const t2 = createTraceId();

    recorder.record({
      traceId: t1,
      threadId: "th_alpha",
      runId: "run_alpha",
      jobId: "job_1",
      eventType: "run.started",
      status: "running",
    });
    clock.advanceByMs(200);
    recorder.record({
      traceId: t1,
      threadId: "th_alpha",
      runId: "run_alpha",
      jobId: "job_1",
      eventType: "tool.completed",
      status: "completed",
    });

    // Run still in progress: tool completion must not prematurely set trace terminalStatus
    expect(recorder.getTrace(t1)?.terminalStatus).toBeNull();

    clock.advanceByMs(300);
    recorder.record({
      traceId: t1,
      threadId: "th_alpha",
      runId: "run_alpha",
      decisionId: "dec_1",
      jobId: "job_1",
      eventType: "run.waiting_decision",
      status: "waiting_decision",
    });
    expect(recorder.getTrace(t1)?.terminalStatus).toBe("waiting_decision");

    clock.advanceByMs(1_000);
    recorder.record({
      traceId: t2,
      threadId: "th_beta",
      runId: "run_beta",
      jobId: "job_2",
      eventType: "job.submitted",
      status: "queued",
    });
    clock.advanceByMs(100);
    recorder.record({
      traceId: t2,
      threadId: "th_beta",
      runId: "run_beta",
      jobId: "job_2",
      eventType: "job.completed",
      status: "completed",
    });

    expect(recorder.findTraceIdByRunId("run_alpha")).toBe(t1);
    expect(recorder.findTraceIdByRunId("run_beta")).toBe(t2);
    expect(recorder.findTraceIdByRunId("run_unknown")).toBeNull();

    expect(recorder.listEvents({ traceId: t1 })).toHaveLength(3);
    expect(recorder.listEvents({ runId: "run_alpha" })).toHaveLength(3);
    expect(recorder.listEvents({ threadId: "th_beta" })).toHaveLength(2);
    expect(recorder.listEvents({ jobId: "job_2" })).toHaveLength(2);
    expect(recorder.listEvents({ threadId: "th_alpha", limit: 2 })).toHaveLength(2);
    expect(recorder.listEvents({ limit: 0 })).toEqual([]);

    // Prune by maxAgeMs first: at nowMs = t0 + 1600, maxAgeMs = 1000 keeps events with createdAt >= t0 + 600
    // t1 events are at t0, t0+200, t0+500 (all 3 older than cutoff t0+600 -> deleted)
    // t2 events are at t0+1500, t0+1600 (2 kept)
    const deletedByAge = recorder.prune({ maxAgeMs: 1_000, maxRows: 100 });
    expect(deletedByAge).toBe(3);
    expect(recorder.listEvents()).toHaveLength(2);
    expect(recorder.listEvents().every((evt) => evt.traceId === t2)).toBe(true);

    // Add 3 more events and prune by maxRows = 2
    for (let i = 0; i < 3; i += 1) {
      clock.advanceByMs(10);
      recorder.record({
        traceId: t2,
        threadId: "th_beta",
        runId: "run_beta",
        eventType: "step.completed",
        status: "completed",
        summary: { idx: i },
      });
    }
    expect(recorder.listEvents({ traceId: t2 })).toHaveLength(5);

    const deletedByRows = recorder.prune({ maxRows: 2, maxAgeMs: 60_000 });
    expect(deletedByRows).toBe(3);
    const remaining = recorder.listEvents({ traceId: t2 });
    expect(remaining).toHaveLength(2);
    expect(remaining.map((e) => e.seq)).toEqual([4, 5]);

    // Recording after pruning still keeps seq strictly monotonic
    const afterPrune = recorder.record({
      traceId: t2,
      eventType: "job.completed",
      status: "completed",
    });
    expect(afterPrune.seq).toBe(6);

    // Calling prune() with no arguments applies constructor defaults (maxRows: 3, maxAgeMs: 1_000)
    clock.advanceByMs(10);
    recorder.record({ traceId: t2, eventType: "step.started", status: "running" });
    clock.advanceByMs(10);
    recorder.record({ traceId: t2, eventType: "step.completed", status: "completed" });
    expect(recorder.listEvents({ traceId: t2 })).toHaveLength(5);
    const deletedByDefault = recorder.prune();
    expect(deletedByDefault).toBe(2);
    expect(recorder.listEvents({ traceId: t2 })).toHaveLength(3);
  });

  it("creates execution_events table and all 4 required indexes via EXECUTION_EVENTS_SCHEMA_SQL", () => {
    const raw = openTempSqlite(":memory:");
    raw.exec(EXECUTION_EVENTS_SCHEMA_SQL);

    const indexes = raw
      .prepare(
        `SELECT name, sql FROM sqlite_master
         WHERE type = 'index' AND tbl_name = 'execution_events' AND sql IS NOT NULL`,
      )
      .all() as Array<{ name: string; sql: string }>;

    const indexSqls = indexes.map((row) => row.sql);
    expect(indexSqls.some((sql) => /\(trace_id,\s*seq\)/i.test(sql))).toBe(true);
    expect(indexSqls.some((sql) => /\(run_id,\s*created_at\)/i.test(sql))).toBe(true);
    expect(indexSqls.some((sql) => /\(thread_id,\s*created_at\)/i.test(sql))).toBe(true);
    expect(indexSqls.some((sql) => /\(created_at\)/i.test(sql))).toBe(true);
  });

  it("interoperates cleanly with KernelDb.raw without modifying db.ts", () => {
    const db = openKernelDb(":memory:");
    onTestFinished(() => db.close());

    const store = createExecutionTraceStore(db.raw, db.clock);
    const recorder = createExecutionTraceRecorder({ store, clock: db.clock });
    const traceId = createTraceId();
    const evt = recorder.record({
      traceId,
      runId: "run_kdb_1",
      eventType: "run.completed",
      status: "completed",
      summary: { apiKey: "secret", ok: true },
    });

    expect(evt.summary).toEqual({ apiKey: "[REDACTED]", ok: true });
    expect(recorder.findTraceIdByRunId("run_kdb_1")).toBe(traceId);
    expect(recorder.getTrace(traceId)?.terminalStatus).toBe("completed");
  });

  it("derives terminalStatus from event.status or caller-registered terminal event mappings without hardcoded step.* entries", () => {
    const raw = openTempSqlite(":memory:");
    const clock = createDeterministicVirtualClock(1_760_000_000_000);
    const store = createExecutionTraceStore(raw, clock);
    const recorder = createExecutionTraceRecorder({ store, clock });

    // Custom event with explicit terminal status resolves cleanly
    const tWithStatus = createTraceId();
    recorder.record({
      traceId: tWithStatus,
      eventType: "custom.finished",
      status: "completed",
    });
    expect(recorder.getTrace(tWithStatus)?.terminalStatus).toBe("completed");

    // Unregistered custom event without status has null terminalStatus
    const tUnregistered = createTraceId();
    recorder.record({
      traceId: tUnregistered,
      eventType: "custom.halted",
      status: null,
    });
    expect(recorder.getTrace(tUnregistered)?.terminalStatus).toBeNull();

    // Registering terminal event mapping dynamically enables resolution
    recorder.registerTerminalEventStatuses({ "custom.halted": "waiting_decision" });
    expect(recorder.getTrace(tUnregistered)?.terminalStatus).toBe("waiting_decision");
  });

  it("AC-16: src/server/core/trace.ts contains zero forbidden business-word references", () => {
    const traceFile = path.resolve(import.meta.dirname, "trace.ts");
    const content = readFileSync(traceFile, "utf8");
    const forbiddenBusinessRefs =
      /\b(?:memory|skills|schedules|collaboration|secretary|workflow|mcp|bunny|magpie)\b|attachments\//i;
    expect(content.match(forbiddenBusinessRefs)).toBeNull();
  });
});
