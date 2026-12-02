import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { serve } from "@hono/node-server";
import { Hono } from "hono";
import { streamSSE } from "hono/streaming";
import { openDatabase } from "../dist/db.js";

// Adapted from Rakazo contributors, elie222/rakazo @ 903a9e3, apps/cli/src/sse.ts.
// Apache-2.0. Changes: JS for the smoke runner; carries the SSE id as well as event/data.
async function* readEvents(body) {
  const decoder = new TextDecoder();
  let buffer = "";
  let id = "";
  let event = "message";
  let data = [];
  for await (const chunk of body) {
    buffer += decoder.decode(chunk, { stream: true });
    let newline = buffer.indexOf("\n");
    while (newline !== -1) {
      const line = buffer.slice(0, newline).replace(/\r$/, "");
      buffer = buffer.slice(newline + 1);
      if (line === "") {
        if (data.length) yield { id, event, data: data.join("\n") };
        event = "message";
        data = [];
      } else if (line.startsWith("data:")) data.push(line.slice(5).replace(/^ /, ""));
      else if (line.startsWith("event:")) event = line.slice(6).trim();
      else if (line.startsWith("id:")) id = line.slice(3).replace(/^ /, "");
      newline = buffer.indexOf("\n");
    }
  }
}

async function verifyBootstrap() {
  const dir = await mkdtemp(join(tmpdir(), "mini-grokbot-t0-"));
  let db;
  let server;
  try {
    db = openDatabase(join(dir, "t0.sqlite"));
    const app = new Hono();
    // Fixture only: this listener never serves V1 routes and is bound to loopback.
    app.get("/_t0/ready", (c) => {
      const tables = db
        .prepare(
          "SELECT name, strict FROM pragma_table_list WHERE type = 'table' AND schema = 'main' AND name NOT LIKE 'sqlite_%' ORDER BY name",
        )
        .all();
      const index = db
        .prepare(
          "SELECT [unique], partial FROM pragma_index_list('runs') WHERE name = 'one_active_run_per_thread'",
        )
        .get();
      const foreignKeys = db.prepare("PRAGMA foreign_keys").get().foreign_keys;
      return streamSSE(c, (stream) =>
        stream.writeSSE({
          id: "1",
          event: "t0.ready",
          data: JSON.stringify({ mode: process.env.AI_MODE, tables, index, foreignKeys }),
        }),
      );
    });

    server = serve({ fetch: app.fetch, hostname: "127.0.0.1", port: 0 });
    await once(server, "listening", { signal: AbortSignal.timeout(5_000) });
    const { port } = server.address();
    const response = await fetch(`http://127.0.0.1:${port}/_t0/ready`, {
      headers: { Accept: "text/event-stream" },
      signal: AbortSignal.timeout(5_000),
    });
    assert.equal(response.status, 200, "health status");
    const contentType = response.headers.get("content-type");
    assert.match(contentType ?? "", /^text\/event-stream(?:;|$)/, "health content type");
    console.log(`HTTP: expected 200 text/event-stream; got ${response.status} ${contentType}`);

    const frames = await Array.fromAsync(readEvents(response.body));
    const { tables, index, foreignKeys, mode } = JSON.parse(frames[0]?.data ?? "{}");
    const events = frames.map(({ id, event }) => `${id} ${event}`);
    assert.deepEqual(events, ["1 t0.ready"], "named SSE event and ID");
    assert.equal(mode, "mock", "AI mode");
    console.log(`SSE: expected 1 t0.ready in mock; got ${events.join(", ")} in ${mode}`);

    const expectedTables = ["messages", "page_blocks", "pages", "runs", "thread_events", "threads"];
    assert.deepEqual(
      tables,
      expectedTables.map((name) => ({ name, strict: 1 })),
      "initialized STRICT tables",
    );
    assert.equal(foreignKeys, 1, "foreign keys enabled");
    assert.deepEqual(index, { unique: 1, partial: 1 }, "active Run partial unique index");
    console.log(
      `SQLite: expected ${expectedTables.length} STRICT tables, foreign keys on, partial unique index; got ${tables.map(({ name }) => name).join(", ")}; foreign_keys=${foreignKeys}, index=${JSON.stringify(index)}`,
    );
  } finally {
    if (server?.listening) {
      const closed = once(server, "close");
      server.close();
      server.closeAllConnections();
      await closed;
    }
    db?.close();
    await rm(dir, { recursive: true, force: true });
  }
}

const cases = new Map([["t0", verifyBootstrap]]);
try {
  const { values } = parseArgs({ options: { case: { type: "string" } } });
  assert(values.case === undefined || cases.has(values.case), `Unknown case: ${values.case}`);
  process.env.AI_MODE = "mock";
  for (const [name, verify] of cases) {
    if (values.case !== undefined && values.case !== name) continue;
    await verify();
    console.log(`PASS ${name}`);
  }
} catch (error) {
  console.error("FAIL", error);
  process.exitCode = 1;
}
