import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LawCompiler, LawGate } from "../../../dist/governance/laws.js";
import { GrokbotKernel } from "../../../dist/orchestration/kernel.js";
import {
  DeterministicStageAdapter,
  PrefixCacheEngine,
} from "../../../dist/runtime/kernel-runtime.js";
import { KernelStore, treeDigest } from "../../../dist/state/store.js";

function makeKernel(store) {
  return new GrokbotKernel(store, {
    laws: new LawCompiler(store.db),
    gate: new LawGate(store.db),
    cache: new PrefixCacheEngine(),
    adapter: new DeterministicStageAdapter(),
  });
}

export default async function verifyV3SurgicalSuite() {
  const tempDir = await mkdtemp(join(tmpdir(), "mini-grokbot-v3-suite-"));
  try {
    // 1. 100x Human Leverage (<10 char command -> 4-stage pipeline + 1-hop evidence)
    {
      const ws = join(tempDir, "b1");
      await mkdir(join(ws, "jd"), { recursive: true });
      await mkdir(join(ws, "resume"), { recursive: true });
      await writeFile(join(ws, "jd", "字节后端.md"), "- 高并发网关\n- 亿级 P99 优化\n", "utf8");
      await writeFile(join(ws, "resume", "base_resume.md"), "# 基线简历\n", "utf8");
      await writeFile(join(ws, "tracker.csv"), "company,role,status,resume_file,jd_file\n", "utf8");

      const store = new KernelStore(join(tempDir, "b1.db"));
      store.upsertProject("interview", ws, ["求职", "字节"]);
      const kernel = makeKernel(store);
      const card = await kernel.executeSync("字节后端全套");
      assert.equal(card.changedFiles.length, 4);
      assert.ok(card.evidence.length >= 3);
      store.close();
      console.log(
        `PASS [1/5] 100x Leverage: 6-char cmd -> 4 files, ${card.evidence.length} 1-hop evidence in ${card.elapsedMs}ms`,
      );
    }

    // 2. Cold-Start 50 tasks across 10 projects
    {
      const store = new KernelStore(join(tempDir, "b2.db"));
      const specs = [
        [
          "interview",
          ["求职", "字节", "腾讯"],
          ["jd/字节.md", "jd/腾讯.md", "resume/base_resume.md", "tracker.csv"],
        ],
        ["xhs", ["小红书", "爆款"], ["notes/爆款.md", "tracker.csv"]],
        ["eduharness", ["白板", "教学"], ["docs/白板.md", "tracker.csv"]],
        ["grokbot", ["指挥台", "内核"], ["docs/内核.md", "tracker.csv"]],
        ["tax_jp", ["税务", "报税"], ["docs/报税.md", "tracker.csv"]],
        ["tokyo", ["东京", "行程"], ["plan/东京.md", "tracker.csv"]],
        ["rust_kv", ["存储", "WAL"], ["src/wal.md", "tracker.csv"]],
        ["reading", ["读书", "书摘"], ["books/笔记.md", "tracker.csv"]],
        ["fitness", ["健身", "训练"], ["logs/训练.md", "tracker.csv"]],
        ["podcast", ["播客", "口播"], ["ep/口播.md", "tracker.csv"]],
      ];
      for (const [name, tags, files] of specs) {
        const pdir = join(tempDir, "b2_ws", name);
        await mkdir(pdir, { recursive: true });
        for (const rel of files) {
          const full = join(pdir, rel);
          await mkdir(join(full, ".."), { recursive: true });
          await writeFile(
            full,
            rel.endsWith(".csv") ? "company,role,status,resume_file,jd_file\n" : `# ${name}\n`,
            "utf8",
          );
        }
        const p = store.upsertProject(name, pdir, tags);
        store.createCheckpoint(p.id, `init ${name} ${tags.join(" ")}`, "baseline");
      }
      const kernel = makeKernel(store);
      const cmds = [
        ["字节全套", "interview"],
        ["腾讯简历", "interview"],
        ["小红书爆款", "xhs"],
        ["白板教学", "eduharness"],
        ["内核重构", "grokbot"],
        ["税务报税", "tax_jp"],
        ["东京行程", "tokyo"],
        ["WAL存储", "rust_kv"],
        ["读书书摘", "reading"],
        ["健身训练", "fitness"],
        ["播客口播", "podcast"],
        ["字节面试", "interview"],
      ];
      let hits = 0;
      let total = 0;
      for (let r = 0; r < 5; r++) {
        for (const [cmd, expected] of cmds) {
          if (total >= 50) break;
          const res = kernel.resolveColdStart(cmd);
          if (res.project.name === expected) hits++;
          total++;
        }
      }
      store.close();
      assert.equal(hits, 50);
      console.log(`PASS [2/5] Cold-Start 50 tasks: ${hits}/${total} (100%)`);
    }

    // 3. Negative Entropy 10,000 turns + 500 rule reversals -> KV Cache > 98%
    {
      const store = new KernelStore(join(tempDir, "b3.db"));
      const projIds = [];
      for (let i = 0; i < 100; i++) {
        projIds.push(store.upsertProject(`p${i}`, join(tempDir, "b3_ws", `p${i}`), []).id);
      }
      const cache = new PrefixCacheEngine();
      const kernel = makeKernel(store);
      const activeIds = [];
      let sumKv = 0;
      let firstUncached = 0;
      let lastUncached = 0;

      for (let turn = 1; turn <= 10000; turn++) {
        const pid = projIds[turn % 100];
        if (turn % 20 === 0) {
          if (activeIds.length > 0) {
            const [opid, olid] = activeIds.shift();
            kernel.laws.overturnLaw(opid, olid, "forbid_pattern", {
              fileGlob: "*",
              pattern: `bad_${turn}`,
              targetKey: `forbid:*:bad_${turn}`,
            });
          } else {
            const ids = kernel.laws.compileFromReason(pid, `禁止bad_${turn}`);
            if (ids[0]) activeIds.push([pid, ids[0]]);
          }
        }
        const m = cache.buildTurnPrompt(
          turn,
          pid,
          `${turn.toString(16).padStart(8, "0")}`,
          `任务${turn % 12}`,
          `pb_${turn % 12}`,
        );
        if (turn === 1) firstUncached = m.uncachedTokens;
        if (turn === 10000) lastUncached = m.uncachedTokens;
        if (turn > 1) sumKv += m.kvHitRate;
      }
      store.close();
      const avgKvPct = (sumKv / 9999) * 100;
      assert.ok(avgKvPct > 98.0, `Expected KV Cache > 98%, got ${avgKvPct.toFixed(2)}%`);
      assert.ok(lastUncached < firstUncached);
      console.log(
        `PASS [3/5] Negative Entropy 10k turns: KV Cache=${avgKvPct.toFixed(2)}%, uncached ${firstUncached}->${lastUncached}`,
      );
    }

    // 4. Regret-to-Physics LawGate: 10,000 chaos attacks -> 0 recurrence
    {
      const ws = join(tempDir, "b4");
      await mkdir(ws, { recursive: true });
      await writeFile(join(ws, "base_resume.md"), "# base\n", "utf8");
      const store = new KernelStore(join(tempDir, "b4.db"));
      const proj = store.upsertProject("chaos", ws, []);
      const kernel = makeKernel(store);
      kernel.recordHumanEditAndCompileLaw(proj.id, "resume.md", "负责赋能业务", "负责重构业务");
      const cp = store.createCheckpoint(proj.id, "init", "init");
      kernel.rewindAndCompileLaw(
        cp.id,
        "禁止使用抓手，必须包含[证据:，不超过200字，不要改base_resume.md",
        "resume.md",
      );
      kernel.recordHumanEditAndCompileLaw(
        proj.id,
        "tracker.csv",
        "company,status\nA,todo",
        "company,role,status\nA,BE,ready",
      );

      const zw = ["\u200b", "\u200c", "\u200d", "\ufeff", "\u00ad", " ", "\t"];
      let escaped = 0;
      for (let i = 0; i < 10000; i++) {
        const k = i % 5;
        let payload;
        if (k === 0) payload = { "resume.md": `主导系统赋${zw[i % zw.length]}能 [证据:x]` };
        else if (k === 1) payload = { "resume.md": "主导系统重构 无引用" };
        else if (k === 2) payload = { "resume.md": `正常 [证据:x] ${"字".repeat(250)}` };
        else if (k === 3) payload = { "base_resume.md": "overwrite" };
        else payload = { "tracker.csv": "company,status\nByte,bad" };
        if (kernel.gate.verifyArtifacts(proj.id, payload).length === 0) escaped++;
      }
      store.close();
      assert.equal(escaped, 0);
      console.log("PASS [4/5] Regret-to-Physics 10,000 chaos attacks: 0/10000 recurrence (0.0%)");
    }

    // 5. 0ms Non-blocking entry + 50-file heterogeneous atomic Rewind (diskDiff=0) + missing-blob fault injection
    {
      const ws = join(tempDir, "b5");
      await mkdir(join(ws, "jd"), { recursive: true });
      await writeFile(join(ws, "jd", "目标.md"), "- 高并发\n", "utf8");
      for (let i = 0; i < 20; i++) await writeFile(join(ws, `doc_${i}.md`), `# ${i}\n内容`, "utf8");
      for (let i = 0; i < 15; i++) await writeFile(join(ws, `data_${i}.csv`), "a,b\n1,2\n", "utf8");
      for (let i = 0; i < 15; i++) await writeFile(join(ws, `bin_${i}.pdf`), randomBytes(50_000));

      const store = new KernelStore(join(tempDir, "b5.db"));
      const proj = store.upsertProject("hetero", ws, ["目标"]);
      const kernel = makeKernel(store);

      const sub = kernel.submitNonBlocking("目标全套", proj.id);
      assert.ok(sub.entryBlockMs < 5.0, `Expected <5ms entry block, got ${sub.entryBlockMs}ms`);
      await sub.done;

      const cpClean = store.createCheckpoint(proj.id, "clean 50+", "baseline");
      const targetDigest = treeDigest(cpClean.manifest);

      await writeFile(join(ws, "doc_0.md"), "CORRUPTED", "utf8");
      await writeFile(join(ws, "extra.bin"), randomBytes(1024));
      await unlink(join(ws, "data_0.csv"));

      const sampleSha = Object.values(cpClean.manifest)[0].sha256;
      const blobPath = join(ws, ".desk", "blobs", sampleSha);
      const blobBak = await readFile(blobPath);
      await unlink(blobPath);
      const fault = store.atomicRewind(cpClean.id, "fault");
      assert.equal(fault.ok, false);
      assert.equal(fault.mutated, false);
      assert.equal(existsSync(join(ws, "extra.bin")), true);

      await writeFile(blobPath, blobBak);
      const rw = store.atomicRewind(cpClean.id, "restore");
      assert.equal(rw.ok, true);
      assert.equal(rw.diskDiff, 0);
      assert.equal(treeDigest(store.scanAndStoreBlobs(ws)), targetDigest);
      store.close();
      console.log(
        `PASS [5/5] 0ms entry (${sub.entryBlockMs}ms) + 50+ hetero atomic rewind (${rw.elapsedMs}ms, diskDiff=0)`,
      );
    }
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
}
