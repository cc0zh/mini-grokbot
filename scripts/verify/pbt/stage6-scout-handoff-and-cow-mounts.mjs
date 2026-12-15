import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmdirSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CAPABILITY_PACK_IDS } from "../../../dist/contracts/index.js";
import {
  clampResearchReport,
  consumeCallbackHandoffInTx,
  DESK_UPDATE_REPORT_MAX_CHARS,
  evaluateControlCallbackDispatchInTx,
  resolveCallbackDispatchAllowancesInTx,
  SCOUT_REPORT_MAX_CHARS,
  seedWorkerFromPriorTopicScoutInTx,
} from "../../../dist/orchestration/scout-handoff.js";
import {
  resolveScoutOrFailedSubagentDelivery,
  settleAwaitedSubagentWaiter,
} from "../../../dist/orchestration/subagent-settlement.js";
import { formatDeskUpdatesEnvelope } from "../../../dist/runtime/desk-context.js";
import { runProjectScript } from "../../../dist/runtime/project-exec.js";
import {
  isPathInsideExecRoot,
  resolveExecutionCwd,
  validateTokenSafety,
} from "../../../dist/runtime/project-exec-guard.js";
import { resolveWindowsNodeCliShim } from "../../../dist/runtime/project-exec-win.js";
import { openDatabase } from "../../../dist/state/db.js";
import { DeskStore } from "../../../dist/state/desk-store.js";
import {
  materializeCowSandbox,
  resolveVerifiedCowSandboxMounts,
  teardownSandboxDir,
} from "../../../dist/state/workspace-cow-sandbox.js";
import {
  editWorkspaceFile,
  scanWorkspaceManifest,
  writeWorkspaceFile,
} from "../../../dist/state/workspace-fs.js";
import { runProperty } from "../pbt-harness.mjs";

const RM_OPTS = { recursive: true, force: true, maxRetries: 10, retryDelay: 80 };
const DIR_LINK_TYPE = process.platform === "win32" ? "junction" : "dir";

function unlinkDirLinkSafely(linkPath) {
  const lst = lstatSync(linkPath, { throwIfNoEntry: false });
  if (!lst?.isSymbolicLink()) return;
  try {
    unlinkSync(linkPath);
  } catch {
    rmdirSync(linkPath);
  }
}

async function verifyCowReadonlyMountsAndMutationIsolation() {
  const execSamples = [];

  runProperty(
    "s6-cow-readonly-mount-containment-and-write-isolation",
    12,
    (rng, idx) => ({
      idx,
      hostDepEscapesProject: idx % 3 === 1,
      cliName: `stage6-cli-${idx}`,
      marker: `STAGE6_MOUNT_OK_${idx}_${Math.floor(rng() * 100_000)}`,
      fileRelPath: rng() < 0.5 ? "src/index.ts" : `packages/pkg-${idx}/mod.ts`,
    }),
    (s) => {
      const root = mkdtempSync(join(tmpdir(), `mgb-s6-cow-${s.idx}-`));
      const projectDir = join(root, "project");
      const sandboxRoot = join(root, "sandboxes");
      const outsideDepDir = join(root, "outside-deps");
      const outsideSecretFile = join(outsideDepDir, "escape.mjs");
      let sandboxDir = null;

      try {
        mkdirSync(projectDir, { recursive: true });
        mkdirSync(outsideDepDir, { recursive: true });
        writeFileSync(outsideSecretFile, 'console.log("ESCAPED");\n', "utf8");

        const targetAbs = join(projectDir, ...s.fileRelPath.split("/"));
        mkdirSync(join(targetAbs, ".."), { recursive: true });
        writeFileSync(targetAbs, `export const v = "${s.marker}";\n`, "utf8");

        if (s.hostDepEscapesProject) {
          mkdirSync(join(outsideDepDir, "pkg"), { recursive: true });
          writeFileSync(join(outsideDepDir, "pkg", "cli.mjs"), 'console.log("OUT");\n', "utf8");
          symlinkSync(outsideDepDir, join(projectDir, "node_modules"), DIR_LINK_TYPE);
        } else {
          const binDir = join(projectDir, "node_modules", ".bin");
          const pkgDir = join(projectDir, "node_modules", "demo-pkg");
          mkdirSync(binDir, { recursive: true });
          mkdirSync(pkgDir, { recursive: true });
          writeFileSync(
            join(pkgDir, "cli.mjs"),
            `console.log(${JSON.stringify(s.marker)} + ":" + process.argv.slice(2).join(","));\n`,
            "utf8",
          );
          writeFileSync(
            join(binDir, `${s.cliName}.cmd`),
            [
              "@ECHO off",
              "SETLOCAL",
              'SET "dp0=%~dp0"',
              'node "%dp0%\\..\\demo-pkg\\cli.mjs" --from-shim %*',
            ].join("\r\n"),
            "utf8",
          );
          symlinkSync(
            outsideDepDir,
            join(projectDir, "node_modules", "nested-escape"),
            DIR_LINK_TYPE,
          );
        }

        const baseManifest = scanWorkspaceManifest(projectDir);
        assert.equal(
          Object.keys(baseManifest).some((k) => k.startsWith("node_modules/")),
          false,
          "scanWorkspaceManifest must ignore node_modules",
        );

        const cow = materializeCowSandbox({
          workspacePath: projectDir,
          snapshotId: `snap-s6-${s.idx}`,
          baseManifest,
          env: { ...process.env, DESK_SANDBOX_ROOT: sandboxRoot },
        });
        sandboxDir = cow.sandboxDir;

        if (s.hostDepEscapesProject) {
          assert.equal(
            cow.linkedDeps.includes("node_modules"),
            false,
            "escaping host node_modules junction must never be mounted",
          );
          assert.equal(
            cow.skippedDeps.includes("node_modules"),
            true,
            "escaping host node_modules junction must be recorded in skippedDeps",
          );
          assert.equal(cow.readonlyMounts.length, 0);
          assert.equal(existsSync(join(sandboxDir, "node_modules")), false);
        } else {
          assert.equal(cow.linkedDeps.includes("node_modules"), true);
          assert.equal(cow.readonlyMounts.length, 1);
          const mount = cow.readonlyMounts[0];
          assert.equal(mount.name, "node_modules");
          assert.equal(mount.targetRealPath, realpathSync.native(join(projectDir, "node_modules")));

          const cliInSandbox = join(sandboxDir, "node_modules", "demo-pkg", "cli.mjs");
          const shimInSandbox = join(sandboxDir, "node_modules", ".bin", `${s.cliName}.cmd`);
          const nestedEscapeScript = join(
            sandboxDir,
            "node_modules",
            "nested-escape",
            "escape.mjs",
          );

          assert.equal(isPathInsideExecRoot(sandboxDir, cliInSandbox), false);
          assert.equal(
            validateTokenSafety("node_modules/demo-pkg/cli.mjs", sandboxDir, sandboxDir),
            "invalid_path",
          );

          assert.equal(isPathInsideExecRoot(sandboxDir, cliInSandbox, cow.readonlyMounts), true);
          assert.equal(isPathInsideExecRoot(sandboxDir, shimInSandbox, cow.readonlyMounts), true);
          assert.equal(
            validateTokenSafety(
              "node_modules/demo-pkg/cli.mjs",
              sandboxDir,
              sandboxDir,
              undefined,
              cow.readonlyMounts,
            ),
            null,
          );
          assert.equal(
            resolveExecutionCwd(sandboxDir, "node_modules/demo-pkg", cow.readonlyMounts).ok,
            true,
          );

          const unwrapped = resolveWindowsNodeCliShim({
            rawBin: s.cliName,
            argList: ["arg1"],
            rootDir: sandboxDir,
            execCwd: sandboxDir,
            platform: "win32",
            nodeExecPath: process.execPath,
            pathEnv: "",
            readonlyMounts: cow.readonlyMounts,
          });
          assert(unwrapped, "Windows .cmd shim inside CoW junction must unwrap cleanly");
          assert.equal(unwrapped.execBin, process.execPath);
          assert.deepEqual(unwrapped.execArgs.slice(1), ["--from-shim", "arg1"]);

          const blockedUnwrap = resolveWindowsNodeCliShim({
            rawBin: s.cliName,
            argList: ["arg1"],
            rootDir: sandboxDir,
            execCwd: sandboxDir,
            platform: "win32",
            nodeExecPath: process.execPath,
            pathEnv: "",
          });
          assert.equal(blockedUnwrap, null);

          assert.equal(
            isPathInsideExecRoot(sandboxDir, nestedEscapeScript, cow.readonlyMounts),
            false,
            "nested symlink inside node_modules escaping projectRoot must be blocked",
          );
          assert.equal(
            validateTokenSafety(
              "node_modules/nested-escape/escape.mjs",
              sandboxDir,
              sandboxDir,
              undefined,
              cow.readonlyMounts,
            ),
            "invalid_path",
          );

          const recovered = resolveVerifiedCowSandboxMounts(sandboxDir, projectDir);
          assert.equal(recovered.length, 1);
          assert.equal(recovered[0].targetRealPath, mount.targetRealPath);

          const writeBlocked = writeWorkspaceFile(
            sandboxDir,
            "node_modules/demo-pkg/cli.mjs",
            "HACKED\n",
          );
          assert.equal(writeBlocked.ok, false);
          assert.equal(writeBlocked.code, "invalid_path");

          const writeNewInDepBlocked = writeWorkspaceFile(
            sandboxDir,
            "node_modules/injected.js",
            "HACKED\n",
          );
          assert.equal(writeNewInDepBlocked.ok, false);
          assert.equal(writeNewInDepBlocked.code, "invalid_path");

          const writeVenvBlocked = writeWorkspaceFile(sandboxDir, ".venv/bin/activate", "HACKED\n");
          assert.equal(writeVenvBlocked.ok, false);
          assert.equal(writeVenvBlocked.code, "invalid_path");

          const editBlocked = editWorkspaceFile(sandboxDir, "node_modules/demo-pkg/cli.mjs", {
            oldText: s.marker,
            newText: "MUTATED",
          });
          assert.equal(editBlocked.ok, false);
          assert.equal(editBlocked.code, "invalid_path");

          assert(
            readFileSync(join(projectDir, "node_modules", "demo-pkg", "cli.mjs"), "utf8").includes(
              s.marker,
            ),
          );

          const normalEdit = editWorkspaceFile(sandboxDir, s.fileRelPath, {
            oldText: s.marker,
            newText: `${s.marker}_SANDBOX`,
          });
          assert.equal(normalEdit.ok, true);
          assert(readFileSync(targetAbs, "utf8").includes(`"${s.marker}"`));

          if (execSamples.length < 3) {
            execSamples.push({ cliName: s.cliName, marker: s.marker });
          }
        }
      } finally {
        if (sandboxDir) teardownSandboxDir(sandboxDir);
        if (!s.hostDepEscapesProject) {
          unlinkDirLinkSafely(join(projectDir, "node_modules", "nested-escape"));
        } else {
          unlinkDirLinkSafely(join(projectDir, "node_modules"));
        }
        rmSync(root, RM_OPTS);
      }
    },
  );

  for (const [idx, sample] of execSamples.entries()) {
    const root = await mkdtemp(join(tmpdir(), `mgb-s6-cow-exec-${idx}-`));
    const projectDir = join(root, "project");
    const sandboxRoot = join(root, "sandboxes");
    const outsideDir = join(root, "outside");
    let sandboxDir = null;
    try {
      await mkdir(join(projectDir, "src"), { recursive: true });
      await mkdir(join(projectDir, "node_modules", ".bin"), { recursive: true });
      await mkdir(join(projectDir, "node_modules", "demo-pkg"), { recursive: true });
      await mkdir(outsideDir, { recursive: true });
      await writeFile(join(outsideDir, "leak.mjs"), 'console.log("LEAK");\n', "utf8");
      await writeFile(join(projectDir, "src", "app.js"), 'console.log("APP");\n', "utf8");
      await writeFile(
        join(projectDir, "node_modules", "demo-pkg", "cli.mjs"),
        `console.log(${JSON.stringify(sample.marker)} + ":" + process.argv.slice(2).join("|"));\n`,
        "utf8",
      );
      await writeFile(
        join(projectDir, "node_modules", ".bin", `${sample.cliName}.cmd`),
        ["@ECHO off", 'SET "dp0=%~dp0"', 'node "%dp0%\\..\\demo-pkg\\cli.mjs" --win-shim %*'].join(
          "\r\n",
        ),
        "utf8",
      );
      symlinkSync(outsideDir, join(projectDir, "node_modules", "escape-link"), DIR_LINK_TYPE);

      const cow = materializeCowSandbox({
        workspacePath: projectDir,
        snapshotId: `exec-snap-${idx}`,
        baseManifest: scanWorkspaceManifest(projectDir),
        env: { ...process.env, DESK_SANDBOX_ROOT: sandboxRoot },
      });
      sandboxDir = cow.sandboxDir;

      const jsExec = await runProjectScript({
        rootDir: projectDir,
        executionRootDir: sandboxDir,
        readonlyMounts: cow.readonlyMounts,
        command: "node_modules/demo-pkg/cli.mjs",
        args: ["alpha", "beta"],
      });
      assert.equal(jsExec.ok, true, `expected cli.mjs ok, stderr=${jsExec.stderr}`);
      assert.equal(jsExec.exitCode, 0);
      assert(jsExec.stdout.includes(`${sample.marker}:alpha|beta`));

      const jsBlocked = await runProjectScript({
        rootDir: sandboxDir,
        command: "node_modules/demo-pkg/cli.mjs",
      });
      assert.equal(jsBlocked.ok, false);
      assert.equal(jsBlocked.code, "invalid_path");

      const escapeBlocked = await runProjectScript({
        rootDir: projectDir,
        executionRootDir: sandboxDir,
        readonlyMounts: cow.readonlyMounts,
        command: "node_modules/escape-link/leak.mjs",
      });
      assert.equal(escapeBlocked.ok, false);
      assert.equal(escapeBlocked.code, "invalid_path");

      if (process.platform === "win32") {
        const shimExec = await runProjectScript({
          rootDir: projectDir,
          executionRootDir: sandboxDir,
          readonlyMounts: cow.readonlyMounts,
          command: sample.cliName,
          args: ["check"],
        });
        assert.equal(shimExec.ok, true, `expected .cmd shim ok, stderr=${shimExec.stderr}`);
        assert.equal(shimExec.exitCode, 0);
        assert(shimExec.stdout.includes(`${sample.marker}:--win-shim|check`));
      }
    } finally {
      if (sandboxDir) teardownSandboxDir(sandboxDir);
      unlinkDirLinkSafely(join(projectDir, "node_modules", "escape-link"));
      await rm(root, RM_OPTS);
    }
  }
}

function verifyScoutCallbackGovernanceAndSeedingInvariants() {
  runProperty(
    "s6-scout-callback-governance-and-file-read-propagation",
    12,
    (rng, idx) => ({
      idx,
      readonlyRole: rng() < 0.5 ? "scout" : "reviewer",
      targetRole: rng() < 0.5 ? "general" : rng() < 0.75 ? "worker" : "tester",
      reportBodyLen: 4_800 + Math.floor(rng() * 2_600),
      driftAfterRead: idx % 2 === 1,
    }),
    (s) => {
      const root = mkdtempSync(join(tmpdir(), `mgb-s6-gov-${s.idx}-`));
      const wsDir = join(root, "ws");
      const dbPath = join(root, "desk.sqlite");
      mkdirSync(join(wsDir, "src"), { recursive: true });

      const fileContent = `export const stage6Seed = ${s.idx};\nexport const line2 = "verified";\n`;
      const fileAbs = join(wsDir, "src", "module.ts");
      writeFileSync(fileAbs, fileContent, "utf8");
      const fileSha = createHash("sha256").update(fileContent, "utf8").digest("hex");

      const conn = openDatabase(dbPath);
      const store = new DeskStore(conn);
      try {
        const topic = store.createTopic({
          title: `Stage6 Topic ${s.idx}`,
          workspacePath: wsDir,
          capabilityPackIds: [...CAPABILITY_PACK_IDS],
          autoDispatch: true,
        });
        const otherTopic = store.createTopic({
          title: `Other Topic ${s.idx}`,
          autoDispatch: true,
        });

        const scout = store.createWorkerSession({
          topicId: topic.id,
          name: `探子-${s.idx}`,
          agentType: s.readonlyRole,
        });
        const originMsgId = `msg-origin-${s.idx}`;
        store.tasks.ensure({
          taskId: scout.id,
          stage: null,
          originSessionId: "secretary",
          originMessageId: originMsgId,
          originText: "请先调研再落盘修改 src/module.ts",
        });

        const startedRun = store.startRun({
          threadId: scout.id,
          submissionId: `sub-s6-${s.idx}`,
          userText: "调研 src/module.ts",
        });

        store.receipts.recordTurnExecutions({
          threadId: scout.id,
          runId: startedRun.runId,
          workspacePath: wsDir,
          executions: [
            {
              seq: 1,
              llmTurnIndex: 0,
              toolCallId: `tc-s6-${s.idx}`,
              toolName: "read_project_file",
              args: { path: "src/module.ts" },
              rawOutput: JSON.stringify({
                ok: true,
                path: "src/module.ts",
                totalLines: 2,
                startLine: 1,
                endLine: 2,
                content: `1\t${fileContent.split("\n")[0]}\n2\t${fileContent.split("\n")[1]}`,
              }),
              ok: true,
              durationMs: 4,
            },
          ],
        });

        const tailToken = `TAIL_ANCHOR_${s.idx}_END`;
        const filler = "A".repeat(Math.max(100, s.reportBodyLen - tailToken.length - 40));
        const fullReport = `<think>internal reasoning</think>\n## Scout Findings ${s.idx}\n${filler}\n${tailToken}`;
        const cleanReport = clampResearchReport(fullReport, SCOUT_REPORT_MAX_CHARS);
        assert.equal(cleanReport.includes("<think>"), false);
        assert(cleanReport.includes(tailToken));

        store.completeRun({
          threadId: scout.id,
          runId: startedRun.runId,
          replyText: fullReport,
        });
        store.saveWorkerReceipt(
          scout.id,
          {
            status: "done",
            summary: cleanReport.slice(0, 900),
          },
          "done",
        );
        store.createAttentionItem({
          topicId: topic.id,
          workerSessionId: scout.id,
          type: "READY_FOR_REVIEW",
          payload: { summary: "只读侦察已就绪" },
        });

        const deskNotice = {
          kind: "worker_done",
          topicId: topic.id,
          topicTitle: topic.title,
          workerSessionId: scout.id,
          workerName: scout.name,
          summary: "侦察完成",
          report: clampResearchReport(cleanReport, DESK_UPDATE_REPORT_MAX_CHARS),
          retryBudget: 0,
        };
        const envelopeXml = formatDeskUpdatesEnvelope([deskNotice]);
        assert(envelopeXml.includes("<update "), "<desk-updates> must render <update> block");
        assert(envelopeXml.includes(tailToken), "<desk-updates> must preserve untruncated tail");

        // Verify resolveScoutOrFailedSubagentDelivery suppresses parent_notice when waiter absent vs present
        const asyncDelivery = resolveScoutOrFailedSubagentDelivery({
          child: store.getWorkerSession(scout.id),
          isSubworker: false,
          turnFailed: false,
          settledStatus: "completed",
          report: cleanReport,
          verifiedFiles: ["src/module.ts"],
          buildNotice: (info) => ({
            kind: info.kind,
            topicId: topic.id,
            topicTitle: topic.title,
            workerSessionId: scout.id,
            workerName: scout.name,
            summary: info.summary,
            ...(info.report ? { report: info.report } : {}),
            blocker: info.blocker,
          }),
        });
        assert(asyncDelivery?.report?.includes(tailToken));
        assert.equal(
          settleAwaitedSubagentWaiter(scout.id, {
            status: "completed",
            report: cleanReport,
            verifiedFiles: ["src/module.ts"],
          }),
          false,
        );

        const claimedNotices = [
          {
            noticeId: `notice-${s.idx}`,
            createdAt: new Date().toISOString(),
            update: deskNotice,
          },
        ];

        const allowances = resolveCallbackDispatchAllowancesInTx(store, true, claimedNotices);
        assert.equal(allowances.canDispatch, true);
        assert.equal(allowances.allowedWorkerIds?.size, 0);
        assert.equal(allowances.allowedHandoffTopics?.has(topic.id), true);

        const consumedSet = new Set();

        const crossTopicGate = evaluateControlCallbackDispatchInTx({
          store,
          topicId: otherTopic.id,
          agentType: s.targetRole,
          allowedCallbackWorkerIds: allowances.allowedWorkerIds,
          allowedHandoffTopics: allowances.allowedHandoffTopics,
          consumedHandoffTopics: consumedSet,
        });
        assert.equal(crossTopicGate.ok, false);

        for (const forbiddenReadOnly of ["scout", "reviewer"]) {
          const chainRoGate = evaluateControlCallbackDispatchInTx({
            store,
            topicId: topic.id,
            agentType: forbiddenReadOnly,
            allowedCallbackWorkerIds: allowances.allowedWorkerIds,
            allowedHandoffTopics: allowances.allowedHandoffTopics,
            consumedHandoffTopics: consumedSet,
          });
          assert.equal(chainRoGate.ok, false);
        }

        const reuseScoutGate = evaluateControlCallbackDispatchInTx({
          store,
          topicId: topic.id,
          workerSessionId: scout.id,
          agentType: s.targetRole,
          allowedCallbackWorkerIds: allowances.allowedWorkerIds,
          allowedHandoffTopics: allowances.allowedHandoffTopics,
          consumedHandoffTopics: consumedSet,
        });
        assert.equal(reuseScoutGate.ok, false);

        const validGate = evaluateControlCallbackDispatchInTx({
          store,
          topicId: topic.id,
          agentType: s.targetRole,
          allowedCallbackWorkerIds: allowances.allowedWorkerIds,
          allowedHandoffTopics: allowances.allowedHandoffTopics,
          consumedHandoffTopics: consumedSet,
        });
        assert.equal(validGate.ok, true);
        assert.equal(validGate.mode, "scout_handoff");

        consumedSet.add(topic.id);
        const cardDismissed = consumeCallbackHandoffInTx(store, validGate.handoffAllowance);
        assert.equal(cardDismissed, true, "intermediate scout READY_FOR_REVIEW card must dismiss");

        const secondInSameTurn = evaluateControlCallbackDispatchInTx({
          store,
          topicId: topic.id,
          agentType: s.targetRole,
          allowedCallbackWorkerIds: allowances.allowedWorkerIds,
          allowedHandoffTopics: allowances.allowedHandoffTopics,
          consumedHandoffTopics: consumedSet,
        });
        assert.equal(secondInSameTurn.ok, false);

        const afterConsume = resolveCallbackDispatchAllowancesInTx(store, true, claimedNotices);
        assert.equal(afterConsume.canDispatch, false);

        const implWorker = store.createWorkerSession({
          topicId: topic.id,
          name: `实现同事-${s.idx}`,
          agentType: s.targetRole,
        });
        const seededPrompt = seedWorkerFromPriorTopicScoutInTx({
          store,
          topic,
          targetWorker: implWorker,
          basePrompt: "请按侦察结论更新 src/module.ts",
        });

        assert(seededPrompt.includes("<prior-scout-report "));
        assert(seededPrompt.includes(tailToken));
        assert(seededPrompt.includes("<inherited-file-reads "));
        assert(seededPrompt.includes('path="src/module.ts"'));

        // Idempotency: re-seeding the same worker does not duplicate already-seeded scout run
        const secondSeededPrompt = seedWorkerFromPriorTopicScoutInTx({
          store,
          topic,
          targetWorker: implWorker,
          basePrompt: "追发第二次指令",
        });
        assert.equal(secondSeededPrompt, "追发第二次指令");

        const inheritedLedger = store.sessions.getInheritedFileReads(implWorker.id);
        assert.equal(inheritedLedger["src/module.ts"]?.sha256, fileSha);

        const freshOk = store.receipts.checkFileWriteFreshness({
          threadId: implWorker.id,
          workspacePath: wsDir,
          rawRelPath: "src/module.ts",
        });
        assert.equal(freshOk.ok, true);

        if (s.driftAfterRead) {
          writeFileSync(fileAbs, `${fileContent}// external drift\n`, "utf8");
          const drifted = store.receipts.checkFileWriteFreshness({
            threadId: implWorker.id,
            workspacePath: wsDir,
            rawRelPath: "src/module.ts",
          });
          assert.equal(drifted.ok, false);
          assert.equal(drifted.code, "stale_file_write_blocked");
        }
      } finally {
        conn.close();
        rmSync(root, RM_OPTS);
      }
    },
  );
}

export default async function verifyStage6ScoutHandoffAndCowMounts() {
  await verifyCowReadonlyMountsAndMutationIsolation();
  verifyScoutCallbackGovernanceAndSeedingInvariants();
}
