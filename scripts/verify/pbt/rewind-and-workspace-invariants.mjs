import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { RewindPolicy } from "../../../dist/governance/content-policies.js";
import { runProjectScript } from "../../../dist/runtime/project-exec.js";
import { PROJECT_TOOL_PARSERS, PROJECT_TOOL_SCHEMAS } from "../../../dist/runtime/project-tools.js";
import { createHttpScheduleExternalProbe } from "../../../dist/runtime/schedule-external-probe.js";
import {
  createWebCapabilityProvider,
  parseExaMcpSearchResults,
  stripHtmlToText,
} from "../../../dist/runtime/web-capabilities.js";
import {
  commitPreparedCheckpoint,
  prepareCheckpointDiffAssets,
  prepareCheckpointRewind,
  recordRewindJournal,
  rollForwardRewindJournals,
} from "../../../dist/state/checkpoints.js";
import { openDatabase } from "../../../dist/state/db.js";
import { SessionStore } from "../../../dist/state/session-store.js";
import {
  editWorkspaceFile,
  resolveSafeWorkspacePath,
  scanWorkspaceManifest,
} from "../../../dist/state/workspace-fs.js";
import { runProperty } from "../pbt-harness.mjs";

function verifyRewindPolicySemantics() {
  runProperty(
    "rewind-policy-files-only-vs-files-and-context-vs-full",
    24,
    (_rng, idx) => ({
      mode: ["files_only", "files_and_context", "full"][idx % 3],
    }),
    (s) => {
      const plan = RewindPolicy.resolvePlan(s.mode);
      assert.equal(plan.restoreFiles, true);
      assert.equal("memoryIdsToRevert" in plan, false);
      assert.equal(Object.isFrozen(plan), true);
      if (s.mode === "files_only") {
        assert.equal(plan.cutContext, false);
        assert.equal(plan.dismissReview, false);
        assert.equal(plan.resetWorkerState, false);
        assert.equal(plan.bounceTaskMeta, false);
        assert.equal(plan.appendRewindNotice, true);
      } else {
        assert.equal(plan.cutContext, true);
        assert.equal(plan.dismissReview, true);
        assert.equal(plan.resetWorkerState, true);
        assert.equal(plan.bounceTaskMeta, true);
        assert.equal(plan.clearHandoffPastCut, true);
      }
    },
  );
}

function verifyWorkspaceBoundaryAndCasRewind() {
  const dir = mkdtempSync(join(tmpdir(), "mgb-pbt-rewind-"));
  try {
    const db = openDatabase(join(dir, "rewind.sqlite"));
    const store = new SessionStore(db);
    const ws = join(dir, "workspace");
    mkdirSync(ws, { recursive: true });
    const topic = store.createTopic({ title: "Rewind Topic", workspacePath: ws });

    runProperty(
      "workspace-path-blocks-traversal-and-dot-desk",
      24,
      (rng, idx) => ({
        badPath: [
          "../outside.txt",
          "a/../../outside.txt",
          ".desk/secret.json",
          ".desk/blobs/abc",
          "/etc/passwd",
        ][idx % 5],
        goodName: `dir-${idx}/file-${Math.floor(rng() * 1000)}.txt`,
      }),
      (s) => {
        const bad = resolveSafeWorkspacePath(ws, s.badPath);
        assert.equal(bad.ok, false, `unsafe path must be rejected: ${s.badPath}`);
        const good = resolveSafeWorkspacePath(ws, s.goodName);
        assert.equal(good.ok, true, `safe relative path must be allowed: ${s.goodName}`);
      },
    );

    runProperty(
      "two-phase-cas-rewind-and-journal-roundtrip",
      12,
      (rng, idx) => ({
        fileA: `note-${idx}.txt`,
        v1: `version-1-${idx}-${Math.floor(rng() * 10_000)}`,
        v2: `version-2-${idx}-${Math.floor(rng() * 10_000)}`,
        extraFile: `extra-${idx}.txt`,
      }),
      (s) => {
        const baseline = scanWorkspaceManifest(ws);
        writeFileSync(join(ws, s.fileA), s.v1, "utf8");
        const m1 = scanWorkspaceManifest(ws);
        const preparedCp1 = prepareCheckpointDiffAssets({
          topicId: topic.id,
          workspacePath: ws,
          baselineManifest: baseline,
          currentManifest: m1,
          kind: "manual",
          intentSummary: `cp1-${s.fileA}`,
        });
        const cp1 = commitPreparedCheckpoint(db, preparedCp1);

        writeFileSync(join(ws, s.fileA), s.v2, "utf8");
        writeFileSync(join(ws, s.extraFile), "ephemeral", "utf8");
        const m2 = scanWorkspaceManifest(ws);

        const prepared = prepareCheckpointRewind(cp1, ws, m2);
        assert.equal(prepared.ok, true, "rewind preparation must succeed");
        const jid = `journal-${s.fileA}`;
        recordRewindJournal(db, {
          id: jid,
          topicId: topic.id,
          checkpointId: cp1.id,
          stageDir: prepared.plan.stageDir,
          payload: {
            stagedWrites: prepared.plan.stagedWrites.map((w) => ({
              relPath: w.relPath,
              stageAbs: w.stageAbs,
              targetAbs: w.targetAbs,
            })),
            toDelete: prepared.plan.toDelete.map((d) => ({
              relPath: d.relPath,
              absPath: d.absPath,
              rootRealPath: d.rootRealPath,
            })),
          },
        });
        const recovered = rollForwardRewindJournals(db);
        assert.equal(recovered, 1, "pending rewind journal must roll forward cleanly");
        assert.equal(
          rollForwardRewindJournals(db),
          0,
          "journal must be cleared after roll-forward",
        );
        assert.equal(readFileSync(join(ws, s.fileA), "utf8"), s.v1);
        const afterManifest = scanWorkspaceManifest(ws);
        assert.equal(Object.hasOwn(afterManifest, s.extraFile), false);
      },
    );

    db.close();
  } finally {
    try {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    } catch {}
  }
}

async function verifyProjectExecTraversalGuard() {
  const dir = mkdtempSync(join(tmpdir(), "mgb-pbt-exec-"));
  try {
    const traversalCommands = [
      'node -e "console.log(1)" "../escape.txt"',
      "node -e 'console.log(1)' '../escape.txt'",
      "type ..\\escape.txt",
    ];
    for (const command of traversalCommands) {
      const res = await runProjectScript({ rootDir: dir, command, timeoutMs: 2_000 });
      assert.equal(res.ok, false, `quoted/unquoted traversal must be blocked: ${command}`);
      assert.equal(res.code, "invalid_path");
    }

    const shellInjectionCommands = [
      'node -e "console.log(1)" && whoami',
      'node -e "console.log(1)" | sort',
      'node -e "console.log(1)"; whoami',
      'node -e "console.log(1)" > leaked.txt',
      "node -e $(whoami)",
      'node -e "unclosed quote',
      "cmd /c echo injected",
      "cmd.exe /c dir",
      "powershell -Command Get-Date",
      'sh -c "echo injected"',
      'bash -c "echo injected"',
    ];
    for (const command of shellInjectionCommands) {
      const res = await runProjectScript({ rootDir: dir, command, timeoutMs: 2_000 });
      assert.equal(
        res.ok,
        false,
        `shell metacharacter or shell binary must be rejected: ${command}`,
      );
      assert.equal(res.code, "invalid_command");
    }

    const safeRes = await runProjectScript({
      rootDir: dir,
      command: 'node -e "process.stdout.write(String(6 * 7))"',
      timeoutMs: 5_000,
    });
    assert.equal(
      safeRes.ok,
      true,
      `safe shell-free node execution must succeed: ${safeRes.stderr}`,
    );
    assert.equal(safeRes.stdout.trim(), "42");
  } finally {
    try {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    } catch {}
  }
}

function verifyAtomicMultiHunkEditAndLosslessWhitespace() {
  assert.equal(PROJECT_TOOL_SCHEMAS.editProjectFile.type, "object");
  assert.throws(() =>
    PROJECT_TOOL_PARSERS.editProjectFile({
      path: "a.ts",
      oldText: "x",
      newText: "y",
      edits: [{ oldText: "x", newText: "y" }],
    }),
  );
  assert.throws(() =>
    PROJECT_TOOL_PARSERS.editProjectFile({
      path: "a.ts",
      edits: [],
    }),
  );
  const parsedBatch = PROJECT_TOOL_PARSERS.editProjectFile({
    path: "a.ts",
    edits: [{ oldText: "alpha", newText: "beta" }],
  });
  assert.equal(parsedBatch.edits?.length, 1);

  const dir = mkdtempSync(join(tmpdir(), "mgb-pbt-multihunk-"));
  try {
    runProperty(
      "atomic-multihunk-edit-rollback-and-lossless-crlf-whitespace",
      24,
      (rng, idx) => ({
        idx,
        failIdx: (idx % 3) + 1,
        useCrlf: idx % 2 === 0,
        useBom: idx % 3 === 0,
        tokenA: `tokA_${idx}_${Math.floor(rng() * 10_000)}`,
        tokenB: `tokB_${idx}_${Math.floor(rng() * 10_000)}`,
        tokenC: `tokC_${idx}_${Math.floor(rng() * 10_000)}`,
      }),
      (s) => {
        const eol = s.useCrlf ? "\r\n" : "\n";
        const bom = s.useBom ? "\uFEFF" : "";
        const relPath = `src/mod-${s.idx}.ts`;
        mkdirSync(join(dir, "src"), { recursive: true });
        const absPath = join(dir, relPath);
        const initialContent =
          bom +
          [
            `export const a = "${s.tokenA}";   `,
            `export const b = "${s.tokenB}";\t`,
            `export const c = "${s.tokenC}";`,
            "export const dup = 1;  ",
            "export const dup = 1;\t",
          ].join(eol) +
          eol;
        writeFileSync(absPath, initialContent, "utf8");

        // 1. Atomic rollback when hunk k fails (old_text_not_found): zero disk modification
        const badEdits = [
          { oldText: `export const a = "${s.tokenA}";`, newText: 'export const a = "mutA";' },
          { oldText: `export const b = "${s.tokenB}";`, newText: 'export const b = "mutB";' },
          { oldText: `export const c = "${s.tokenC}";`, newText: 'export const c = "mutC";' },
          { oldText: "export const d = 999;", newText: "export const d = 0;" },
        ];
        badEdits[s.failIdx] = {
          oldText: `__missing_anchor_${s.idx}_${s.failIdx}__`,
          newText: "never_written",
        };
        const failedRes = editWorkspaceFile(dir, relPath, { edits: badEdits });
        assert.equal(failedRes.ok, false);
        assert.equal(failedRes.code, "not_found");
        assert.equal(failedRes.reason, "old_text_not_found");
        assert.equal(failedRes.failedEditIndex, s.failIdx);
        assert.equal(
          readFileSync(absPath, "utf8"),
          initialContent,
          "failed multi-hunk edit must leave disk file 100% untouched",
        );

        // 2. Ambiguous trailing-whitespace fallback (>1 match without replaceAll) rejected atomically
        const dupRes = editWorkspaceFile(dir, relPath, {
          edits: [
            { oldText: `export const a = "${s.tokenA}";`, newText: 'export const a = "mutA";' },
            { oldText: "export const dup = 1;", newText: "export const dup = 2;" },
          ],
        });
        assert.equal(dupRes.ok, false);
        assert.equal(dupRes.code, "ambiguous_match");
        assert.equal(dupRes.reason, "old_text_not_unique");
        assert.equal(dupRes.failedEditIndex, 1);
        assert.equal(readFileSync(absPath, "utf8"), initialContent);

        // 3. Multi-hunk lossless CRLF + trailing horizontal whitespace atomic commit
        const okRes = editWorkspaceFile(dir, relPath, {
          edits: [
            {
              oldText: `export const a = "${s.tokenA}";\nexport const b = "${s.tokenB}";`,
              newText: 'export const a = "nextA";\nexport const b = "nextB";',
            },
            {
              oldText: `export const c = "${s.tokenC}";`,
              newText: 'export const c = "nextC";',
            },
            {
              oldText: "export const dup = 1;",
              newText: "export const dup = 9;",
              replaceAll: true,
            },
          ],
        });
        assert.equal(okRes.ok, true);
        assert.equal(okRes.appliedEdits, 3);
        assert.equal(okRes.replacements, 4);
        const committed = readFileSync(absPath, "utf8");
        assert.equal(committed.startsWith("\uFEFF"), s.useBom);
        assert.equal(committed.includes("\r\n"), s.useCrlf);
        assert(committed.includes('export const a = "nextA";'));
        assert(committed.includes('export const b = "nextB";'));
        assert(committed.includes('export const c = "nextC";'));
        assert(committed.includes("export const dup = 9;"));
      },
    );
  } finally {
    try {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    } catch {}
  }
}

async function verifyWebCapabilitiesAndProbeSecurityInvariants() {
  const exaParsed = parseExaMcpSearchResults(
    [
      "Title: badlogic/pi-mono Coding Agent",
      "URL: https://github.com/badlogic/pi-mono",
      "Published: N/A",
      "Author: Mario Zechner",
      "Highlights:",
      "Atomic multi-hunk edit tool with lossless CRLF and trailing whitespace fallback.",
      "",
      "Title: Duplicate URL Ignored",
      "URL: https://github.com/badlogic/pi-mono",
      "Text: duplicate entry",
    ].join("\n"),
  );
  assert.equal(exaParsed.length, 1);
  assert.equal(exaParsed[0]?.url, "https://github.com/badlogic/pi-mono");
  assert(exaParsed[0]?.snippet.includes("Atomic multi-hunk edit tool"));

  const strippedHtml = stripHtmlToText(
    `<html><head><style>.x{color:red}</style><script>window.__NOISE__=1;</script></head>
    <body><nav>Sign in Navigation Chrome</nav>
    <article><h1>Pi Mono Architecture</h1><p>Deterministic edit tool design with strict exact matching and lossless whitespace normalization for coding agents.</p></article>
    <footer>Footer links</footer></body></html>`,
  );
  assert(strippedHtml.includes("Pi Mono Architecture"));
  assert(!strippedHtml.includes("window.__NOISE__"));
  assert(!strippedHtml.includes("Sign in Navigation Chrome"));

  const observedHeaders = [];
  const webProvider = createWebCapabilityProvider(
    {},
    {
      retryDelayMs: 0,
      fetchImpl: async (input, init) => {
        const url = String(input);
        observedHeaders.push(init?.headers ?? {});
        if (url.startsWith("https://raw.githubusercontent.com/org/repo/main/src/box.ts")) {
          return new Response("export interface Box<T> {\n  readonly value: T;\n}\n", {
            status: 200,
            headers: { "Content-Type": "text/plain; charset=utf-8" },
          });
        }
        if (url.includes("mcp.exa.ai") || url.includes("duckduckgo.com")) {
          return new Response("unavailable", { status: 503 });
        }
        if (url.startsWith("https://api.github.com/search/repositories")) {
          return new Response(
            JSON.stringify({
              items: [
                {
                  full_name: "badlogic/pi-mono",
                  html_url: "https://github.com/badlogic/pi-mono",
                  description: "Minimal coding agent toolkit",
                  stargazers_count: 1200,
                },
              ],
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        }
        return new Response("not found", { status: 404 });
      },
    },
  );
  const blobFetch = await webProvider.webFetch("https://github.com/org/repo/blob/main/src/box.ts");
  assert.equal(blobFetch.ok, true);
  assert(blobFetch.rawBody.includes("Box<T>"), "plain-text TS generics must not be stripped");
  assert(blobFetch.rawBody.includes("\n  readonly value: T;"));

  const ghFallbackSearch = await webProvider.webSearch("pi-mono edit tool");
  assert.equal(ghFallbackSearch.ok, true);
  assert.equal(ghFallbackSearch.source, "direct_fetch");
  assert.equal(ghFallbackSearch.results[0]?.url, "https://github.com/badlogic/pi-mono");
  assert(
    observedHeaders.every((h) => typeof h["User-Agent"] === "string" && h["User-Agent"].length > 0),
  );

  const badProtocolProbe = createHttpScheduleExternalProbe({
    urls: ["ftp://files.example.com/archive.tar.gz"],
  });
  await assert.rejects(
    () =>
      badProtocolProbe.probe({
        schedule: { id: "s1", topicId: "t1", taskPrompt: "check" },
        topic: null,
      }),
    /external_probe_unsupported_protocol/,
  );

  const credProbe = createHttpScheduleExternalProbe({
    urls: ["https://user:super_secret_pw@internal.example.com/feed"],
  });
  await assert.rejects(
    () =>
      credProbe.probe({
        schedule: { id: "s2", topicId: "t1", taskPrompt: "check" },
        topic: null,
      }),
    (err) => {
      assert.match(err.message, /external_probe_credentials_forbidden/);
      assert(!err.message.includes("super_secret_pw"));
      return true;
    },
  );

  const leakCheckProbe = createHttpScheduleExternalProbe({
    urls: ["https://feed.example.com/Hook?secret_token=tok_live_999"],
    fetchImpl: async () => {
      throw new Error(
        "connect ECONNREFUSED https://feed.example.com/Hook?secret_token=tok_live_999",
      );
    },
  });
  await assert.rejects(
    () =>
      leakCheckProbe.probe({
        schedule: { id: "s3", topicId: "t1", taskPrompt: "check" },
        topic: null,
      }),
    (err) => {
      assert.equal(err.message, "external_probe_network_error");
      assert(!err.message.includes("tok_live_999"));
      return true;
    },
  );
}

export default async function verifyRewindAndWorkspaceInvariants() {
  verifyRewindPolicySemantics();
  verifyWorkspaceBoundaryAndCasRewind();
  verifyAtomicMultiHunkEditAndLosslessWhitespace();
  await verifyWebCapabilitiesAndProbeSecurityInvariants();
  await verifyProjectExecTraversalGuard();
}
