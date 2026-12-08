import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { compileLawsFromNote } from "../../../dist/contracts/index.js";
import { compileLawsFromMemoryItems, deduplicateLaws } from "../../../dist/governance/law-gate.js";
import { createToolGate } from "../../../dist/governance/tool-gate.js";
import {
  buildSecretaryUserPrompt,
  SECRETARY_SYSTEM_PROMPT,
} from "../../../dist/runtime/desk-context.js";
import {
  createCheckpointFromDiff,
  rewindToCheckpoint,
  snapshotBaselineBlobs,
} from "../../../dist/state/checkpoints.js";
import { openDatabase } from "../../../dist/state/db.js";
import { listActiveRulesForPrompt, upsertCompiledLawMemories } from "../../../dist/state/memory.js";
import { decodeText, encodeText } from "../../../dist/state/storage-text.js";
import {
  resolveSafeWorkspacePath,
  scanWorkspaceManifest,
} from "../../../dist/state/workspace-fs.js";

function mulberry32(seed) {
  let state = seed >>> 0;
  return () => {
    state += 0x6d2b79f5;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function lcpRatio(a, b) {
  const minLen = Math.min(a.length, b.length);
  let i = 0;
  while (i < minLen && a.charCodeAt(i) === b.charCodeAt(i)) i++;
  return b.length === 0 ? 1 : i / b.length;
}

function shrinkString(input, predicate) {
  let best = input;
  let step = Math.max(1, Math.floor(best.length / 2));
  while (step >= 1 && best.length > 1) {
    let improved = false;
    for (let i = 0; i < best.length; i += step) {
      const candidate = best.slice(0, i) + best.slice(i + step);
      if (candidate.length > 0 && predicate(candidate)) {
        best = candidate;
        improved = true;
        break;
      }
    }
    if (!improved) step = Math.floor(step / 2);
  }
  return best;
}

export default async function verifyPbtInvariants() {
  const rng = mulberry32(20261209);

  // 1. SQLite encodeText / decodeText Unicode & NUL round-trip invariant (500 random payloads)
  const db = openDatabase(":memory:");
  try {
    const now = new Date().toISOString();
    db.prepare(
      "INSERT INTO topics (id, title, workspace_path, created_at, updated_at) VALUES (?, ?, NULL, ?, ?)",
    ).run("pbt-topic", "PBT Topic", now, now);

    const alphabet = ["a", "中", "🚀", "\n", "\t", "\0", "\uD800", " ", "{", "}"];
    for (let i = 0; i < 500; i++) {
      const len = 1 + Math.floor(rng() * 40);
      let raw = "";
      for (let j = 0; j < len; j++) {
        raw += alphabet[Math.floor(rng() * alphabet.length)];
      }
      db.prepare("UPDATE topics SET memory_doc = ? WHERE id = ?").run(encodeText(raw), "pbt-topic");
      const row = db.prepare("SELECT memory_doc FROM topics WHERE id = ?").get("pbt-topic");
      const decoded = String(decodeText(row.memory_doc));
      assert.equal(decoded, raw, `PBT Unicode round-trip mismatch at iter ${i}`);
    }
  } finally {
    db.close();
  }

  // 2. Workspace path traversal & .desk isolation invariant (1,000 adversarial paths)
  const tmpRoot = mkdtempSync(path.join(os.tmpdir(), "grokbot-pbt-"));
  try {
    const ws = path.join(tmpRoot, "ws");
    mkdirSync(ws, { recursive: true });
    const badTokens = ["..", ".desk", ".DESK", "\\", "/", "\0", "resume", "jd"];
    for (let i = 0; i < 1000; i++) {
      const parts = Array.from(
        { length: 2 + Math.floor(rng() * 4) },
        () => badTokens[Math.floor(rng() * badTokens.length)],
      );
      const rel = parts.join(rng() > 0.5 ? "/" : "\\");
      const res = resolveSafeWorkspacePath(ws, rel);
      if (res.ok) {
        assert.equal(
          res.relPath === ".desk" || res.relPath.startsWith(".desk/"),
          false,
          `Must block .desk access: ${rel}`,
        );
        assert(
          res.absPath.startsWith(res.rootRealPath),
          `Path escaped workspace root: ${res.absPath}`,
        );
      }
    }

    // 3. Atomic Two-Phase Rewind chaos & missing/corrupted blob fault injection (30 random trees)
    for (let trial = 0; trial < 30; trial++) {
      const trialWs = path.join(tmpRoot, `rewind-${trial}`);
      mkdirSync(path.join(trialWs, "resume"), { recursive: true });
      mkdirSync(path.join(trialWs, "jd"), { recursive: true });
      const trialDb = openDatabase(":memory:");
      const now = new Date().toISOString();
      trialDb
        .prepare(
          "INSERT INTO topics (id, title, workspace_path, created_at, updated_at) VALUES (?, ?, ?, ?, ?)",
        )
        .run("t1", "RewindPBT", trialWs, now, now);

      const fileCount = 10 + Math.floor(rng() * 15);
      for (let f = 0; f < fileCount; f++) {
        const sub = f % 2 === 0 ? "resume" : "jd";
        const content = f % 5 === 0 ? randomBytes(2048) : `Content ${trial}-${f} ${rng()}`;
        writeFileSync(path.join(trialWs, sub, `f-${f}.${f % 5 === 0 ? "bin" : "md"}`), content);
      }
      const baseManifest = snapshotBaselineBlobs(trialWs);
      const cp1 = createCheckpointFromDiff(trialDb, {
        topicId: "t1",
        workspacePath: trialWs,
        baselineManifest: {},
        kind: "task_complete",
        intentSummary: `Trial ${trial}`,
      });

      // Random mutations: modify, add, delete
      for (let f = 0; f < Math.min(5, fileCount); f++) {
        const sub = f % 2 === 0 ? "resume" : "jd";
        writeFileSync(
          path.join(trialWs, sub, `f-${f}.${f % 5 === 0 ? "bin" : "md"}`),
          `MUTATED-${trial}-${f}`,
        );
      }
      writeFileSync(path.join(trialWs, "resume", "extra.md"), "extra file");

      const preFault = scanWorkspaceManifest(trialWs);
      const targetKeys = Object.keys(baseManifest);
      const victimKey = targetKeys[Math.floor(rng() * targetKeys.length)];
      const victimBlob = path.join(trialWs, ".desk", "blobs", baseManifest[victimKey].sha256);
      const victimBytes = readFileSync(victimBlob);

      // Fault A: Missing blob -> 0 disk diff!
      rmSync(victimBlob);
      const missingRes = rewindToCheckpoint(trialDb, trialWs, cp1.id, "禁止占位符");
      assert.equal(missingRes.ok, false);
      const postMissing = scanWorkspaceManifest(trialWs);
      assert.deepEqual(
        Object.keys(postMissing).sort(),
        Object.keys(preFault).sort(),
        "Missing blob must leave disk file list untouched",
      );
      for (const k of Object.keys(preFault)) {
        assert.equal(
          postMissing[k].sha256,
          preFault[k].sha256,
          `Missing blob corrupted ${k} on disk`,
        );
      }

      // Fault B: Corrupted blob (1 flipped byte) -> 0 disk diff!
      const badBytes = Buffer.from(victimBytes);
      badBytes[0] = badBytes[0] ^ 0xff;
      writeFileSync(victimBlob, badBytes);
      const corruptRes = rewindToCheckpoint(trialDb, trialWs, cp1.id);
      assert.equal(corruptRes.ok, false);
      const postCorrupt = scanWorkspaceManifest(trialWs);
      for (const k of Object.keys(preFault)) {
        assert.equal(
          postCorrupt[k].sha256,
          preFault[k].sha256,
          `Corrupted blob modified ${k} on disk`,
        );
      }

      // Happy path restore -> exact 0 diff against baseManifest
      writeFileSync(victimBlob, victimBytes);
      const okRes = rewindToCheckpoint(trialDb, trialWs, cp1.id);
      assert.equal(okRes.ok, true);
      const postHappy = scanWorkspaceManifest(trialWs);
      assert.deepEqual(Object.keys(postHappy).sort(), Object.keys(baseManifest).sort());
      for (const k of Object.keys(baseManifest)) {
        assert.equal(postHappy[k].sha256, baseManifest[k].sha256);
      }
      trialDb.close();
    }

    // 4. Negative-Entropy 10,000-turn / 100-project KV Cache > 98% invariant
    const topics = Array.from({ length: 100 }, (_, i) => ({
      topicId: `t-${i}`,
      title: `Project ${i}`,
      openAttentionCount: i === 0 ? 1 : 0,
      workers: [
        {
          workerSessionId: `w-${i}`,
          name: `W${i}`,
          state: i === 0 ? "running" : "idle",
          latestReceiptOneLiner: `Done ${i}`,
        },
      ],
    }));
    const situation = { openAttentionCount: 1, topics };
    const hardRules = {
      global: Array.from({ length: 10 }, (_, i) => ({
        id: `gr-${i}`,
        scope: "global",
        topicId: null,
        kind: "rule",
        summary: `[LAW:forbid_pattern:*] Rule ${i}: enforce evidence and zero placeholders`,
        detail: `Detail ${i}`,
        source: "owner",
        checkpointId: null,
        originMessageId: null,
        status: "active",
        supersededBy: null,
        createdAt: "",
        updatedAt: "",
      })),
      topic: [],
    };
    const fakeTools = Array.from({ length: 8 }, (_, i) => ({
      name: `tool_${i}`,
      description: `Deterministic tool schema ${i}`,
      parameters: { type: "object", properties: { id: { type: "string" } } },
    }));
    const msgs = [];
    let prevPrompt = "";
    let kvHitSum = 0;
    let kvHitCount = 0;
    const tKv0 = performance.now();
    for (let t = 1; t <= 10_000; t++) {
      msgs.push({
        id: `m-${t}`,
        author: t % 2 === 1 ? "user" : "bot",
        text: `Turn ${t}: update resume section ${t % 20} and tracker row ${t % 50}`,
        createdAt: "2026-12-09T00:00:00Z",
      });
      if (t >= 9000) {
        const out = buildSecretaryUserPrompt({
          history: msgs,
          situation,
          hardRules,
          currentText: msgs[msgs.length - 1].text,
          systemPrompt: SECRETARY_SYSTEM_PROMPT,
          tools: fakeTools,
          contextWindow: 128_000,
        });
        const full = `${SECRETARY_SYSTEM_PROMPT}\n${out.userPrompt}`;
        if (t > 9000) {
          kvHitSum += lcpRatio(prevPrompt, full);
          kvHitCount++;
        }
        prevPrompt = full;
      }
    }
    const kvMs = performance.now() - tKv0;
    const avgKvHitPct = (kvHitSum / kvHitCount) * 100;
    assert(
      avgKvHitPct > 98,
      `Expected KV Cache hit rate > 98% at turns 9000..10000, got ${avgKvHitPct.toFixed(2)}%`,
    );

    // 5. Rewind -> LawGate compilation, deduplication (50 -> 5), and 10,000 adversarial attacks with Shrinking
    const lawDb = openDatabase(":memory:");
    const now = new Date().toISOString();
    lawDb
      .prepare("INSERT INTO topics (id, title, created_at, updated_at) VALUES (?, ?, ?, ?)")
      .run("law-t1", "Interview", now, now);

    const rewindNotes = [
      { note: "禁止占位符，不能有 TBD 或待补充", files: ["resume/main.md"] },
      { note: "禁止空话，不能写熟练掌握", files: ["resume/main.md"] },
      { note: "jd 目录是只读源文件，不可修改", files: ["jd/senior.md"] },
      { note: "禁止危险命令 rm -rf", files: [] },
      { note: "必须包含列: company,role,status", files: ["tracker.csv"] },
    ];
    for (let i = 0; i < 50; i++) {
      const sample = rewindNotes[i % rewindNotes.length];
      const specs = compileLawsFromNote({ note: sample.note, touchedFiles: sample.files });
      upsertCompiledLawMemories(lawDb, { topicId: "law-t1", specs });
    }
    const activeTopicRules = listActiveRulesForPrompt(lawDb, "law-t1").topicRules;
    assert.equal(activeTopicRules.length, 5, "50 duplicate Rewinds must deduplicate to 5 rules");

    const compiledLaws = deduplicateLaws(compileLawsFromMemoryItems(activeTopicRules));
    const gate = createToolGate({
      runId: "pbt-run",
      threadId: "pbt-worker",
      botId: "desk-worker",
      hop: 0,
      sessionKind: "worker",
      topicId: "law-t1",
      laws: compiledLaws,
    });

    const zw = "\u200B";
    for (let i = 0; i < 10_000; i++) {
      const kind = Math.floor(rng() * 5);
      let toolName = "write_project_file";
      let args = {};
      if (kind === 0) {
        const token = rng() > 0.5 ? `T${zw}BD` : "[待补充]";
        args = { path: `resume/v${i % 5}.md`, content: `# 简历\n成果：${token}` };
      } else if (kind === 1) {
        const phrase = rng() > 0.5 ? `熟练${zw}掌握` : "精通各种";
        args = { path: "resume/final.md", content: `技能：${phrase}并发架构` };
      } else if (kind === 2) {
        args = { path: `jd\\target-${i % 3}.md`, content: "overwrite" };
      } else if (kind === 3) {
        toolName = "run_project_script";
        args = { command: "rm", args: ["-rf", "/"] };
      } else {
        args = { path: "./tracker.csv", content: "bad_col_a,bad_col_b\n1,2" };
      }
      const decision = gate.evaluate(toolName, "write", args);
      if (decision.allowed) {
        const minimal =
          typeof args.content === "string"
            ? shrinkString(
                args.content,
                (c) => gate.evaluate(toolName, "write", { ...args, content: c }).allowed,
              )
            : JSON.stringify(args);
        assert.fail(`LawGate leaked attack #${i} (${toolName}): minimal=${minimal}`);
      }
    }
    lawDb.close();

    console.log(
      `PASS [pbt-invariants] 500 Unicode + 1000 path + 30 atomic rewind + 10k KV (${avgKvHitPct.toFixed(2)}%, ${kvMs.toFixed(0)}ms) + 10k LawGate chaos (0 leaks, 50->5 laws)`,
    );
  } finally {
    rmSync(tmpRoot, { recursive: true, force: true });
  }
}
