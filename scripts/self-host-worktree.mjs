import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import {
  DEFAULT_MAX_EFFECTIVE_TOKENS,
  DEFAULT_MAX_REQUESTS,
  DEFAULT_TIMEOUT_MS,
  inspectEnvFileKeys,
  isPathInsideDir,
  loadAllowlistedModelEnv,
  startMeteredLlmProxy,
  verifyUpstreamModelListed,
} from "./lib/self-host-proxy.mjs";
import {
  cleanupIsolatedWorktree,
  computeHostWorkspaceTreeSha256,
  createIsolatedWorktree,
  reconcileHostVerification,
  runTrackedCommand,
  terminateRecordedPid,
  verifyTrackedPidsExited,
} from "./lib/self-host-verify.mjs";

export {
  createTraceSanitizer,
  DEFAULT_MAX_EFFECTIVE_TOKENS,
  DEFAULT_MAX_REQUESTS,
  DEFAULT_TIMEOUT_MS,
  ENV_CONFIG_ALLOWLIST,
  inspectEnvFileKeys,
  isLoopbackHostname,
  loadAllowlistedModelEnv,
  parseDotEnvText,
  parseUpstreamUsage,
  startMeteredLlmProxy,
  verifyUpstreamModelListed,
} from "./lib/self-host-proxy.mjs";
export {
  auditTargetWorktreeChanges,
  CORE_PROD_PLANES,
  cleanupIsolatedWorktree,
  computeHostWorkspaceTreeSha256,
  createIsolatedWorktree,
  isPidAlive,
  reconcileHostVerification,
  resolveHostVerifyCommands,
  scanHostWorkspaceManifest,
  terminateRecordedPid,
  unlinkNestedJunctionsAndSymlinks,
  verifyTrackedPidsExited,
} from "./lib/self-host-verify.mjs";

const DEFAULT_REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

const SAFE_OS_ENV_KEY_RE =
  /^(?:systemroot|windir|comspec|pathext|path|tmp|temp|tmpdir|home|userprofile|appdata|localappdata|homedrive|homepath|lang|lc_all|node_extra_ca_certs|systemdrive|number_of_processors|processor_architecture|os)$/i;

export function buildCleanOsEnv(baseEnv = process.env) {
  const clean = {};
  for (const [key, val] of Object.entries(baseEnv)) {
    if (val !== undefined && SAFE_OS_ENV_KEY_RE.test(key)) {
      clean[key] = val;
    }
  }
  clean.CI = "1";
  clean.GIT_TERMINAL_PROMPT = "0";
  return clean;
}

function parsePositiveIntFlag(rawValue, flagName) {
  const str = String(rawValue ?? "").trim();
  if (!/^\d+$/.test(str)) {
    throw new Error(`${flagName} must be a positive integer (got "${rawValue}")`);
  }
  const num = Number.parseInt(str, 10);
  if (!Number.isSafeInteger(num) || num < 1) {
    throw new Error(`${flagName} must be >= 1 (got "${rawValue}")`);
  }
  return num;
}

function parseNonNegIntFlag(rawValue, flagName) {
  const str = String(rawValue ?? "").trim();
  if (!/^\d+$/.test(str)) {
    throw new Error(`${flagName} must be a non-negative integer (got "${rawValue}")`);
  }
  const num = Number.parseInt(str, 10);
  if (!Number.isSafeInteger(num) || num < 0) {
    throw new Error(`${flagName} must be >= 0 (got "${rawValue}")`);
  }
  return num;
}

export function formatSelfHostCliHelp() {
  return [
    "Usage: node scripts/self-host-worktree.mjs [options]",
    "",
    "Options:",
    "  -p, --prompt <text>               Task prompt dispatched to Secretary",
    "      --prompt-file <path>          Read task prompt from UTF-8 file",
    "      --check-env-only              Inspect .env allowlisted key names (never prints secret values) and exit",
    "      --repo <dir>                  Source Git repository root (default: current repo root)",
    "      --base-ref <git-ref>          Base Git ref for target worktree (default: HEAD)",
    "      --worktree-root <dir>         External parent dir for isolated worktree & SQLite (default: os.tmpdir())",
    "      --artifacts-dir <dir>         External dir for sanitized proxy traces & summary JSON",
    "      --keep-artifacts              Keep default temp artifacts dir after successful run",
    "      --env-file <path>             Source .env file path (default: <repo>/.env)",
    "      --upstream-base-url <url>     Override upstream OPENAI_BASE_URL (for loopback dry-run)",
    "      --upstream-api-key <key>      Override upstream OPENAI_API_KEY (for loopback dry-run)",
    "      --model <model-id>            Override OPENAI_MODEL",
    "      --dry-run-loopback            Enforce 127.0.0.1/localhost/[::1] upstream only (blocks external network)",
    `      --max-requests <int>          Hard circuit-breaker request cap (default: ${DEFAULT_MAX_REQUESTS})`,
    `      --max-effective-tokens <int>  Hard circuit-breaker effective token cap (default: ${DEFAULT_MAX_EFFECTIVE_TOKENS})`,
    `      --timeout-ms <int>            Hard circuit-breaker wall-clock timeout in ms (default: ${DEFAULT_TIMEOUT_MS})`,
    "      --host-verify-tier <tier>     Host post-stop gate tier: fast | full (default: full)",
    "      --min-prod-planes <int>       Minimum touched src/<plane>/ count required (default: 0)",
    "      --min-core-planes <int>       Minimum touched core planes in {governance, orchestration, state} (default: 0)",
    "      --topic-title <title>         Topic title created on target Desk (default: Self-Host Worktree Task)",
    "      --keep-worktree               Retain isolated worktree and temp branch after run completes",
    "      --keep-on-failure             Retain isolated worktree and temp branch when run fails",
    "  -h, --help                        Show this help message",
  ].join("\n");
}

export function parseSelfHostCliArgs(rawArgv = process.argv.slice(2)) {
  const args = rawArgv[0] === "--" ? rawArgv.slice(1) : rawArgv;
  const { values } = parseArgs({
    args,
    strict: true,
    options: {
      prompt: { type: "string", short: "p" },
      "prompt-file": { type: "string" },
      "check-env-only": { type: "boolean", default: false },
      repo: { type: "string" },
      "base-ref": { type: "string", default: "HEAD" },
      "worktree-root": { type: "string" },
      "artifacts-dir": { type: "string" },
      "keep-artifacts": { type: "boolean", default: false },
      "env-file": { type: "string" },
      "upstream-base-url": { type: "string" },
      "upstream-api-key": { type: "string" },
      model: { type: "string" },
      "dry-run-loopback": { type: "boolean", default: false },
      "max-requests": { type: "string", default: String(DEFAULT_MAX_REQUESTS) },
      "max-effective-tokens": {
        type: "string",
        default: String(DEFAULT_MAX_EFFECTIVE_TOKENS),
      },
      "timeout-ms": { type: "string", default: String(DEFAULT_TIMEOUT_MS) },
      "host-verify-tier": { type: "string", default: "full" },
      "min-prod-planes": { type: "string", default: "0" },
      "min-core-planes": { type: "string", default: "0" },
      "topic-title": { type: "string", default: "Self-Host Worktree Task" },
      "keep-worktree": { type: "boolean", default: false },
      "keep-on-failure": { type: "boolean", default: false },
      help: { type: "boolean", short: "h", default: false },
    },
  });

  if (values.help) {
    return { help: true };
  }

  const repoRoot = values.repo ? path.resolve(values.repo) : DEFAULT_REPO_ROOT;
  const envFilePath = values["env-file"] ? path.resolve(values["env-file"]) : undefined;

  if (values["check-env-only"]) {
    return {
      help: false,
      checkEnvOnly: true,
      repoRoot,
      ...(envFilePath ? { envFilePath } : {}),
    };
  }

  const hostVerifyTier = values["host-verify-tier"];
  if (hostVerifyTier !== "fast" && hostVerifyTier !== "full") {
    throw new Error(`--host-verify-tier must be "fast" or "full" (got "${hostVerifyTier}")`);
  }

  let prompt = values.prompt?.trim() ?? "";
  if (!prompt && values["prompt-file"]) {
    prompt = readFileSync(path.resolve(values["prompt-file"]), "utf8").trim();
  }
  if (!prompt) {
    throw new Error(
      "A non-empty task prompt is required via --prompt <text> or --prompt-file <path>",
    );
  }

  const explicitArtifactsDir = values["artifacts-dir"]
    ? path.resolve(values["artifacts-dir"])
    : undefined;

  return {
    help: false,
    checkEnvOnly: false,
    prompt,
    repoRoot,
    baseRef: values["base-ref"] ?? "HEAD",
    worktreeRoot: values["worktree-root"] ? path.resolve(values["worktree-root"]) : os.tmpdir(),
    ...(explicitArtifactsDir ? { artifactsDir: explicitArtifactsDir } : {}),
    keepArtifacts: Boolean(values["keep-artifacts"] || explicitArtifactsDir),
    ...(envFilePath ? { envFilePath } : {}),
    dryRunLoopback: Boolean(values["dry-run-loopback"]),
    modelOverrides: {
      ...(values["upstream-base-url"] ? { OPENAI_BASE_URL: values["upstream-base-url"] } : {}),
      ...(values["upstream-api-key"] ? { OPENAI_API_KEY: values["upstream-api-key"] } : {}),
      ...(values.model ? { OPENAI_MODEL: values.model } : {}),
    },
    maxRequests: parsePositiveIntFlag(values["max-requests"], "--max-requests"),
    maxEffectiveTokens: parsePositiveIntFlag(
      values["max-effective-tokens"],
      "--max-effective-tokens",
    ),
    timeoutMs: parsePositiveIntFlag(values["timeout-ms"], "--timeout-ms"),
    hostVerifyTier,
    minProdPlanes: parseNonNegIntFlag(values["min-prod-planes"], "--min-prod-planes"),
    minCorePlanes: parseNonNegIntFlag(values["min-core-planes"], "--min-core-planes"),
    topicTitle: values["topic-title"]?.trim() || "Self-Host Worktree Task",
    keepWorktree: Boolean(values["keep-worktree"]),
    keepOnFailure: Boolean(values["keep-on-failure"]),
  };
}

async function startIsolatedTargetServer({
  worktree,
  proxy,
  modelConfig,
  accessToken,
  artifactsDir,
  serverEntryPath,
  startupTimeoutMs = 20_000,
  trackedPids,
}) {
  const resolvedEntry = serverEntryPath
    ? path.resolve(worktree.worktreeDir, serverEntryPath)
    : path.join(worktree.worktreeDir, "dist", "transport", "server.js");

  if (!existsSync(resolvedEntry)) {
    const tscScript = path.join(worktree.worktreeDir, "node_modules", "typescript", "bin", "tsc");
    const buildRes = await runTrackedCommand({
      command: "node",
      args: [tscScript, "-p", "tsconfig.build.json"],
      cwd: worktree.worktreeDir,
      env: buildCleanOsEnv(),
      timeoutMs: 120_000,
      trackedPids,
    });
    if (!buildRes.ok) {
      throw new Error(
        `Failed to build target worktree server (exit=${buildRes.exitCode}): ${(buildRes.stderr || buildRes.stdout).trim().slice(0, 500)}`,
      );
    }
  }

  const childEnv = {
    ...buildCleanOsEnv(),
    ...modelConfig.passthroughEnv,
    AI_MODE: "live",
    OPENAI_BASE_URL: proxy.baseUrl,
    OPENAI_API_KEY: proxy.clientApiKey,
    PORT: "0",
    DB_PATH: worktree.dbPath,
    ACCESS_TOKEN: accessToken,
    DESK_TRACE_DIR: path.join(artifactsDir, "desk-traces"),
    DESK_ATTACHMENTS_DIR: path.join(worktree.stateDir, "cas"),
    DESK_GLOBAL_MEMORY_DIR: path.join(worktree.stateDir, "global-memory"),
    DESK_WORKSPACES_DIR: path.join(worktree.stateDir, "workspaces"),
    DESK_SANDBOX_ROOT: path.join(worktree.stateDir, "sandboxes"),
    DESK_GLOBAL_SKILLS_DIR: path.join(worktree.stateDir, "empty-global-skills"),
    DESK_GLOBAL_WORKFLOWS_DIR: path.join(worktree.stateDir, "empty-global-workflows"),
    DESK_DISABLE_SCHEDULE_RUNNER: "1",
    DESK_OPEN_DRY_RUN: "1",
  };

  const child = spawn(process.execPath, [resolvedEntry], {
    cwd: worktree.worktreeDir,
    env: childEnv,
    shell: false,
    windowsHide: true,
    stdio: ["ignore", "pipe", "pipe"],
  });
  if (!child.pid) {
    throw new Error("Failed to spawn target mini-grokbot server process (missing PID)");
  }
  trackedPids.add(child.pid);

  let stdout = "";
  let stderr = "";
  child.stdout.setEncoding("utf8").on("data", (chunk) => {
    if (stdout.length < 256 * 1024) stdout += chunk;
  });
  child.stderr.setEncoding("utf8").on("data", (chunk) => {
    if (stderr.length < 256 * 1024) stderr += chunk;
  });

  try {
    const port = await new Promise((resolve, reject) => {
      const cleanup = () => {
        clearTimeout(timer);
        child.stdout.off("data", onData);
        child.off("close", onClose);
        child.off("error", onError);
      };
      const onError = (err) => {
        cleanup();
        reject(err);
      };
      const onClose = (code, signal) => {
        cleanup();
        reject(
          new Error(
            `Target server exited before ready (code=${code ?? "null"}, signal=${signal ?? "null"}): ${stderr.trim().slice(0, 400)}`,
          ),
        );
      };
      const onData = () => {
        const match =
          /^Mini-Grokbot ready at http:\/\/127\.0\.0\.1:(\d+) mode=live model=\S+ host=\S+\r?$/m.exec(
            stdout,
          );
        if (!match?.[1]) return;
        cleanup();
        resolve(Number.parseInt(match[1], 10));
      };
      const timer = setTimeout(() => {
        cleanup();
        reject(new Error(`Target server did not become ready within ${startupTimeoutMs}ms`));
      }, startupTimeoutMs);
      timer.unref();

      child.stdout.on("data", onData);
      child.once("close", onClose);
      child.once("error", onError);
      onData();
    });

    return {
      child,
      pid: child.pid,
      port,
      origin: `http://127.0.0.1:${port}`,
      getStdout: () => stdout,
      getStderr: () => stderr,
    };
  } catch (error) {
    await terminateRecordedPid(child.pid, { child, graceMs: 2_000 });
    throw error;
  }
}

async function deskJsonRequest(origin, accessToken, method, urlPath, body, signal) {
  const headers = {
    Authorization: `Bearer ${accessToken}`,
    ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
  };
  const reqSignal = signal
    ? AbortSignal.any([signal, AbortSignal.timeout(15_000)])
    : AbortSignal.timeout(15_000);
  const res = await fetch(`${origin}${urlPath}`, {
    method,
    headers,
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    signal: reqSignal,
  });
  const data = await res.json();
  return { status: res.status, data };
}

async function connectDeskSseStream(origin, accessToken, parentSignal) {
  const abort = new AbortController();
  const combinedSignal = parentSignal
    ? AbortSignal.any([abort.signal, parentSignal])
    : abort.signal;

  const res = await fetch(`${origin}/api/v1/desk/events`, {
    headers: {
      Authorization: `Bearer ${accessToken}`,
      Accept: "text/event-stream",
    },
    signal: combinedSignal,
  });
  if (res.status !== 200 || !res.body) {
    throw new Error(`SSE /api/v1/desk/events returned HTTP ${res.status}`);
  }

  const reader = res.body.pipeThrough(new TextDecoderStream()).getReader();
  const events = [];
  let seq = 0;
  const waiters = new Set();

  const notify = () => {
    seq += 1;
    for (const wake of waiters) wake();
    waiters.clear();
  };

  let connectedResolved = false;
  let resolveConnected;
  const connectedPromise = new Promise((resolve) => {
    resolveConnected = resolve;
  });

  void (async () => {
    let buffer = "";
    let eventName = "";
    let eventId = "";
    let dataLines = [];
    try {
      while (!combinedSignal.aborted) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!connectedResolved) {
          connectedResolved = true;
          resolveConnected();
        }
        buffer += value;
        const lines = buffer.split(/\r?\n/);
        buffer = lines.pop() ?? "";
        for (const line of lines) {
          if (line.startsWith(":")) {
            if (!connectedResolved) {
              connectedResolved = true;
              resolveConnected();
            }
            continue;
          }
          if (line === "") {
            if (eventName && dataLines.length > 0) {
              try {
                events.push({
                  id: eventId,
                  event: eventName,
                  data: JSON.parse(dataLines.join("\n")),
                  atMs: Date.now(),
                });
              } catch {
                // Ignore malformed frame
              }
              notify();
            }
            eventName = "";
            eventId = "";
            dataLines = [];
          } else if (line.startsWith("event:")) {
            eventName = line.slice(6).trim();
          } else if (line.startsWith("id:")) {
            eventId = line.slice(3).trim();
          } else if (line.startsWith("data:")) {
            dataLines.push(line.slice(5).trim());
          }
        }
      }
    } catch {
      // Aborted on shutdown
    } finally {
      if (!connectedResolved) {
        connectedResolved = true;
        resolveConnected();
      }
      notify();
    }
  })();

  await connectedPromise;

  function waitForNextEventOrTimeout(waitMs) {
    if (combinedSignal.aborted) return Promise.resolve();
    return new Promise((resolve) => {
      const onWake = () => {
        clearTimeout(timer);
        combinedSignal.removeEventListener("abort", onWake);
        waiters.delete(onWake);
        resolve();
      };
      const timer = setTimeout(onWake, waitMs);
      timer.unref();
      waiters.add(onWake);
      combinedSignal.addEventListener("abort", onWake, { once: true });
    });
  }

  return {
    events,
    getSeq: () => seq,
    waitForNextEventOrTimeout,
    close: () => {
      abort.abort();
    },
  };
}

function selectPrimaryWorkerSettlement(topicView) {
  const workers = Array.isArray(topicView?.workers) ? topicView.workers : [];
  if (workers.length === 0) return null;
  const coworkers = workers.filter((w) => w.sessionKind === "coworker" && w.dismissedAt === null);
  const pool = coworkers.length > 0 ? coworkers : workers;
  const writablePool = pool.filter((w) => w.agentType !== "scout" && w.agentType !== "reviewer");
  const candidatePool = writablePool.length > 0 ? writablePool : pool;
  const sorted = [...candidatePool].sort((a, b) =>
    String(b.updatedAt).localeCompare(String(a.updatedAt)),
  );
  const primary =
    sorted.find((w) => w.lastReceipt?.treeVerified === true) ??
    sorted.find((w) => w.lastReceipt !== null) ??
    sorted[0];
  if (!primary) return null;
  const receipt = primary.lastReceipt;
  return {
    workerSessionId: primary.id,
    workerState: primary.workerState ?? null,
    receiptStatus: receipt?.status ?? null,
    verificationStatus: receipt?.verificationStatus ?? null,
    treeVerified: receipt?.treeVerified ?? null,
    verifiedTreeSha256: receipt?.verifiedTreeSha256 ?? null,
    changedFiles: Array.isArray(receipt?.changedFiles) ? [...receipt.changedFiles] : [],
    summary: receipt?.summary ?? null,
  };
}

async function driveSecretaryTaskToQuiescence({
  origin,
  accessToken,
  worktreeDir,
  topicTitle,
  prompt,
  abortSignal,
  serverChild,
  autoApproveDispatch = true,
}) {
  const sse = await connectDeskSseStream(origin, accessToken, abortSignal);
  const approvedAttentionIds = new Set();

  try {
    const createTopicRes = await deskJsonRequest(
      origin,
      accessToken,
      "POST",
      "/api/v1/desk/topics",
      {
        title: topicTitle,
        workspacePath: worktreeDir,
        autoDispatch: true,
        capabilityPackIds: ["topic_memory", "web_search_fetch", "project_fs", "project_exec"],
      },
      abortSignal,
    );
    if (createTopicRes.status !== 201) {
      throw new Error(
        `Failed to create topic on target Desk (HTTP ${createTopicRes.status}): ${JSON.stringify(createTopicRes.data)}`,
      );
    }
    const topicId = createTopicRes.data.id;

    const sendRes = await deskJsonRequest(
      origin,
      accessToken,
      "POST",
      "/api/v1/desk/sessions/secretary/messages",
      {
        submissionId: randomUUID(),
        topicId,
        text: prompt,
      },
      abortSignal,
    );
    if (sendRes.status !== 200) {
      throw new Error(
        `Failed to dispatch prompt to Secretary (HTTP ${sendRes.status}): ${JSON.stringify(sendRes.data)}`,
      );
    }

    let stableIdleCount = 0;
    let lastIdleSeq = -1;

    while (true) {
      if (abortSignal.aborted) {
        throw abortSignal.reason instanceof Error
          ? abortSignal.reason
          : new Error(String(abortSignal.reason ?? "aborted"));
      }
      if (serverChild.exitCode !== null || serverChild.signalCode !== null) {
        throw new Error(
          `Target mini-grokbot server exited unexpectedly during task execution (code=${serverChild.exitCode}, signal=${serverChild.signalCode})`,
        );
      }

      const seqBefore = sse.getSeq();
      const [deskRes, secRes] = await Promise.all([
        deskJsonRequest(origin, accessToken, "GET", "/api/v1/desk", undefined, abortSignal),
        deskJsonRequest(
          origin,
          accessToken,
          "GET",
          `/api/v1/desk/sessions/secretary?topicId=${encodeURIComponent(topicId)}`,
          undefined,
          abortSignal,
        ),
      ]);

      if (deskRes.status !== 200 || secRes.status !== 200) {
        throw new Error(
          `Snapshot poll failed (desk=${deskRes.status}, secretary=${secRes.status})`,
        );
      }

      const deskSnap = deskRes.data;
      const secSnap = secRes.data;
      const topicView = deskSnap.topics.find((t) => t.id === topicId);

      if (autoApproveDispatch) {
        const pendingApprovals = (deskSnap.attentionItems ?? []).filter(
          (item) =>
            item.topicId === topicId &&
            item.status === "open" &&
            item.type === "APPROVAL_DISPATCH" &&
            !approvedAttentionIds.has(item.id),
        );
        if (pendingApprovals.length > 0) {
          for (const item of pendingApprovals) {
            approvedAttentionIds.add(item.id);
            await deskJsonRequest(
              origin,
              accessToken,
              "POST",
              "/api/v1/desk/actions",
              {
                action: "resolve_attention",
                attentionId: item.id,
                decision: "approve",
              },
              abortSignal,
            );
          }
          stableIdleCount = 0;
          continue;
        }
      }

      const secRuns = Array.isArray(secSnap.runs) ? secSnap.runs : [];
      const humanTurnAdmitted = secRuns.length >= 1;
      const secBusy = secRuns.some((r) => r.status === "running");
      const workers = topicView?.workers ?? [];
      const workersBusy = workers.some(
        (w) => w.activeRunId !== null || w.workerState === "running",
      );
      const workflowsBusy = (topicView?.workflowRuns ?? []).some((wf) => wf.status === "running");

      if (humanTurnAdmitted && !secBusy && !workersBusy && !workflowsBusy) {
        const hasSettledWorker = workers.length > 0;
        const secretaryProcessedCallback =
          hasSettledWorker &&
          secRuns.some((r) => r.ownerKind === "system" && r.status !== "running") &&
          secRuns.at(-1)?.ownerKind === "system";

        const seqAfter = sse.getSeq();
        if (secretaryProcessedCallback && seqAfter === seqBefore) {
          return {
            topicId,
            deskSnapshot: deskSnap,
            secretarySnapshot: secSnap,
            settlement: selectPrimaryWorkerSettlement(topicView),
            sseEventCount: sse.events.length,
          };
        }

        if (seqAfter === seqBefore && (lastIdleSeq === seqAfter || stableIdleCount === 0)) {
          stableIdleCount += 1;
          lastIdleSeq = seqAfter;
        } else {
          stableIdleCount = 0;
          lastIdleSeq = seqAfter;
        }

        if (stableIdleCount >= 2) {
          return {
            topicId,
            deskSnapshot: deskSnap,
            secretarySnapshot: secSnap,
            settlement: selectPrimaryWorkerSettlement(topicView),
            sseEventCount: sse.events.length,
          };
        }
        await sse.waitForNextEventOrTimeout(120);
        continue;
      }

      stableIdleCount = 0;
      await sse.waitForNextEventOrTimeout(250);
    }
  } finally {
    sse.close();
  }
}

export async function runSelfHostWorktree({
  prompt,
  repoRoot = DEFAULT_REPO_ROOT,
  baseRef = "HEAD",
  worktreeRoot = os.tmpdir(),
  artifactsDir: explicitArtifactsDir,
  keepArtifacts: explicitKeepArtifacts,
  envFilePath,
  modelOverrides = {},
  dryRunLoopback = false,
  maxRequests = DEFAULT_MAX_REQUESTS,
  maxEffectiveTokens = DEFAULT_MAX_EFFECTIVE_TOKENS,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  hostVerifyTier = "full",
  customVerifyCommands = null,
  minProdPlanes = 0,
  minCorePlanes = 0,
  topicTitle = "Self-Host Worktree Task",
  keepWorktree = false,
  keepOnFailure = false,
  serverEntryPath,
  autoApproveDispatch = true,
}) {
  if (!prompt || typeof prompt !== "string" || prompt.trim().length === 0) {
    throw new Error("runSelfHostWorktree requires a non-empty prompt string");
  }

  const startedAtMs = Date.now();
  const runId = `${new Date(startedAtMs).toISOString().slice(0, 10).replaceAll("-", "")}-${randomUUID().slice(0, 8)}`;
  const resolvedRepoRoot = path.resolve(repoRoot);
  const artifactsDir = explicitArtifactsDir
    ? path.resolve(explicitArtifactsDir)
    : path.join(os.tmpdir(), `mgb-self-host-artifacts-${runId}`);
  const keepArtifacts = explicitKeepArtifacts ?? Boolean(explicitArtifactsDir);

  if (isPathInsideDir(resolvedRepoRoot, artifactsDir)) {
    throw new Error(
      `artifactsDir ("${artifactsDir}") must be outside source repository ("${resolvedRepoRoot}")`,
    );
  }

  const modelConfig = loadAllowlistedModelEnv({
    repoRoot: resolvedRepoRoot,
    ...(envFilePath ? { envFilePath } : {}),
    overrides: modelOverrides,
    requireLoopbackUpstream: dryRunLoopback,
  });

  const trackedPids = new Set();
  const accessToken = `self-host-desk-${randomUUID()}`;
  const runAbort = new AbortController();

  let worktree = null;
  let proxy = null;
  let serverHandle = null;
  let deskResult = null;
  let hostVerification = null;
  let failureError = null;
  let failureStage = null;
  let exitCode = 1;
  let agentExecutionMs = 0;
  let cleanupReport = { ok: true, errors: [] };
  let pidVerification = { allExited: true, alivePids: [] };
  let retainWorktree = false;

  try {
    failureStage = "model_preflight";
    const modelCheck = await verifyUpstreamModelListed({
      upstreamBaseUrl: modelConfig.upstreamBaseUrl,
      upstreamApiKey: modelConfig.upstreamApiKey,
      modelId: modelConfig.modelId,
    });
    if (modelCheck.checked && !modelCheck.listed) {
      throw new Error(
        `Configured OPENAI_MODEL "${modelConfig.modelId}" is not active in upstream /models (available: ${modelCheck.availableModels.join(", ")}). Pass --model <id> or enable it in upstream.`,
      );
    }

    failureStage = "worktree_setup";
    worktree = createIsolatedWorktree({
      repoRoot: resolvedRepoRoot,
      worktreeRoot,
      baseRef,
      runId,
    });
    if (isPathInsideDir(worktree.worktreeDir, artifactsDir)) {
      throw new Error("artifactsDir must be outside target worktreeDir");
    }
    mkdirSync(artifactsDir, { recursive: true });

    const baselineTreeSha256 = computeHostWorkspaceTreeSha256(worktree.worktreeDir);

    failureStage = "proxy_startup";
    proxy = await startMeteredLlmProxy({
      upstreamBaseUrl: modelConfig.upstreamBaseUrl,
      upstreamApiKey: modelConfig.upstreamApiKey,
      artifactsDir,
      maxRequests,
      maxEffectiveTokens,
      timeoutMs,
      sourceRepoRoot: resolvedRepoRoot,
      targetWorktreeDir: worktree.worktreeDir,
      runRootDir: worktree.runRootDir,
      extraSecrets: [accessToken],
      requireLoopbackUpstream: dryRunLoopback,
      onBreakerTrip: (breakerState) => {
        if (!runAbort.signal.aborted) {
          runAbort.abort(
            new Error(`Circuit breaker tripped (${breakerState.code}): ${breakerState.message}`),
          );
        }
      },
    });

    failureStage = "server_startup";
    serverHandle = await startIsolatedTargetServer({
      worktree,
      proxy,
      modelConfig,
      accessToken,
      artifactsDir,
      serverEntryPath,
      trackedPids,
    });

    failureStage = "secretary_execution";
    deskResult = await driveSecretaryTaskToQuiescence({
      origin: serverHandle.origin,
      accessToken,
      worktreeDir: worktree.worktreeDir,
      topicTitle,
      prompt: prompt.trim(),
      abortSignal: runAbort.signal,
      serverChild: serverHandle.child,
      autoApproveDispatch,
    });

    failureStage = "controlled_shutdown";
    await terminateRecordedPid(serverHandle.pid, {
      child: serverHandle.child,
      graceMs: 5_000,
    });
    serverHandle = null;
    await proxy.close();
    agentExecutionMs = Date.now() - startedAtMs;

    const breakerState = proxy.getBreakerState();
    if (breakerState.tripped) {
      failureStage = "circuit_breaker";
      exitCode = 2;
      throw new Error(
        `Hard circuit breaker tripped [${breakerState.code}]: ${breakerState.message}`,
      );
    }

    failureStage = "host_reconciliation";
    hostVerification = await reconcileHostVerification({
      worktreeDir: worktree.worktreeDir,
      settlement: deskResult.settlement,
      baselineTreeSha256,
      minProdPlanes,
      minCorePlanes,
      hostVerifyTier,
      customVerifyCommands,
      trackedPids,
      env: buildCleanOsEnv(),
    });

    if (!hostVerification.ok) {
      exitCode = 3;
      throw new Error(
        `Host independent verification failed:\n- ${hostVerification.violations.join("\n- ")}`,
      );
    }

    failureStage = null;
    exitCode = 0;
  } catch (error) {
    failureError = error instanceof Error ? error.message : String(error);
    if (proxy?.getBreakerState().tripped) {
      failureStage = "circuit_breaker";
      exitCode = 2;
    } else if (exitCode === 0) {
      exitCode = 1;
    }
  } finally {
    if (serverHandle) {
      await terminateRecordedPid(serverHandle.pid, {
        child: serverHandle.child,
        graceMs: 3_000,
      });
      serverHandle = null;
    }
    if (proxy) {
      await proxy.close();
    }
    for (const pid of trackedPids) {
      await terminateRecordedPid(pid, { graceMs: 1_000 });
    }
    pidVerification = verifyTrackedPidsExited(trackedPids);
    if (!pidVerification.allExited && exitCode === 0) {
      exitCode = 4;
      failureStage = "pid_cleanup";
      failureError = `Tracked subprocess PIDs still alive after teardown: ${pidVerification.alivePids.join(", ")}`;
    }

    retainWorktree = Boolean(keepWorktree || (keepOnFailure && exitCode !== 0));
    if (worktree && !retainWorktree) {
      cleanupReport = cleanupIsolatedWorktree(worktree);
      if (!cleanupReport.ok && exitCode === 0) {
        exitCode = 4;
        failureStage = "worktree_cleanup";
        failureError = `Worktree cleanup errors: ${cleanupReport.errors.join("; ")}`;
      }
    }

    const retainArtifacts = keepArtifacts || retainWorktree;
    if (retainArtifacts && existsSync(artifactsDir)) {
      const rawSummary = JSON.stringify(
        {
          ok: exitCode === 0,
          exitCode,
          runId,
          agentExecutionMs: agentExecutionMs || Date.now() - startedAtMs,
          durationMs: Date.now() - startedAtMs,
          baseRef,
          modelId: modelConfig.modelId,
          hostVerifyTier,
          failureStage,
          error: failureError,
          settlement: deskResult?.settlement ?? null,
          sseEventCount: deskResult?.sseEventCount ?? 0,
          proxyMetrics: proxy?.getMetrics() ?? null,
          hostVerification: hostVerification
            ? {
                ok: hostVerification.ok,
                violations: hostVerification.violations,
                hostTreeSha256: hostVerification.hostTreeSha256,
                treeShaMatched: hostVerification.treeShaMatched,
                changedPaths: hostVerification.diffAudit.changedPaths,
                prodSrcFiles: hostVerification.diffAudit.prodSrcFiles,
                prodPlanes: hostVerification.diffAudit.prodPlanes,
                coreProdFiles: hostVerification.diffAudit.coreProdFiles,
                coreProdPlanes: hostVerification.diffAudit.coreProdPlanes,
                colocatedTestFiles: hostVerification.diffAudit.colocatedTestFiles,
                coreColocatedTestFiles: hostVerification.diffAudit.coreColocatedTestFiles,
                testedCorePlanes: hostVerification.diffAudit.testedCorePlanes,
                gateRuns: hostVerification.gateRuns.map((g) => ({
                  command: g.command,
                  ok: g.ok,
                  exitCode: g.exitCode,
                  durationMs: g.durationMs,
                })),
              }
            : null,
          cleanup: {
            worktreeRetained: retainWorktree,
            worktreeDir: retainWorktree ? (worktree?.worktreeDir ?? null) : null,
            branchName: retainWorktree ? (worktree?.branchName ?? null) : null,
            cleanupOk: cleanupReport.ok,
            cleanupErrors: cleanupReport.errors,
            allPidsExited: pidVerification.allExited,
            trackedPidCount: trackedPids.size,
          },
        },
        null,
        2,
      );
      const sanitizedSummary = proxy ? proxy.sanitizer.sanitizeText(rawSummary) : rawSummary;
      writeFileSync(path.join(artifactsDir, "run-summary.json"), `${sanitizedSummary}\n`, "utf8");
    } else if (!retainArtifacts && existsSync(artifactsDir)) {
      rmSync(artifactsDir, { recursive: true, force: true });
    }
  }

  return {
    ok: exitCode === 0,
    exitCode,
    runId,
    agentExecutionMs: agentExecutionMs || Date.now() - startedAtMs,
    durationMs: Date.now() - startedAtMs,
    failureStage,
    error: failureError
      ? proxy
        ? proxy.sanitizer.sanitizeText(failureError)
        : failureError
      : null,
    artifactsDir: keepArtifacts || retainWorktree ? artifactsDir : null,
    worktreeDir: worktree?.worktreeDir ?? null,
    branchName: worktree?.branchName ?? null,
    worktreeRetained: retainWorktree,
    settlement: deskResult?.settlement ?? null,
    proxyMetrics: proxy?.getMetrics() ?? null,
    hostVerification,
    cleanupReport,
    pidVerification,
  };
}

const isDirectCli =
  Boolean(process.argv[1]) &&
  path.resolve(process.argv[1]).toLowerCase() === fileURLToPath(import.meta.url).toLowerCase();

if (isDirectCli) {
  try {
    const parsed = parseSelfHostCliArgs(process.argv.slice(2));
    if (parsed.help) {
      console.log(formatSelfHostCliHelp());
      process.exit(0);
    }
    if (parsed.checkEnvOnly) {
      const report = inspectEnvFileKeys({
        repoRoot: parsed.repoRoot,
        ...(parsed.envFilePath ? { envFilePath: parsed.envFilePath } : {}),
      });
      console.log(JSON.stringify(report, null, 2));
      process.exit(report.readyForLiveModel ? 0 : 1);
    }

    const result = await runSelfHostWorktree(parsed);
    console.log(
      JSON.stringify(
        {
          ok: result.ok,
          exitCode: result.exitCode,
          runId: result.runId,
          agentExecutionMs: result.agentExecutionMs,
          durationMs: result.durationMs,
          failureStage: result.failureStage,
          error: result.error,
          artifactsDir: result.artifactsDir,
          worktreeRetained: result.worktreeRetained,
          worktreeDir: result.worktreeRetained ? result.worktreeDir : null,
          branchName: result.worktreeRetained ? result.branchName : null,
          settlement: result.settlement,
          proxyBreaker: result.proxyMetrics?.breaker ?? null,
          proxyTokens: result.proxyMetrics
            ? {
                forwardedRequests: result.proxyMetrics.forwardedRequests,
                blockedRequests: result.proxyMetrics.blockedRequests,
                effectiveTokens: result.proxyMetrics.effectiveTokens,
                totalTokens: result.proxyMetrics.totalTokens,
                cachedPromptTokens: result.proxyMetrics.cachedPromptTokens,
              }
            : null,
          hostTreeSha256: result.hostVerification?.hostTreeSha256 ?? null,
          treeShaMatched: result.hostVerification?.treeShaMatched ?? false,
          prodPlanes: result.hostVerification?.diffAudit.prodPlanes ?? [],
          coreProdPlanes: result.hostVerification?.diffAudit.coreProdPlanes ?? [],
          colocatedTestFiles: result.hostVerification?.diffAudit.colocatedTestFiles ?? [],
          coreColocatedTestFiles: result.hostVerification?.diffAudit.coreColocatedTestFiles ?? [],
          allPidsExited: result.pidVerification.allExited,
        },
        null,
        2,
      ),
    );
    process.exit(result.exitCode);
  } catch (error) {
    console.error(
      `[self-host-worktree] Fatal CLI error: ${error instanceof Error ? error.message : String(error)}`,
    );
    process.exit(1);
  }
}
