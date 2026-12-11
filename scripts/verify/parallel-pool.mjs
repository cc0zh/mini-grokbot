import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { availableParallelism } from "node:os";

export function parseCaseSelection(rawCases, allSuites, label) {
  if (!rawCases || rawCases.length === 0) return [...allSuites];
  const requested = [];
  for (const entry of rawCases) {
    for (const part of entry.split(",")) {
      const trimmed = part.trim();
      if (trimmed) requested.push(trimmed);
    }
  }
  assert(requested.length > 0, `Expected non-empty --case value for ${label}`);
  for (const name of requested) {
    assert(allSuites.includes(name), `Unknown ${label}: ${name}`);
  }
  const reqSet = new Set(requested);
  return allSuites.filter((name) => reqSet.has(name));
}

export function resolveConcurrency(rawFlag, itemCount, defaultCap = 6) {
  if (itemCount <= 1) return 1;
  const raw = rawFlag ?? process.env.VERIFY_CONCURRENCY;
  if (raw !== undefined && String(raw).trim() !== "") {
    const parsed = Number.parseInt(String(raw).trim(), 10);
    assert(
      Number.isSafeInteger(parsed) && parsed >= 1,
      `Invalid concurrency value: ${raw} (expected integer >= 1)`,
    );
    return Math.min(itemCount, parsed);
  }
  return Math.min(itemCount, Math.max(1, Math.min(defaultCap, availableParallelism())));
}

export function orderIndicesByPriority(items, priorityFirst = []) {
  const rank = new Map(priorityFirst.map((name, i) => [name, i]));
  return items
    .map((_, idx) => idx)
    .sort((a, b) => {
      const ra = rank.get(items[a]) ?? Number.MAX_SAFE_INTEGER;
      const rb = rank.get(items[b]) ?? Number.MAX_SAFE_INTEGER;
      return ra !== rb ? ra - rb : a - b;
    });
}

function runSingleChild({ command, args, cwd, env }) {
  return new Promise((resolve) => {
    const startedAt = performance.now();
    const child = spawn(command, args, {
      cwd,
      env: env ?? process.env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    const chunks = [];
    let spawnError = null;
    child.stdout.on("data", (chunk) => chunks.push(chunk));
    child.stderr.on("data", (chunk) => chunks.push(chunk));
    child.on("error", (err) => {
      spawnError = err;
    });
    child.on("close", (code, signal) => {
      const durationMs = Math.round(performance.now() - startedAt);
      let output = Buffer.concat(chunks).toString("utf8");
      if (spawnError) {
        output += `\nSpawn error: ${spawnError.message}\n`;
      }
      if (output.length > 0 && !output.endsWith("\n")) {
        output += "\n";
      }
      resolve({
        ok: !spawnError && code === 0,
        code: code ?? 1,
        signal,
        output,
        durationMs,
      });
    });
  });
}

export async function runChildPool({ items, priorityFirst = [], concurrency, buildSpawnSpec }) {
  const queue = orderIndicesByPriority(items, priorityFirst);
  const results = new Array(items.length);
  let nextFlushIdx = 0;
  let cursor = 0;

  const flushReady = () => {
    while (nextFlushIdx < items.length && results[nextFlushIdx]) {
      const res = results[nextFlushIdx];
      if (res.output) {
        process.stdout.write(res.output);
      }
      nextFlushIdx += 1;
    }
  };

  const workerCount = Math.min(items.length, Math.max(1, concurrency));
  await Promise.all(
    Array.from({ length: workerCount }, async () => {
      while (cursor < queue.length) {
        const idx = queue[cursor];
        cursor += 1;
        const item = items[idx];
        results[idx] = await runSingleChild(buildSpawnSpec(item, idx));
        flushReady();
      }
    }),
  );

  flushReady();
  const failed = items.filter((_, idx) => !results[idx]?.ok);
  if (failed.length > 0) {
    throw new Error(
      `${failed.length} suite(s) failed: ${failed
        .map((name) => {
          const r = results[items.indexOf(name)];
          return `${name} (exit ${r.signal ?? r.code})`;
        })
        .join(", ")}`,
    );
  }
  return results;
}
