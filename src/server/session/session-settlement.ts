import { randomUUID } from "node:crypto";
import type { AgentType } from "../../shared/agent-primitives.js";
import type { AttentionItemType } from "../../shared/attention-protocol.js";
import {
  type RunOwnerKind,
  type SessionKind,
  type Topic,
  type VerificationStatus,
  type WorkerReceipt,
  type WorkerReceiptStatus,
  type WorkerSession,
  type WorkerState,
  workerReceiptSchema,
} from "../../shared/session-protocol.js";
import type { DeskEventBus } from "../infra/desk-events.js";
import type { EpochFenceToken } from "../infra/epoch-fence.js";
import type { DeskQueuedUpdate } from "../infra/prompt-xml.js";
import { parsePositiveIntEnv } from "../infra/sql-primitives.js";
import { diffManifests } from "../infra/workspace-manifest.js";
import { isFileWriteTool, isTreeHashExecTool } from "../tools/tool-core.js";
import {
  computeManifestTreeSha256,
  isBoundWorkspaceDir,
  scanWorkspaceManifest,
  type WorkspaceManifestEntry,
} from "../workspace/workspace-fs.js";
import type { AgentTurnExecutionResult, TurnToolBindingSpec } from "./driver-port.js";
import { AttentionPolicy, FailurePolicy, type RoleCapabilities } from "./execution-policies.js";
import type { SessionStore } from "./session-store.js";
import type {
  EmpiricalTurnEvidence,
  InspectReceiptInput,
  ObservedFileMutation,
  ObservedScriptRun,
  ReplyWorkerAskInput,
  ToolExecutionCapture,
  ToolReceiptReplayRow,
  WorkerAskInput,
} from "./session-types.js";

interface SettlementTurnRef {
  readonly runId: string;
  readonly ownerKind: RunOwnerKind;
  readonly empiricalFollowUpAttempt?: number | undefined;
  readonly carriedChangedFiles?: readonly string[] | undefined;
}

interface SettlementPreparedRef {
  readonly toolSpec: TurnToolBindingSpec;
  readonly replayReceipts: readonly ToolReceiptReplayRow[];
  readonly internalState: {
    readonly baselineManifest: Record<string, WorkspaceManifestEntry> | null;
    readonly workflowRunId: string | null;
  };
}

interface AskRelayDescriptor {
  readonly askId: string;
  readonly question: string;
  readonly options: readonly string[];
  readonly receiptIds: readonly string[];
  readonly recommendedIndex?: number | null;
}

interface HumanAskEscalationDescriptor {
  readonly askId: string;
  readonly question: string;
  readonly options: readonly string[];
  readonly recommendedIndex?: number | null;
}

/* -------------------------------------------------------------------------- */
/* 1. Empirical Verification Outcome & Settlement Policy                      */
/* -------------------------------------------------------------------------- */

interface VerificationOutcomeResult {
  readonly verificationStatus: VerificationStatus;
  readonly verification?: string;
  readonly unverified?: string;
  readonly treeVerified?: boolean;
  readonly verifiedTreeSha256?: string;
}

interface FailureVerificationEvidenceInput {
  readonly changedFiles?: readonly string[] | undefined;
  readonly fileMutations?: readonly ObservedFileMutation[] | undefined;
  readonly verification?: string | undefined;
  readonly verificationNotes?: readonly string[] | undefined;
  readonly scriptRuns?: readonly ObservedScriptRun[] | undefined;
  readonly currentTreeSha256?: string | null | undefined;
  readonly hostTreeSha256?: string | null | undefined;
}

interface VerificationCommandClassification {
  readonly isSubstantive: boolean;
  readonly satisfiesStaticCheck: boolean;
  readonly satisfiesTypecheck: boolean;
  readonly satisfiesLintOrArch: boolean;
  readonly satisfiesTests: boolean;
}

const DEFAULT_VERIFICATION_RETRY_BUDGET = 2;
const MAX_VERIFICATION_RETRY_BUDGET = 3;
const DEFAULT_MAX_CALLBACK_AUTO_RETRIES = 1;

const RETRYABLE_COMPLETION_BLOCKERS = new Set([
  "model_output_truncated",
  "llm_turn_budget_exceeded",
  "tool_call_budget_exceeded",
]);
const PROSE_ONLY_EXTS = new Set([".md", ".markdown", ".mdx", ".txt", ".rst", ".adoc"]);
const PROSE_ONLY_BASENAMES = new Set([
  "readme",
  "license",
  "licence",
  "notice",
  "changelog",
  "authors",
  "todo",
  "notes",
]);
const TRIVIAL_PROBE_COMMANDS = new Set([
  "echo",
  "printf",
  "pwd",
  "ls",
  "dir",
  "cat",
  "type",
  "head",
  "tail",
  "which",
  "where",
  "whoami",
  "env",
  "printenv",
  "true",
  "hostname",
  "date",
  "uname",
  "ver",
]);
const VERSION_HELP_TOKENS = new Set(["-v", "--version", "version", "-h", "--help", "help", "-V"]);
const READONLY_GIT_SUBS = new Set([
  "status",
  "diff",
  "log",
  "branch",
  "show",
  "rev-parse",
  "describe",
  "ls-files",
  "remote",
  "config",
  "tag",
  "version",
  "help",
  "",
]);
const READONLY_PM_SUBS = new Set([
  "ls",
  "list",
  "view",
  "info",
  "whoami",
  "config",
  "root",
  "bin",
  "prefix",
  "outdated",
  "why",
  "version",
  "help",
  "",
]);
const PACKAGE_EXECUTORS = new Set(["pnpm", "npm", "yarn", "bun", "npx", "bunx"]);
const PACKAGE_MANAGERS = new Set(["pnpm", "npm", "yarn", "bun"]);
const PM_VALUE_FLAGS = new Set(["--dir", "-c", "--prefix", "--filter", "-f", "--cwd"]);
const PM_WRAPPER_SUBS = new Set(["run", "exec"]);
const UNIFIED_FULL_GATE_SCRIPTS = new Set(["verify:ci", "ci"]);
const UNIFIED_STATIC_SCRIPTS = new Set(["check", "check:all", "static-check"]);
const TYPECHECK_TOKEN_RE = /^(?:tsc|typecheck(?::.+)?)$/i;
const LINT_ARCH_TOKEN_RE = /^(?:biome|eslint|oxlint|lint(?::.+)?|arch:check)$/i;
const TEST_TOKEN_RE =
  /^(?:test|t|test:.+|verify:desk|verify:formal|verify:pbt|verify:e2e(?::.+)?|vitest|jest|mocha|ava|pytest)$/i;
const NODE_LINT_ARCH_SCRIPT_RE = /(?:arch-check\.mjs$|@biomejs\/biome)/i;
const NODE_TYPECHECK_SCRIPT_RE = /typescript\/bin\/tsc/i;
const NODE_TEST_FILE_RE =
  /(?:test-changed|verify-desk|verify-formal|verify-pbt)\.mjs$|\.(?:test|spec|formal)\.[cm]?[jt]sx?$/i;
const NODE_ASSERTIVE_RE = /\b(?:assert|test|expect|require|import|throw|exitCode|exit)\b/i;
const NATIVE_LANG_TOOLS = new Set(["cargo", "go"]);
const NATIVE_STATIC_SUBS = new Set(["check", "clippy", "vet"]);
const EVAL_FLAGS = new Set(["-e", "-p"]);

const NONE_CLASSIFICATION: VerificationCommandClassification = Object.freeze({
  isSubstantive: false,
  satisfiesStaticCheck: false,
  satisfiesTypecheck: false,
  satisfiesLintOrArch: false,
  satisfiesTests: false,
});

function isProseOnlyPath(rawPath: string): boolean {
  const norm = rawPath.replaceAll("\\", "/").trim();
  if (!norm) return true;
  const slashIdx = norm.lastIndexOf("/");
  const base = (slashIdx >= 0 ? norm.slice(slashIdx + 1) : norm).toLowerCase();
  const dotIdx = base.lastIndexOf(".");
  return dotIdx <= 0 ? PROSE_ONLY_BASENAMES.has(base) : PROSE_ONLY_EXTS.has(base.slice(dotIdx));
}

function hasExecutableOrConfigChanges(changedFiles: readonly string[] | undefined): boolean {
  return Boolean(changedFiles?.some((filePath) => !isProseOnlyPath(filePath)));
}

function normalizeBaseCmd(rawCommand: string): string {
  const trimmed = rawCommand.replaceAll("\\", "/").trim();
  const slashIdx = trimmed.lastIndexOf("/");
  const base = (slashIdx >= 0 ? trimmed.slice(slashIdx + 1) : trimmed).toLowerCase();
  return base.replace(/\.(?:exe|cmd|bat|sh)$/i, "");
}

function splitCmdAndArgs(
  command: string,
  args: readonly string[] = [],
): { base: string; argv: string[] } {
  if (args.length > 0) {
    return {
      base: normalizeBaseCmd(command),
      argv: args.map((a) => a.trim()).filter(Boolean),
    };
  }
  const parts = command.trim().split(/\s+/).filter(Boolean);
  return { base: normalizeBaseCmd(parts[0] ?? ""), argv: parts.slice(1) };
}

function isSubstantiveVerificationCommand(command: string, args: readonly string[] = []): boolean {
  const { base, argv } = splitCmdAndArgs(command, args);
  if (!base || TRIVIAL_PROBE_COMMANDS.has(base)) return false;
  if (argv.length > 0 && argv.every((a) => VERSION_HELP_TOKENS.has(a.toLowerCase()))) {
    return false;
  }
  const sub = (argv.find((a) => !a.startsWith("-")) ?? "").toLowerCase();
  if (sub === "version" || sub === "help") return false;
  if (base === "git") return !READONLY_GIT_SUBS.has(sub);
  if (PACKAGE_MANAGERS.has(base)) return !READONLY_PM_SUBS.has(sub);
  if (base === "node" && EVAL_FLAGS.has(argv[0] ?? "")) {
    return NODE_ASSERTIVE_RE.test(argv.slice(1).join(" "));
  }
  return true;
}

function extractPmTargetTokens(argv: readonly string[]): string[] {
  const positional: string[] = [];
  for (let i = 0; i < argv.length; i += 1) {
    const tok = argv[i] ?? "";
    if (tok.startsWith("-")) {
      if (PM_VALUE_FLAGS.has(tok.toLowerCase())) i += 1;
      continue;
    }
    positional.push(tok);
  }
  return PM_WRAPPER_SUBS.has((positional[0] ?? "").toLowerCase())
    ? positional.slice(1)
    : positional;
}

function classifyNodeInvocation(
  argv: readonly string[],
): Omit<VerificationCommandClassification, "isSubstantive"> {
  if (argv.includes("--test")) {
    return {
      satisfiesStaticCheck: false,
      satisfiesTypecheck: false,
      satisfiesLintOrArch: false,
      satisfiesTests: true,
    };
  }
  const scriptArg = (argv.find((a) => !a.startsWith("-")) ?? "").replaceAll("\\", "/");
  return {
    satisfiesStaticCheck: false,
    satisfiesTypecheck: NODE_TYPECHECK_SCRIPT_RE.test(scriptArg),
    satisfiesLintOrArch: NODE_LINT_ARCH_SCRIPT_RE.test(scriptArg),
    satisfiesTests: NODE_TEST_FILE_RE.test(scriptArg),
  };
}

function classifyScriptToken(
  token: string,
  rest: readonly string[],
): Omit<VerificationCommandClassification, "isSubstantive"> {
  const lower = normalizeBaseCmd(token);
  if (UNIFIED_FULL_GATE_SCRIPTS.has(lower)) {
    return {
      satisfiesStaticCheck: true,
      satisfiesTypecheck: true,
      satisfiesLintOrArch: true,
      satisfiesTests: true,
    };
  }
  if (UNIFIED_STATIC_SCRIPTS.has(lower)) {
    return {
      satisfiesStaticCheck: true,
      satisfiesTypecheck: true,
      satisfiesLintOrArch: true,
      satisfiesTests: false,
    };
  }
  if (lower === "node") return classifyNodeInvocation(rest);
  return {
    satisfiesStaticCheck: false,
    satisfiesTypecheck: TYPECHECK_TOKEN_RE.test(lower),
    satisfiesLintOrArch: LINT_ARCH_TOKEN_RE.test(lower),
    satisfiesTests: TEST_TOKEN_RE.test(lower),
  };
}

function classifyVerificationCommand(
  command: string,
  args: readonly string[] = [],
): VerificationCommandClassification {
  if (!isSubstantiveVerificationCommand(command, args)) return NONE_CLASSIFICATION;
  const { base, argv } = splitCmdAndArgs(command, args);
  if (PACKAGE_EXECUTORS.has(base)) {
    const pmTokens = extractPmTargetTokens(argv);
    const head = pmTokens[0];
    return head
      ? { isSubstantive: true, ...classifyScriptToken(head, pmTokens.slice(1)) }
      : { ...NONE_CLASSIFICATION, isSubstantive: true };
  }
  if (NATIVE_LANG_TOOLS.has(base)) {
    const sub = (argv.find((a) => !a.startsWith("-")) ?? "").toLowerCase();
    const staticOk = NATIVE_STATIC_SUBS.has(sub);
    return {
      isSubstantive: true,
      satisfiesStaticCheck: staticOk,
      satisfiesTypecheck: staticOk,
      satisfiesLintOrArch: staticOk,
      satisfiesTests: sub === "test",
    };
  }
  return { isSubstantive: true, ...classifyScriptToken(base, argv) };
}

function isPassingScriptRun(run: ObservedScriptRun): boolean {
  return run.ok && run.exitCode === 0 && !run.timedOut && !run.blockedCode;
}

function formatScriptLabel(command: string, args?: readonly string[]): string {
  const joined = args?.length ? `${command.trim()} ${args.join(" ")}` : command;
  return joined.replace(/\s+/g, " ").trim().slice(0, 60) || "script";
}

function formatObservedScriptNote(run: ObservedScriptRun): string {
  const label = formatScriptLabel(run.command, run.args);
  if (isPassingScriptRun(run)) return `${label}: ok (exit 0)`;
  if (run.timedOut) return `${label}: timeout`;
  if (run.blockedCode) return `${label}: blocked (${run.blockedCode})`;
  const codeText = typeof run.exitCode === "number" ? String(run.exitCode) : "error";
  return `${label}: failed (exit ${codeText})`;
}

function sanitizeDigestText(text: string): string {
  const stripped = text
    .replace(/<[a-zA-Z!/][^>]*>/g, "")
    .replace(/```+/g, "")
    .replaceAll("\0", "")
    .replace(/\s+/g, " ")
    .trim();
  const chars = [...stripped];
  return chars.length <= 300 ? stripped : `${chars.slice(0, 299).join("")}…`;
}

function formatVerificationDigestFromNotes(notes: readonly string[]): string | undefined {
  if (notes.length === 0) return undefined;
  const latest = notes.at(-1) ?? "";
  if (notes.length === 1) return sanitizeDigestText(latest);
  const lead = latest.includes(": ok") ? `最终验证通过 (${latest})` : `最近验证未通过 (${latest})`;
  return sanitizeDigestText(`${lead}；前序记录: ${notes.slice(-5, -1).join("; ")}`);
}

function parseNoteParts(note: string): { cmd: string; ok: boolean } {
  const idx = note.lastIndexOf(": ");
  if (idx < 0) return { cmd: note.trim(), ok: false };
  return {
    cmd: note.slice(0, idx).trim(),
    ok: note
      .slice(idx + 2)
      .trim()
      .startsWith("ok"),
  };
}

function findPostMutationsAfterSeq(
  seq: number | undefined,
  fileMutations: readonly ObservedFileMutation[] | undefined,
): string[] {
  if (seq === undefined || !fileMutations) return [];
  return fileMutations.filter((m) => m.seq > seq && !isProseOnlyPath(m.path)).map((m) => m.path);
}

function findUnresolvedFailureOnTree(
  substantive: readonly ObservedScriptRun[],
  currentTree: string | undefined,
): ObservedScriptRun | undefined {
  const latest = substantive.at(-1);
  if (latest && !isPassingScriptRun(latest)) return latest;
  const scoped = currentTree
    ? substantive.filter(
        (r) => !r.postExecTreeSha256 || r.postExecTreeSha256.trim() === currentTree,
      )
    : substantive;
  let lastTestFail: ObservedScriptRun | undefined;
  let lastStaticFail: ObservedScriptRun | undefined;
  for (const run of scoped) {
    const cls = classifyVerificationCommand(run.command, run.args);
    const failed = isPassingScriptRun(run) ? undefined : run;
    if (cls.satisfiesTests) lastTestFail = failed;
    if (cls.satisfiesStaticCheck || cls.satisfiesTypecheck || cls.satisfiesLintOrArch) {
      lastStaticFail = failed;
    }
  }
  return lastTestFail ?? lastStaticFail;
}

function evaluateCoverageSet(runs: readonly ObservedScriptRun[]): {
  hasStaticCheck: boolean;
  hasTests: boolean;
} {
  let mask = 0;
  for (const run of runs) {
    const cls = classifyVerificationCommand(run.command, run.args);
    mask |=
      (Number(cls.satisfiesStaticCheck) << 0) |
      (Number(cls.satisfiesTypecheck) << 1) |
      (Number(cls.satisfiesLintOrArch) << 2) |
      (Number(cls.satisfiesTests) << 3);
  }
  return {
    hasStaticCheck: Boolean(mask & 1) || (mask & 6) === 6,
    hasTests: Boolean(mask & 8),
  };
}

function buildStaleTreeOutcome(
  staleRun: ObservedScriptRun,
  postWrites: readonly string[],
): VerificationOutcomeResult {
  const passLabel = formatScriptLabel(staleRun.command, staleRun.args);
  const writeDetail =
    postWrites.length > 0
      ? `验证脚本 (${passLabel}) 通过后又修改了 ${[...new Set(postWrites)].slice(0, 6).join(", ")}，当前工作树未经末次写后复验`
      : `验证脚本 (${passLabel}) 通过后工作树发生变更，当前工作树未经末次写后复验`;
  return {
    verificationStatus: "unverified",
    treeVerified: false,
    verification: sanitizeDigestText(
      `写后未复验 (上次通过: ${formatObservedScriptNote(staleRun)})`,
    ),
    unverified: sanitizeDigestText(writeDetail),
  };
}

function withOptionalVerification(
  base: VerificationOutcomeResult,
  verification: string | undefined,
): VerificationOutcomeResult {
  return verification ? { ...base, verification } : base;
}

function resolveMissingCoverageMessage(coverage: {
  hasStaticCheck: boolean;
  hasTests: boolean;
}): string {
  if (!coverage.hasStaticCheck && !coverage.hasTests) {
    return "仅运行了单条无关或非门禁脚本，尚未在当前工作树通过静态检查（typecheck + lint/arch）与受影响测试";
  }
  return !coverage.hasStaticCheck
    ? "当前工作树尚未通过完整静态检查（需覆盖 typecheck + lint/arch，如 pnpm check）与末次写后复验"
    : "当前工作树仅通过静态检查，尚未运行受影响测试集完成末次写后复验";
}

function isRunStaleForCurrentTree(
  run: ObservedScriptRun,
  currentTree: string,
  fileMutations: readonly ObservedFileMutation[] | undefined,
): boolean {
  if (!isPassingScriptRun(run)) return false;
  if (findPostMutationsAfterSeq(run.seq, fileMutations).length > 0) return true;
  const runSha = run.postExecTreeSha256?.trim();
  return Boolean(runSha && runSha !== currentTree);
}

function resolveCodeChangeVerification(params: {
  readonly substantive: readonly ObservedScriptRun[];
  readonly verification: string | undefined;
  readonly fileMutations: readonly ObservedFileMutation[] | undefined;
  readonly currentTree: string | undefined;
  readonly hostTree: string | undefined;
  readonly hostTreeProvided: boolean;
}): VerificationOutcomeResult {
  const { substantive, verification, fileMutations, currentTree, hostTree, hostTreeProvided } =
    params;
  if (hostTreeProvided && (!currentTree || currentTree !== hostTree)) {
    return withOptionalVerification(
      {
        verificationStatus: "unverified",
        treeVerified: false,
        unverified: "宿主只读复核工作树哈希不一致，当前工作树未经末次写后复验",
      },
      verification,
    );
  }
  if (!currentTree) {
    const latestOk = [...substantive].reverse().find(isPassingScriptRun);
    const postWrites = findPostMutationsAfterSeq(latestOk?.seq, fileMutations);
    if (latestOk && postWrites.length > 0) return buildStaleTreeOutcome(latestOk, postWrites);
    return withOptionalVerification(
      {
        verificationStatus: "unverified",
        treeVerified: false,
        unverified: "缺少当前工作树 SHA-256 哈希观测凭证，尚未完成写后哈希绑定复验",
      },
      verification,
    );
  }

  const validAtCurrentTree = substantive.filter(
    (r) =>
      isPassingScriptRun(r) &&
      r.postExecTreeSha256?.trim() === currentTree &&
      findPostMutationsAfterSeq(r.seq, fileMutations).length === 0,
  );
  const coverage = evaluateCoverageSet(validAtCurrentTree);
  if (coverage.hasStaticCheck && coverage.hasTests) {
    return withOptionalVerification(
      {
        verificationStatus: "passed",
        treeVerified: true,
        verifiedTreeSha256: currentTree,
      },
      verification,
    );
  }

  const stalePassing = [...substantive]
    .reverse()
    .find((r) => isRunStaleForCurrentTree(r, currentTree, fileMutations));
  if (stalePassing) {
    return buildStaleTreeOutcome(
      stalePassing,
      findPostMutationsAfterSeq(stalePassing.seq, fileMutations),
    );
  }

  return withOptionalVerification(
    {
      verificationStatus: "unverified",
      treeVerified: false,
      unverified: resolveMissingCoverageMessage(coverage),
    },
    verification,
  );
}

function resolveNoCodeChangeOutcome(params: {
  readonly substantive: readonly ObservedScriptRun[];
  readonly currentTree: string | undefined;
  readonly hostTreeSha256: string | null | undefined;
  readonly verification: string | undefined;
}): VerificationOutcomeResult {
  const { substantive, currentTree, hostTreeSha256, verification } = params;
  if (!currentTree) {
    return withOptionalVerification({ verificationStatus: "passed" }, verification);
  }
  const validNoCode = substantive.filter(
    (r) => isPassingScriptRun(r) && r.postExecTreeSha256?.trim() === currentTree,
  );
  const cov = evaluateCoverageSet(validNoCode);
  const hostMatches = hostTreeSha256 === undefined || hostTreeSha256?.trim() === currentTree;
  const verified = hostMatches && cov.hasStaticCheck && cov.hasTests;
  return withOptionalVerification(
    verified
      ? {
          verificationStatus: "passed",
          treeVerified: true,
          verifiedTreeSha256: currentTree,
        }
      : { verificationStatus: "passed", treeVerified: false },
    verification,
  );
}

function resolveVerificationOutcome(input: {
  readonly scriptRuns?: readonly ObservedScriptRun[] | undefined;
  readonly verificationNotes?: readonly string[] | undefined;
  readonly changedFiles?: readonly string[] | undefined;
  readonly fileMutations?: readonly ObservedFileMutation[] | undefined;
  readonly currentTreeSha256?: string | null | undefined;
  readonly hostTreeSha256?: string | null | undefined;
}): VerificationOutcomeResult {
  if (input.scriptRuns && input.scriptRuns.length > 0) {
    const verification = formatVerificationDigestFromNotes(
      input.scriptRuns.map(formatObservedScriptNote),
    );
    const substantive = input.scriptRuns.filter((r) =>
      isSubstantiveVerificationCommand(r.command, r.args),
    );
    const hasCodeChanges = hasExecutableOrConfigChanges(input.changedFiles);
    if (substantive.length === 0) {
      return withOptionalVerification(
        {
          verificationStatus: "unverified",
          ...(hasCodeChanges ? { treeVerified: false } : {}),
          unverified: "仅运行了探针/版本查看命令，尚未执行实质项目验证脚本",
        },
        verification,
      );
    }
    const currentTree = input.currentTreeSha256?.trim() || undefined;
    const failedRun = findUnresolvedFailureOnTree(substantive, currentTree);
    if (failedRun) {
      return withOptionalVerification(
        {
          verificationStatus: "failed",
          treeVerified: false,
          unverified: sanitizeDigestText(`最近验证未通过 (${formatObservedScriptNote(failedRun)})`),
        },
        verification,
      );
    }
    if (hasCodeChanges) {
      return resolveCodeChangeVerification({
        substantive,
        verification,
        fileMutations: input.fileMutations,
        currentTree,
        hostTree: input.hostTreeSha256?.trim() || undefined,
        hostTreeProvided: input.hostTreeSha256 !== undefined,
      });
    }
    return resolveNoCodeChangeOutcome({
      substantive,
      currentTree,
      hostTreeSha256: input.hostTreeSha256,
      verification,
    });
  }

  const hasCodeChanges = hasExecutableOrConfigChanges(input.changedFiles);
  const treePatch = hasCodeChanges ? { treeVerified: false } : {};
  const notes = (input.verificationNotes ?? []).map((n) => n.trim()).filter(Boolean);
  if (notes.length === 0) {
    return {
      verificationStatus: "unverified",
      ...treePatch,
      ...(hasCodeChanges ? { unverified: "未运行项目脚本验证" } : {}),
    };
  }
  const verification = formatVerificationDigestFromNotes(notes);
  const latestSub = notes
    .filter((note) => isSubstantiveVerificationCommand(parseNoteParts(note).cmd))
    .at(-1);
  if (!latestSub) {
    return withOptionalVerification(
      {
        verificationStatus: "unverified",
        ...treePatch,
        unverified: "仅运行了探针/版本查看命令，尚未执行实质项目验证脚本",
      },
      verification,
    );
  }
  if (!parseNoteParts(latestSub).ok) {
    return withOptionalVerification(
      {
        verificationStatus: "failed",
        ...treePatch,
        unverified: sanitizeDigestText(`最近验证未通过 (${latestSub})`),
      },
      verification,
    );
  }
  if (hasCodeChanges) {
    return withOptionalVerification(
      {
        verificationStatus: "unverified",
        treeVerified: false,
        unverified: "缺少直接脚本执行观测与工作树哈希凭证，无法确认最新工作树通过静态检查与测试",
      },
      verification,
    );
  }
  return withOptionalVerification({ verificationStatus: "passed" }, verification);
}

function resolveFailureVerificationFields(evidence?: FailureVerificationEvidenceInput) {
  if (!evidence) return {};
  const changedFiles = evidence.changedFiles?.slice(0, 32);
  const hasInputs = [
    evidence.scriptRuns?.length,
    evidence.verificationNotes?.length,
    changedFiles?.length,
    evidence.currentTreeSha256,
  ].some(Boolean);
  if (!hasInputs) {
    return { changedFiles, verification: evidence.verification };
  }
  const outcome = resolveVerificationOutcome({
    scriptRuns: evidence.scriptRuns,
    verificationNotes: evidence.verificationNotes,
    changedFiles,
    fileMutations: evidence.fileMutations,
    currentTreeSha256: evidence.currentTreeSha256,
    hostTreeSha256: evidence.hostTreeSha256,
  });
  const treeVerified = outcome.treeVerified ?? (evidence.currentTreeSha256 ? false : undefined);
  return {
    changedFiles,
    verification: evidence.verification ?? outcome.verification,
    verificationStatus: outcome.verificationStatus,
    treeVerified,
    verifiedTreeSha256: outcome.verifiedTreeSha256,
    unverified: outcome.unverified,
  };
}

function evaluateEmpiricalFollowUp(input: {
  readonly enforceEmpiricalVerification: boolean;
  readonly isHumanTurn: boolean;
  readonly isTopLevelSession: boolean;
  readonly isWorkflowNode: boolean;
  readonly hasActiveChildSubagents: boolean;
  readonly canRunProjectExec: boolean;
  readonly hasAskRequest: boolean;
  readonly receiptStatus: WorkerReceiptStatus | null | undefined;
  readonly verificationStatus?: VerificationStatus | undefined;
  readonly unverified: string | null | undefined;
  readonly changedFiles: readonly string[] | undefined;
  readonly empiricalFollowUpAttempt: number;
  readonly maxAttempts?: number;
}):
  | { readonly shouldFollowUp: false }
  | {
      readonly shouldFollowUp: true;
      readonly nextAttempt: number;
      readonly followUpPrompt: string;
      readonly carryChangedFiles: readonly string[];
    } {
  const maxAttempts = input.maxAttempts ?? 1;
  const canAdvance =
    input.enforceEmpiricalVerification &&
    !input.isHumanTurn &&
    input.isTopLevelSession &&
    !input.isWorkflowNode &&
    !input.hasActiveChildSubagents &&
    input.canRunProjectExec &&
    !input.hasAskRequest &&
    input.receiptStatus === "done";
  if (!canAdvance || input.empiricalFollowUpAttempt >= maxAttempts) {
    return { shouldFollowUp: false };
  }
  const files = [...(input.changedFiles ?? [])];
  if (input.verificationStatus === "failed") {
    return {
      shouldFollowUp: true,
      nextAttempt: input.empiricalFollowUpAttempt + 1,
      carryChangedFiles: files,
      followUpPrompt: `[系统实证收口提示] 最近一次项目验证脚本未通过（${input.unverified?.trim() || "测试/检查失败"}）。请定位并修复问题后立即再次调用 run_project_script 验证通过，切勿在未通过时直接声明完成。`,
    };
  }
  const unverifiedReason = input.unverified?.trim() ?? "";
  if (!unverifiedReason || !hasExecutableOrConfigChanges(input.changedFiles)) {
    return { shouldFollowUp: false };
  }
  const shown = files.slice(0, 8).join(", ");
  const isStalePostEdit = unverifiedReason.includes("末次写后复验");
  const followUpPrompt = isStalePostEdit
    ? `[系统实证收口提示] ${unverifiedReason}（涉及变更：${shown}）。请立即调用 run_project_script 对当前最新工作树重新运行项目测试或检查脚本，确认最终工作树验证通过后再汇报收口（除非验证报错需修复，切勿创建额外报告文件）。`
    : `[系统实证收口提示] 你已修改可执行源码或配置文件（${shown}），但尚未运行项目验证脚本。请立即调用 run_project_script 运行对应的项目测试或检查脚本确认通过后再汇报收口（除非验证报错需修复，切勿创建额外报告文件）。`;
  return {
    shouldFollowUp: true,
    nextAttempt: input.empiricalFollowUpAttempt + 1,
    carryChangedFiles: files,
    followUpPrompt,
  };
}

function computeCompletionRetryBudget(input: {
  readonly emitParentNoticeOnDelegatedEnd: boolean;
  readonly isHumanTurn: boolean;
  readonly isTopLevelSession: boolean;
  readonly isWorkflowNode: boolean;
  readonly receiptStatus: WorkerReceiptStatus;
  readonly verificationStatus?: VerificationStatus | undefined;
  readonly blocker?: string | null | undefined;
  readonly unverified?: string | null | undefined;
  readonly changedFiles?: readonly string[] | undefined;
  readonly hasProgress: boolean;
  readonly usedRetries: number;
  readonly maxRetries: number;
  readonly maxVerificationRetries?: number | undefined;
}): number {
  if (!input.emitParentNoticeOnDelegatedEnd) return 0;
  const isDelegatedTopLevel =
    !input.isHumanTurn && input.isTopLevelSession && !input.isWorkflowNode;
  const isVerificationFailure =
    input.verificationStatus === "failed" ||
    (input.receiptStatus === "error" && input.blocker === "verification_failed");
  const hasResidualUnverified =
    input.receiptStatus === "done" &&
    Boolean(input.unverified?.trim()) &&
    hasExecutableOrConfigChanges(input.changedFiles);
  if (isDelegatedTopLevel && (isVerificationFailure || hasResidualUnverified)) {
    const limit =
      input.maxVerificationRetries === undefined
        ? Math.max(0, input.maxRetries)
        : Math.min(
            MAX_VERIFICATION_RETRY_BUDGET,
            Math.max(1, Math.trunc(input.maxVerificationRetries)),
          );
    return input.usedRetries < limit ? 1 : 0;
  }
  if (
    input.usedRetries < input.maxRetries &&
    input.receiptStatus === "error" &&
    input.blocker &&
    RETRYABLE_COMPLETION_BLOCKERS.has(input.blocker)
  ) {
    return input.hasProgress ? 1 : 0;
  }
  return 0;
}

function shouldForceVerificationFailureError(input: {
  readonly hasAskRequest: boolean;
  readonly verificationStatus?: VerificationStatus | undefined;
  readonly isWorkflowNode: boolean;
  readonly agentType?: AgentType | undefined;
}): boolean {
  if (input.hasAskRequest || input.verificationStatus !== "failed") {
    return false;
  }
  return !input.isWorkflowNode && input.agentType !== "tester";
}

export const SettlementPolicy = Object.freeze({
  DEFAULT_VERIFICATION_RETRY_BUDGET,
  MAX_VERIFICATION_RETRY_BUDGET,
  isProseOnlyPath,
  hasExecutableOrConfigChanges,
  isSubstantiveVerificationCommand,
  classifyVerificationCommand,
  resolveVerificationOutcome,
  resolveFailureVerificationFields,
  evaluateEmpiricalFollowUp,
  computeCompletionRetryBudget,
  shouldForceVerificationFailureError,
});

/* -------------------------------------------------------------------------- */
/* 2. Empirical Turn Evidence Synthesis & Tree-Hash Settlement                */
/* -------------------------------------------------------------------------- */

function resolveVerificationRetryLimitFromEnv(env: {
  readonly DESK_VERIFICATION_RETRY_BUDGET?: string | undefined;
}): number {
  const parsed = parsePositiveIntEnv(env.DESK_VERIFICATION_RETRY_BUDGET);
  if (parsed === undefined) return DEFAULT_VERIFICATION_RETRY_BUDGET;
  return Math.min(MAX_VERIFICATION_RETRY_BUDGET, parsed);
}

function resolveMaxAutoRetriesFromEnv(env: {
  readonly DESK_MAX_AUTO_RETRIES?: string | undefined;
}): number {
  return parsePositiveIntEnv(env.DESK_MAX_AUTO_RETRIES) ?? DEFAULT_MAX_CALLBACK_AUTO_RETRIES;
}

function countOkToolExecutions(
  toolExecutions: readonly ToolExecutionCapture[] | undefined,
): number {
  let count = 0;
  for (const item of toolExecutions ?? []) {
    if (item.ok) count += 1;
  }
  return count;
}

function backfillScriptRunsTreeSha(
  scriptRuns: readonly ObservedScriptRun[] | undefined,
  toolExecutions: readonly ToolExecutionCapture[] | undefined,
): readonly ObservedScriptRun[] | undefined {
  if (!scriptRuns || scriptRuns.length === 0) return scriptRuns;
  const execCaptures = (toolExecutions ?? []).filter((e) => isTreeHashExecTool(e.toolName));
  if (execCaptures.length === 0) return scriptRuns;
  return scriptRuns.map((run, idx) => {
    if (run.postExecTreeSha256) return run;
    const capSha = execCaptures[idx]?.postExecTreeSha256;
    return capSha ? { ...run, postExecTreeSha256: capSha } : run;
  });
}

function parseScriptRunFromReceipt(row: ToolReceiptReplayRow): ObservedScriptRun | null {
  if (!isTreeHashExecTool(row.toolName)) return null;
  let cmd: { command: string; args?: string[] } | null = null;
  try {
    const parsed = JSON.parse(row.argsJson) as { command?: unknown; args?: unknown };
    const command = typeof parsed.command === "string" ? parsed.command.trim() : "";
    if (command) {
      const args = Array.isArray(parsed.args)
        ? parsed.args.filter((item): item is string => typeof item === "string")
        : undefined;
      cmd = args && args.length > 0 ? { command, args } : { command };
    }
  } catch {
    const fallback = row.argsSummary.trim();
    if (fallback) cmd = { command: fallback };
  }
  if (!cmd) return null;

  let exitCode: number | null = row.ok ? 0 : null;
  let timedOut = false;
  let blockedCode: string | undefined;
  let ok = row.ok;
  let postExecTreeSha256 = /^[0-9a-f]{64}$/i.test(row.fileSha256) ? row.fileSha256 : undefined;
  const trimmed = row.replayText.trim();
  if (trimmed.startsWith("{")) {
    try {
      const out = JSON.parse(trimmed) as Record<string, unknown>;
      if (typeof out.exitCode === "number") exitCode = out.exitCode;
      timedOut = out.timedOut === true;
      if (typeof out.code === "string") blockedCode = out.code;
      if (typeof out.ok === "boolean") ok = out.ok && !timedOut && !blockedCode;
      if (typeof out.postExecTreeSha256 === "string" && out.postExecTreeSha256.length > 0) {
        postExecTreeSha256 = out.postExecTreeSha256;
      }
    } catch {
      // Keep row metadata fallback when replayText is truncated.
    }
  }
  return {
    ...cmd,
    ok,
    exitCode,
    timedOut,
    ...(blockedCode ? { blockedCode } : {}),
    seq: row.seq,
    ...(postExecTreeSha256 ? { postExecTreeSha256 } : {}),
  };
}

export function prepareTurnEmpiricalEvidence(params: {
  readonly turn: SettlementTurnRef;
  readonly prepared: SettlementPreparedRef;
  readonly topic: Topic;
  readonly worker: WorkerSession;
  readonly execResult: AgentTurnExecutionResult;
  readonly effectiveAsk: EmpiricalTurnEvidence["askRequest"];
}): {
  readonly mergedEvidence: EmpiricalTurnEvidence;
  readonly workspaceCurrentManifest: Record<string, WorkspaceManifestEntry> | null;
} {
  const { turn, prepared, topic, worker, execResult, effectiveAsk } = params;
  const execRoot =
    prepared.toolSpec.plane === "data"
      ? (prepared.toolSpec.executionRootDir ?? topic.workspacePath)
      : topic.workspacePath;
  const execManifest = isBoundWorkspaceDir(execRoot) ? scanWorkspaceManifest(execRoot) : null;
  const currentTreeSha256 = execManifest ? computeManifestTreeSha256(execManifest) : null;
  const workspaceCurrentManifest = execRoot === topic.workspacePath ? execManifest : null;
  const baseManifest = prepared.internalState.baselineManifest;
  const diskDiffPaths =
    baseManifest && workspaceCurrentManifest
      ? diffManifests(baseManifest, workspaceCurrentManifest).map((f) => f.path)
      : [];
  const last = worker.lastReceipt;
  const priorUnverifiedFiles =
    turn.ownerKind === "secretary" && last?.verificationStatus === "unverified" && last.unverified
      ? (last.changedFiles ?? [])
      : [];
  const combinedEvidenceFiles = [
    ...new Set([
      ...(turn.carriedChangedFiles ?? []),
      ...priorUnverifiedFiles,
      ...execResult.evidence.changedFiles,
      ...diskDiffPaths,
    ]),
  ].slice(0, 32);

  const liveRuns = backfillScriptRunsTreeSha(
    execResult.evidence.scriptRuns,
    execResult.toolExecutions,
  );
  const shouldCarry =
    Boolean(currentTreeSha256) &&
    (Boolean(turn.empiricalFollowUpAttempt) ||
      Boolean(last && (last.status !== "done" || last.treeVerified === false)));
  const priorRuns = shouldCarry
    ? prepared.replayReceipts
        .map(parseScriptRunFromReceipt)
        .filter(
          (r): r is ObservedScriptRun => r !== null && r.postExecTreeSha256 === currentTreeSha256,
        )
    : [];
  const scriptRuns = priorRuns.length > 0 ? [...priorRuns, ...(liveRuns ?? [])] : liveRuns;

  return {
    workspaceCurrentManifest,
    mergedEvidence: {
      ...execResult.evidence,
      changedFiles: combinedEvidenceFiles,
      ...(scriptRuns ? { scriptRuns } : {}),
      currentTreeSha256,
      askRequest: effectiveAsk,
    },
  };
}

export function prepareFailureEmpiricalEvidence(params: {
  readonly store: SessionStore;
  readonly turn: SettlementTurnRef;
  readonly topic: Topic | null;
  readonly worker: WorkerSession | null;
  readonly executionRootDir: string | null;
  readonly baselineManifest: Record<string, WorkspaceManifestEntry> | null;
  readonly observedScripts: readonly string[];
  readonly askRequest: EmpiricalTurnEvidence["askRequest"];
  readonly toolExecutions?: readonly ToolExecutionCapture[] | undefined;
  readonly evidence?: EmpiricalTurnEvidence | undefined;
}): EmpiricalTurnEvidence | undefined {
  const { store, turn, topic, worker } = params;
  if (!topic || !worker) return params.evidence;
  const execRoot = params.executionRootDir ?? topic.workspacePath;
  const execManifest = isBoundWorkspaceDir(execRoot) ? scanWorkspaceManifest(execRoot) : null;
  const currentTreeSha256 = execManifest ? computeManifestTreeSha256(execManifest) : null;
  const diskDiffPaths =
    params.baselineManifest && execManifest && execRoot === topic.workspacePath
      ? diffManifests(params.baselineManifest, execManifest).map((f) => f.path)
      : [];

  const rows = store.transaction(() => store.receipts.listReplayReceipts(worker.id), "BEGIN");
  const carryUnfinished =
    Boolean(turn.empiricalFollowUpAttempt) ||
    (worker.lastReceipt !== null && worker.lastReceipt.status !== "done");
  const priorRows = carryUnfinished ? rows.filter((r) => r.runId !== turn.runId) : [];
  const currentRows = rows.filter((r) => r.runId === turn.runId);
  const extractRuns = (list: readonly ToolReceiptReplayRow[]) =>
    list.map(parseScriptRunFromReceipt).filter((r): r is ObservedScriptRun => r !== null);
  const persistedChangedPaths = [...priorRows, ...currentRows]
    .filter((r) => r.ok && isFileWriteTool(r.toolName) && r.targetPath.length > 0)
    .map((r) => r.targetPath);

  const liveRuns = backfillScriptRunsTreeSha(params.evidence?.scriptRuns, params.toolExecutions);
  const currentScriptRuns = liveRuns?.length ? liveRuns : extractRuns(currentRows);
  const priorFiles =
    worker.lastReceipt && worker.lastReceipt.status !== "done"
      ? (worker.lastReceipt.changedFiles ?? [])
      : [];
  const changedFiles = [
    ...new Set([
      ...(turn.carriedChangedFiles ?? []),
      ...priorFiles,
      ...persistedChangedPaths,
      ...(params.evidence?.changedFiles ?? []),
      ...diskDiffPaths,
    ]),
  ].slice(0, 32);
  const liveNotes = params.evidence?.verificationNotes;
  return {
    dispatchedWorkers: params.evidence?.dispatchedWorkers ?? [],
    changedFiles,
    ...(params.evidence?.fileMutations ? { fileMutations: params.evidence.fileMutations } : {}),
    verificationNotes: liveNotes?.length ? [...liveNotes] : [...params.observedScripts],
    scriptRuns: [...extractRuns(priorRows), ...currentScriptRuns],
    currentTreeSha256,
    askRequest: params.askRequest ?? params.evidence?.askRequest ?? null,
  };
}

function isWorkerProjectExecAllowed(
  topic: Topic,
  worker: WorkerSession,
  toolSpec: TurnToolBindingSpec,
): boolean {
  if (!topic.workspacePath || !topic.capabilityPackIds.includes("project_exec")) {
    return false;
  }
  if (worker.allowedPacks !== null && !worker.allowedPacks.includes("project_exec")) {
    return false;
  }
  if (toolSpec.plane === "data" && toolSpec.sandboxMode === "readonly_shared") {
    return false;
  }
  return worker.agentType !== "scout" && worker.agentType !== "reviewer";
}

function reverifyReceiptAgainstHostTreeReadOnly(
  prepared: Pick<SettlementPreparedRef, "toolSpec">,
  topic: Topic,
  receipt: WorkerReceipt,
): WorkerReceipt {
  if (receipt.treeVerified !== true) return receipt;
  const execRoot =
    prepared.toolSpec.plane === "data" && prepared.toolSpec.executionRootDir
      ? prepared.toolSpec.executionRootDir
      : topic.workspacePath;
  const hostSha = isBoundWorkspaceDir(execRoot)
    ? computeManifestTreeSha256(scanWorkspaceManifest(execRoot))
    : null;
  if (hostSha && receipt.verifiedTreeSha256 === hostSha) {
    return receipt;
  }
  const { verifiedTreeSha256: _dropSha, ...rest } = receipt;
  return workerReceiptSchema.parse({
    ...rest,
    verificationStatus: "unverified",
    treeVerified: false,
    unverified: "宿主只读复核工作树哈希不一致，当前工作树未经末次写后复验",
  });
}

export function resolveEmpiricalSettlementOutcome<
  TCompletion extends { readonly markDone: boolean; readonly enrichedReceipt: WorkerReceipt },
>(params: {
  readonly store: SessionStore;
  readonly env: {
    readonly DESK_MAX_AUTO_RETRIES?: string | undefined;
    readonly DESK_VERIFICATION_RETRY_BUDGET?: string | undefined;
  };
  readonly turn: SettlementTurnRef;
  readonly prepared: SettlementPreparedRef;
  readonly capabilities: RoleCapabilities;
  readonly topic: Topic;
  readonly worker: WorkerSession;
  readonly preparedCompletion: TCompletion | null;
  readonly finalReceipt: WorkerReceipt;
  readonly hasAskRequest: boolean;
  readonly toolExecutions: readonly ToolExecutionCapture[] | undefined;
}): {
  readonly finalReceipt: WorkerReceipt;
  readonly preparedCompletion: TCompletion | null;
  readonly followUp: ReturnType<typeof evaluateEmpiricalFollowUp>;
  readonly retryBudget: number;
} {
  const { store, env, turn, prepared, capabilities, topic, worker } = params;
  let { finalReceipt, preparedCompletion } = params;
  const reverifiedReceipt = reverifyReceiptAgainstHostTreeReadOnly(prepared, topic, finalReceipt);
  if (reverifiedReceipt !== finalReceipt) {
    finalReceipt = reverifiedReceipt;
    if (preparedCompletion) {
      preparedCompletion = {
        ...preparedCompletion,
        enrichedReceipt: finalReceipt,
      };
    }
  }

  const hasActiveChildSubagents =
    capabilities.enforceEmpiricalVerification && worker.depth < 2
      ? store.transaction(
          () =>
            store
              .listSubagentSessionsByParent(worker.id)
              .some((c) => c.workerState === "running" || Boolean(store.getActiveRunId(c.id))),
          "BEGIN",
        )
      : false;

  const followUp = evaluateEmpiricalFollowUp({
    enforceEmpiricalVerification: capabilities.enforceEmpiricalVerification,
    isHumanTurn: turn.ownerKind === "human",
    isTopLevelSession: worker.depth < 2,
    isWorkflowNode: Boolean(prepared.internalState.workflowRunId),
    hasActiveChildSubagents,
    canRunProjectExec: isWorkerProjectExecAllowed(topic, worker, prepared.toolSpec),
    hasAskRequest: params.hasAskRequest,
    receiptStatus: finalReceipt.status,
    verificationStatus: finalReceipt.verificationStatus,
    unverified: finalReceipt.unverified,
    changedFiles: finalReceipt.changedFiles,
    empiricalFollowUpAttempt: turn.empiricalFollowUpAttempt ?? 0,
  });
  if (followUp.shouldFollowUp) {
    if (preparedCompletion) {
      preparedCompletion = { ...preparedCompletion, markDone: false };
    }
    return { finalReceipt, preparedCompletion, followUp, retryBudget: 0 };
  }

  if (
    shouldForceVerificationFailureError({
      hasAskRequest: params.hasAskRequest,
      verificationStatus: finalReceipt.verificationStatus,
      isWorkflowNode: Boolean(prepared.internalState.workflowRunId),
      agentType: worker.agentType,
    })
  ) {
    const { verifiedTreeSha256: _dropSha, ...restReceipt } = finalReceipt;
    finalReceipt = workerReceiptSchema.parse({
      ...restReceipt,
      status: "error",
      treeVerified: false,
      blocker: finalReceipt.blocker ?? "verification_failed",
      unverified: finalReceipt.unverified ?? finalReceipt.verification ?? "最近验证未通过",
    });
    if (preparedCompletion) {
      preparedCompletion = {
        ...preparedCompletion,
        markDone: false,
        enrichedReceipt: finalReceipt,
      };
    }
  }

  let retryBudget = 0;
  if (capabilities.emitParentNoticeOnDelegatedEnd) {
    const { usedRetries, prevAnomalies } = store.transaction(
      () => ({
        usedRetries: store.mailbox.getAutoRetryCount(worker.id),
        prevAnomalies: store.receipts.computeSessionStats(worker.id)?.anomalies ?? [],
      }),
      "BEGIN",
    );
    const hasProgress = FailurePolicy.hasProgressForBudgetRetry({
      changedFilesCount: finalReceipt.changedFiles?.length ?? 0,
      okToolCount: countOkToolExecutions(params.toolExecutions),
      anomalies: prevAnomalies,
    });
    retryBudget = computeCompletionRetryBudget({
      emitParentNoticeOnDelegatedEnd: capabilities.emitParentNoticeOnDelegatedEnd,
      isHumanTurn: turn.ownerKind === "human",
      isTopLevelSession: worker.depth < 2,
      isWorkflowNode: Boolean(prepared.internalState.workflowRunId),
      receiptStatus: finalReceipt.status,
      verificationStatus: finalReceipt.verificationStatus,
      blocker: finalReceipt.blocker,
      unverified: finalReceipt.unverified,
      changedFiles: finalReceipt.changedFiles,
      hasProgress,
      usedRetries,
      maxRetries: resolveMaxAutoRetriesFromEnv(env),
      maxVerificationRetries: resolveVerificationRetryLimitFromEnv(env),
    });
  }

  return { finalReceipt, preparedCompletion, followUp, retryBudget };
}

function formatTodosSignature(
  todos:
    | ReadonlyArray<{
        readonly id: string;
        readonly status: string;
        readonly text: string;
      }>
    | undefined,
): string {
  if (!todos || todos.length === 0) return "";
  return todos.map((t) => `${t.id}:${t.status}:${t.text}`).join("\n");
}

export function resolveInitialUnfinishedTodosSig(
  sessionKind: string,
  clearedCompletedTodos: boolean,
  todos:
    | ReadonlyArray<{
        readonly id: string;
        readonly status: string;
        readonly text: string;
      }>
    | undefined,
): string {
  if (sessionKind !== "coworker" || clearedCompletedTodos) return "";
  return formatTodosSignature(todos);
}

export function clearUntouchedStaleTodosOnSettleInTx(params: {
  readonly store: SessionStore;
  readonly workerId: string;
  readonly sessionKind: string;
  readonly initialUnfinishedSignature: string;
  readonly askRequest: unknown;
  readonly receiptStatus: string | undefined;
  readonly inSessionFollowUp: unknown;
}): void {
  if (params.sessionKind !== "coworker" || !params.initialUnfinishedSignature) return;
  if (params.askRequest || params.receiptStatus === "waiting_user" || params.inSessionFollowUp) {
    return;
  }
  const currentTodos = params.store.tasks.get(params.workerId)?.todos;
  if (
    currentTodos &&
    currentTodos.length > 0 &&
    formatTodosSignature(currentTodos) === params.initialUnfinishedSignature
  ) {
    params.store.tasks.update([], params.workerId, { todos: [] });
  }
}

/* -------------------------------------------------------------------------- */
/* 3. Pure Ask Relay State Machine Kernel                                     */
/* -------------------------------------------------------------------------- */

type AskRelayWorkerPhase = "running" | "waiting_secretary" | "waiting_human" | "done" | "canceled";

interface ActiveAskState {
  readonly askId: number;
  readonly epoch: number;
  readonly mustAskHuman: boolean;
  readonly status: "pending_secretary" | "pending_human_settle" | "escalated_human";
}

export interface AskRelayState {
  readonly workerPhase: AskRelayWorkerPhase;
  readonly activeAsk: ActiveAskState | null;
  readonly epoch: number;
  readonly mailboxPending: boolean;
  readonly openAttention: boolean;
  readonly resumeCount: number;
  readonly lastResolution: "none" | "secretary_answer" | "human_answer" | "canceled";
}

type AskRelayEvent =
  | {
      readonly type: "worker_ask";
      readonly askId: number;
      readonly mustAskHuman: boolean;
      readonly hasSecretaryOwner: boolean;
    }
  | {
      readonly type: "secretary_answer";
      readonly askId: number;
      readonly expectedEpoch: number;
    }
  | {
      readonly type: "secretary_escalate_human";
      readonly askId: number;
      readonly expectedEpoch: number;
    }
  | {
      readonly type: "human_resolve";
      readonly askId: number;
      readonly decision: "approve" | "cancel";
    }
  | { readonly type: "worker_settle_ask" }
  | { readonly type: "worker_cancel" }
  | { readonly type: "worker_finish" };

type AskRelayTransitionResult =
  | { readonly accepted: true; readonly next: AskRelayState }
  | { readonly accepted: false; readonly reason: string; readonly next: AskRelayState };

export function createInitialAskRelayState(): AskRelayState {
  return {
    workerPhase: "running",
    activeAsk: null,
    epoch: 1,
    mailboxPending: false,
    openAttention: false,
    resumeCount: 0,
    lastResolution: "none",
  };
}

export function decideAskRoute(input: {
  mustAskHuman: boolean;
  hasSecretaryOwner: boolean;
}): "secretary_relay" | "human_attention" {
  return input.mustAskHuman || !input.hasSecretaryOwner ? "human_attention" : "secretary_relay";
}

function applyWorkerAsk(
  state: AskRelayState,
  event: Extract<AskRelayEvent, { type: "worker_ask" }>,
): AskRelayTransitionResult {
  if (state.workerPhase !== "running" || state.activeAsk !== null) {
    return { accepted: false, reason: "worker_not_running_for_ask", next: state };
  }
  const route = decideAskRoute({
    mustAskHuman: event.mustAskHuman,
    hasSecretaryOwner: event.hasSecretaryOwner,
  });
  if (route === "human_attention") {
    return {
      accepted: true,
      next: {
        ...state,
        workerPhase: "running",
        activeAsk: {
          askId: event.askId,
          epoch: state.epoch,
          mustAskHuman: event.mustAskHuman,
          status: "pending_human_settle",
        },
        mailboxPending: false,
        openAttention: false,
      },
    };
  }
  return {
    accepted: true,
    next: {
      ...state,
      workerPhase: "waiting_secretary",
      activeAsk: {
        askId: event.askId,
        epoch: state.epoch,
        mustAskHuman: false,
        status: "pending_secretary",
      },
      mailboxPending: true,
      openAttention: false,
    },
  };
}

function applySecretaryAction(
  state: AskRelayState,
  event: Extract<AskRelayEvent, { type: "secretary_answer" | "secretary_escalate_human" }>,
): AskRelayTransitionResult {
  if (
    state.workerPhase !== "waiting_secretary" ||
    state.activeAsk === null ||
    state.activeAsk.status !== "pending_secretary" ||
    state.activeAsk.askId !== event.askId ||
    state.epoch !== event.expectedEpoch
  ) {
    return { accepted: false, reason: "stale_or_invalid_secretary_action", next: state };
  }
  if (event.type === "secretary_answer") {
    return {
      accepted: true,
      next: {
        ...state,
        workerPhase: "running",
        activeAsk: null,
        mailboxPending: false,
        openAttention: false,
        resumeCount: state.resumeCount + 1,
        lastResolution: "secretary_answer",
      },
    };
  }
  return {
    accepted: true,
    next: {
      ...state,
      workerPhase: "waiting_human",
      activeAsk: { ...state.activeAsk, status: "escalated_human" },
      mailboxPending: false,
      openAttention: true,
    },
  };
}

function applyHumanResolve(
  state: AskRelayState,
  event: Extract<AskRelayEvent, { type: "human_resolve" }>,
): AskRelayTransitionResult {
  if (
    state.workerPhase !== "waiting_human" ||
    state.activeAsk === null ||
    state.activeAsk.askId !== event.askId ||
    state.activeAsk.status !== "escalated_human" ||
    state.activeAsk.epoch !== state.epoch ||
    !state.openAttention
  ) {
    return { accepted: false, reason: "invalid_human_resolve", next: state };
  }
  if (event.decision === "approve") {
    return {
      accepted: true,
      next: {
        ...state,
        workerPhase: "running",
        activeAsk: null,
        mailboxPending: false,
        openAttention: false,
        resumeCount: state.resumeCount + 1,
        lastResolution: "human_answer",
      },
    };
  }
  return {
    accepted: true,
    next: {
      ...state,
      workerPhase: "canceled",
      activeAsk: null,
      mailboxPending: false,
      openAttention: false,
      epoch: state.epoch + 1,
      lastResolution: "canceled",
    },
  };
}

export function projectLiveAskRelayState(input: {
  readonly workerId: string;
  readonly workerState: WorkerState | null;
  readonly currentEpoch: number;
  readonly openAttentionItems: readonly {
    readonly status: string;
    readonly type: AttentionItemType;
    readonly workerSessionId: string | null;
    readonly payload: unknown;
  }[];
  readonly targetRelay: {
    readonly id: number;
    readonly workerEpoch: number;
    readonly status: "pending_secretary" | "escalated_human" | "answered" | "canceled";
  };
}): AskRelayState {
  const hasBlockingAttention = input.openAttentionItems.some(
    (item) => item.workerSessionId === input.workerId && AttentionPolicy.isBlocking(item),
  );
  let workerPhase: AskRelayWorkerPhase = "canceled";
  if (input.workerState === "paused") {
    workerPhase = "canceled";
  } else if (input.workerState === "done") {
    workerPhase = "done";
  } else if (hasBlockingAttention) {
    workerPhase = "waiting_human";
  } else if (
    (input.workerState === "waiting_user" || input.workerState === "idle") &&
    input.targetRelay.status === "pending_secretary"
  ) {
    workerPhase = "waiting_secretary";
  } else if (input.workerState === "running") {
    workerPhase = "running";
  }

  const activeAsk =
    input.targetRelay.status === "pending_secretary" ||
    input.targetRelay.status === "escalated_human"
      ? {
          askId: input.targetRelay.id,
          epoch: input.targetRelay.workerEpoch,
          mustAskHuman: false,
          status: input.targetRelay.status,
        }
      : null;

  return {
    workerPhase,
    activeAsk,
    epoch: input.currentEpoch,
    mailboxPending: input.targetRelay.status === "pending_secretary",
    openAttention: hasBlockingAttention,
    resumeCount: 0,
    lastResolution: "none",
  };
}

export function transitionAskRelay(
  state: AskRelayState,
  event: AskRelayEvent,
): AskRelayTransitionResult {
  switch (event.type) {
    case "worker_ask":
      return applyWorkerAsk(state, event);
    case "secretary_answer":
    case "secretary_escalate_human":
      return applySecretaryAction(state, event);
    case "human_resolve":
      return applyHumanResolve(state, event);
    case "worker_settle_ask":
      if (
        state.workerPhase !== "running" ||
        state.activeAsk === null ||
        state.activeAsk.status !== "pending_human_settle"
      ) {
        return { accepted: false, reason: "invalid_worker_settle_ask", next: state };
      }
      return {
        accepted: true,
        next: {
          ...state,
          workerPhase: "waiting_human",
          activeAsk: { ...state.activeAsk, status: "escalated_human" },
          mailboxPending: false,
          openAttention: true,
        },
      };
    case "worker_cancel":
      if (state.workerPhase === "done" || state.workerPhase === "canceled") {
        return { accepted: false, reason: "already_terminal", next: state };
      }
      return {
        accepted: true,
        next: {
          ...state,
          workerPhase: "canceled",
          activeAsk: null,
          mailboxPending: false,
          openAttention: false,
          epoch: state.epoch + 1,
          lastResolution: "canceled",
        },
      };
    case "worker_finish":
      if (state.workerPhase !== "running" || state.activeAsk !== null) {
        return { accepted: false, reason: "cannot_finish_while_blocked", next: state };
      }
      return {
        accepted: true,
        next: { ...state, workerPhase: "done", mailboxPending: false, openAttention: false },
      };
  }
}

/* -------------------------------------------------------------------------- */
/* 4. Receipt Lineage Inspection, Session Queries & Fenced Ask Operations     */
/* -------------------------------------------------------------------------- */

type ParentNoticePayload = {
  readonly targetThreadId: string;
  readonly dedupKey: string;
  readonly update: DeskQueuedUpdate;
} | null;

type WorkflowUpstreamPredicate = (query: {
  runId: string;
  topicId: string;
  actorThreadId: string;
  ownerThreadId: string;
  actorNodeId: string | null;
}) => boolean;

const SESSION_READ_LIST_CHAR_LIMIT = 600;
const SESSION_READ_PAGE_CHAR_LIMIT = 2400;
const MAX_RECEIPT_LINEAGE_HOPS = 4;

function isWorkerReceiptLineageAllowed(
  store: SessionStore,
  isUpstreamWorkflowThread: WorkflowUpstreamPredicate | undefined,
  ownerWorker: WorkerSession | null,
  actorThreadId: string,
  actorTopicId: string | null,
): boolean {
  if (!ownerWorker || !actorTopicId || ownerWorker.topicId !== actorTopicId) return false;
  let cur: WorkerSession | null = ownerWorker;
  const visited = new Set<string>();
  for (let hop = 0; hop <= MAX_RECEIPT_LINEAGE_HOPS && cur; hop += 1) {
    if (visited.has(cur.id)) break;
    visited.add(cur.id);
    if (cur.topicId !== actorTopicId) return false;
    if (cur.id === actorThreadId) return true;
    if (cur.parentThreadId === actorThreadId) {
      const parent = store.getWorkerSession(actorThreadId);
      return Boolean(parent && parent.topicId === actorTopicId);
    }
    if (!cur.parentThreadId) break;
    cur = store.getWorkerSession(cur.parentThreadId);
  }
  const actorWorker = store.getWorkerSession(actorThreadId);
  if (!actorWorker || actorWorker.topicId !== actorTopicId) return false;
  const runId = actorWorker.workflowRunId;
  if (!runId || ownerWorker.workflowRunId !== runId || !isUpstreamWorkflowThread) return false;
  return isUpstreamWorkflowThread({
    runId,
    topicId: actorTopicId,
    actorThreadId,
    ownerThreadId: ownerWorker.id,
    actorNodeId: actorWorker.workflowNodeId,
  });
}

export function inspectReceiptForActor(
  store: SessionStore,
  isUpstreamWorkflowThread: WorkflowUpstreamPredicate | undefined,
  params: {
    actorRole: SessionKind;
    actorThreadId: string;
    actorTopicId: string | null;
    input: InspectReceiptInput;
  },
): unknown {
  const normalizedReceiptId = params.input.receiptId.trim().replace(/^#+/, "");
  const normalizedInput: InspectReceiptInput = {
    ...params.input,
    receiptId: normalizedReceiptId,
  };
  return store.transaction(() => {
    const rec = store.receipts.getById(normalizedReceiptId);
    if (!rec) return { ok: false, code: "receipt_not_found" };
    const ownerWorker = store.getWorkerSession(rec.threadId);
    if (params.actorRole !== "secretary") {
      const effectiveActorTopicId =
        params.actorTopicId ?? store.getWorkerSession(params.actorThreadId)?.topicId ?? null;
      if (
        !isWorkerReceiptLineageAllowed(
          store,
          isUpstreamWorkflowThread,
          ownerWorker,
          params.actorThreadId,
          effectiveActorTopicId,
        )
      ) {
        return { ok: false, code: "forbidden" };
      }
    }
    const topic = ownerWorker ? store.getTopic(ownerWorker.topicId) : null;
    return store.receipts.inspect(normalizedInput, topic?.workspacePath ?? null);
  }, "BEGIN");
}

export function sessionStatsOp(store: SessionStore, threadId: string): unknown {
  return store.transaction(() => {
    const stats = store.receipts.computeSessionStats(threadId);
    return stats ?? { ok: false, code: "thread_not_found" };
  }, "BEGIN");
}

export function sessionActivityOp(store: SessionStore, threadId: string, limit = 20): unknown {
  return store.transaction(() => {
    if (!store.getThreadKind(threadId)) {
      return { ok: false, code: "thread_not_found" };
    }
    return store.receipts.listActivity(threadId, limit);
  }, "BEGIN");
}

export function sessionReadOp(
  store: SessionStore,
  input: {
    threadId: string;
    limit?: number | undefined;
    messageId?: string | undefined;
    offset?: number | undefined;
  },
):
  | {
      readonly ok: true;
      readonly threadId: string;
      readonly state: string;
      readonly pendingAsks: readonly {
        readonly askId: string;
        readonly question: string;
        readonly options: readonly string[];
        readonly receiptIds: readonly string[];
        readonly recommendedIndex: number | null;
        readonly status: string;
      }[];
      readonly openAttentionCount: number;
      readonly messages: readonly {
        readonly id: string;
        readonly author: "user" | "assistant";
        readonly senderKind?: string;
        readonly text: string;
        readonly truncated: boolean;
        readonly totalLength: number;
        readonly nextOffset: number | null;
        readonly createdAt: string;
      }[];
    }
  | { ok: false; code: "thread_not_found" | "message_not_found" } {
  return store.transaction(() => {
    const kind = store.getThreadKind(input.threadId);
    if (!kind) return { ok: false, code: "thread_not_found" as const };
    const worker = kind !== "secretary" ? store.getWorkerSession(input.threadId) : null;
    const pendingRelays = store.mailbox
      .listWorkerAskRelays(input.threadId, true)
      .filter((relay) => relay.targetThreadId !== input.threadId);
    const openAttentionCount = store
      .listAttentionItems({ status: "open" })
      .filter(
        (item) => item.workerSessionId === input.threadId && AttentionPolicy.isBlocking(item),
      ).length;
    const allMsgs = store.listMessages(input.threadId);

    let items: Array<{
      readonly id: string;
      readonly author: "user" | "assistant";
      readonly text: string;
      readonly truncated: boolean;
      readonly totalLength: number;
      readonly nextOffset: number | null;
      readonly createdAt: string;
    }>;
    if (input.messageId) {
      const target = allMsgs.find((m) => m.id === input.messageId);
      if (!target) return { ok: false, code: "message_not_found" as const };
      const start = Math.max(0, Math.trunc(input.offset ?? 0));
      const slice = target.text.slice(start, start + SESSION_READ_PAGE_CHAR_LIMIT);
      const nextOffset = start + slice.length < target.text.length ? start + slice.length : null;
      items = [
        {
          id: target.id,
          author: target.author,
          text: slice,
          truncated: nextOffset !== null,
          totalLength: target.text.length,
          nextOffset,
          createdAt: target.createdAt,
        },
      ];
    } else {
      const capped = Math.min(30, Math.max(1, Math.trunc(input.limit ?? 10)));
      items = allMsgs.slice(-capped).map((m) => {
        const truncated = m.text.length > SESSION_READ_LIST_CHAR_LIMIT;
        return {
          id: m.id,
          author: m.author,
          text: truncated ? `${m.text.slice(0, SESSION_READ_LIST_CHAR_LIMIT)}…` : m.text,
          truncated,
          totalLength: m.text.length,
          nextOffset: truncated ? SESSION_READ_LIST_CHAR_LIMIT : null,
          createdAt: m.createdAt,
        };
      });
    }

    return {
      ok: true as const,
      threadId: input.threadId,
      state: worker?.workerState ?? "active",
      pendingAsks: pendingRelays.map((r) => ({
        askId: r.askId,
        question: r.question,
        options: r.options,
        receiptIds: r.receiptIds,
        recommendedIndex: r.recommendedIndex,
        status: r.status,
      })),
      openAttentionCount,
      messages: items,
    };
  }, "BEGIN");
}

export function handleWorkerAskOp(
  store: SessionStore,
  params: {
    worker: WorkerSession;
    topic: Topic;
    parentThreadId: string | null;
    fence: EpochFenceToken;
    input: WorkerAskInput;
  },
): {
  accepted: boolean;
  route: "secretary_relay" | "human_attention";
  askId?: string;
  attentionItemId?: string;
  code?: string;
} {
  const hasSecretaryOwner = Boolean(params.parentThreadId || params.worker.parentThreadId);
  const route = decideAskRoute({
    mustAskHuman: Boolean(params.input.mustAskHuman),
    hasSecretaryOwner,
  });
  const options = params.input.options ?? [];
  const recIdx = params.input.recommendedIndex;
  if (
    recIdx !== undefined &&
    (!Number.isInteger(recIdx) || recIdx < 0 || recIdx >= options.length)
  ) {
    return { accepted: false, route, code: "invalid_recommended_index" };
  }
  const askId = `ask_${randomUUID().slice(0, 8)}`;

  if (route === "human_attention") {
    const fenced = store.fencedTransaction(params.fence, () => ({
      accepted: true,
      route: "human_attention" as const,
      askId,
    }));
    return fenced.committed
      ? fenced.value
      : { accepted: false, route: "human_attention", code: "stale_epoch" };
  }

  const targetThreadId = params.parentThreadId ?? params.worker.parentThreadId ?? "secretary";
  const fenced = store.fencedTransaction(params.fence, () => {
    const workerEpoch = store.mailbox.getThreadEpoch(params.worker.id);
    store.mailbox.upsertWorkerAskRelay({
      targetThreadId,
      askId,
      workerSessionId: params.worker.id,
      topicId: params.topic.id,
      question: params.input.question,
      options,
      receiptIds: params.input.receiptIds ?? [],
      recommendedIndex: recIdx ?? null,
      workerEpoch,
      status: "pending_secretary",
    });
    return { accepted: true, route: "secretary_relay" as const, askId };
  });
  return fenced.committed
    ? fenced.value
    : { accepted: false, route: "secretary_relay", code: "stale_epoch" };
}

function buildLiveAskRelayState(
  store: SessionStore,
  worker: WorkerSession,
  target: {
    readonly id: number;
    readonly workerEpoch: number;
    readonly status: "pending_secretary" | "escalated_human" | "answered" | "canceled";
  },
): AskRelayState {
  const currentEpoch = store.mailbox.getThreadEpoch(worker.id);
  const openAttentionItems = store.listAttentionItems({
    status: "open",
    topicId: worker.topicId,
  });
  return projectLiveAskRelayState({
    workerId: worker.id,
    workerState: worker.workerState,
    currentEpoch,
    openAttentionItems,
    targetRelay: target,
  });
}

export function canResumeHumanDecisionInTx(
  store: SessionStore,
  workerId: string,
  attentionId: string,
): boolean {
  const worker = store.getWorkerSession(workerId);
  if (!worker || worker.dismissedAt) return false;
  const relays = store.mailbox.listWorkerAskRelays(workerId, false);
  const target = relays.find((relay) => relay.attentionItemId === attentionId);
  if (!target) {
    return !relays.some((r) => r.status === "pending_secretary" || r.status === "escalated_human");
  }
  if (target.topicId !== worker.topicId) return false;
  return transitionAskRelay(buildLiveAskRelayState(store, worker, target), {
    type: "human_resolve",
    askId: target.id,
    decision: "approve",
  }).accepted;
}

function resolveEscalatedRecommendedIndex(
  options: readonly string[],
  inherited: number | null,
  override: number | undefined,
): { ok: true; index: number | null; suggestedAction?: string } | { ok: false } {
  if (override === -1) return { ok: true, index: null };
  const candidate = override === undefined ? inherited : override;
  if (candidate === null) return { ok: true, index: null };
  if (!Number.isInteger(candidate) || candidate < 0 || candidate >= options.length) {
    return override === undefined ? { ok: true, index: null } : { ok: false };
  }
  const suggestedAction = options[candidate];
  return suggestedAction
    ? { ok: true, index: candidate, suggestedAction }
    : { ok: true, index: null };
}

export function handleReplyWorkerAskOp(
  store: SessionStore,
  hooks: {
    readonly emitUpdate: DeskEventBus["emitUpdate"];
    runGuarded(label: string, fn: () => Promise<unknown>): void;
    spawnDelegatedTurn(
      workerSessionId: string,
      task: string,
      ownerKind?: RunOwnerKind,
    ): Promise<void>;
  },
  params: {
    fence: EpochFenceToken;
    input: ReplyWorkerAskInput;
  },
): unknown {
  const fenced = store.fencedTransaction(params.fence, () => {
    const worker = store.getWorkerSession(params.input.workerSessionId);
    if (!worker) {
      return { ok: false as const, accepted: false, code: "worker_not_found" as const };
    }
    const openRelays = store.mailbox.listWorkerAskRelays(worker.id, true);
    const target = params.input.askId
      ? openRelays.find((r) => r.askId === params.input.askId)
      : openRelays.at(-1);
    if (target?.status !== "pending_secretary") {
      return { ok: false as const, accepted: false, code: "ask_not_found" as const };
    }

    const kernelState = buildLiveAskRelayState(store, worker, target);

    if (params.input.action === "answer") {
      const answer = params.input.answer?.trim();
      if (!answer) {
        return { ok: false as const, accepted: false, code: "missing_answer" as const };
      }
      const step = transitionAskRelay(kernelState, {
        type: "secretary_answer",
        askId: target.id,
        expectedEpoch: target.workerEpoch,
      });
      if (!step.accepted) {
        return { ok: false as const, accepted: false, code: step.reason };
      }
      store.mailbox.upsertWorkerAskRelay({
        targetThreadId: target.targetThreadId,
        askId: target.askId,
        workerSessionId: target.workerSessionId,
        topicId: target.topicId,
        question: target.question,
        options: target.options,
        receiptIds: target.receiptIds,
        recommendedIndex: target.recommendedIndex,
        workerEpoch: target.workerEpoch,
        status: "answered",
        answer,
      });
      store.updateWorkerState(worker.id, "running");
      return {
        ok: true as const,
        accepted: true,
        action: "answered" as const,
        askId: target.askId,
        workerSessionId: worker.id,
        topicId: worker.topicId,
        resumePrompt: `[秘书回复 #${target.askId}] ${answer}`,
      };
    }

    const step = transitionAskRelay(kernelState, {
      type: "secretary_escalate_human",
      askId: target.id,
      expectedEpoch: target.workerEpoch,
    });
    if (!step.accepted) {
      return { ok: false as const, accepted: false, code: step.reason };
    }
    const resolvedRec = resolveEscalatedRecommendedIndex(
      target.options,
      target.recommendedIndex,
      params.input.recommendedIndex,
    );
    if (!resolvedRec.ok) {
      return { ok: false as const, accepted: false, code: "invalid_recommended_index" as const };
    }
    const created = store.createAttentionItem({
      type: "NEED_DECISION",
      topicId: worker.topicId,
      workerSessionId: worker.id,
      payload: {
        kind: "user_decision",
        summary: `[${target.askId}] ${params.input.escalationNote ?? target.question}`,
        needs_user_input: target.question,
        ...(target.options.length > 0 ? { options: [...target.options] } : {}),
        ...(resolvedRec.suggestedAction ? { suggestedAction: resolvedRec.suggestedAction } : {}),
      },
    });
    store.mailbox.upsertWorkerAskRelay({
      targetThreadId: target.targetThreadId,
      askId: target.askId,
      workerSessionId: target.workerSessionId,
      topicId: target.topicId,
      question: target.question,
      options: target.options,
      receiptIds: target.receiptIds,
      recommendedIndex: resolvedRec.index,
      workerEpoch: target.workerEpoch,
      status: "escalated_human",
      attentionItemId: created.id,
    });
    return {
      ok: true as const,
      accepted: true,
      action: "escalated_to_human" as const,
      askId: target.askId,
      workerSessionId: worker.id,
      topicId: worker.topicId,
      attentionItemId: created.id,
    };
  });

  if (!fenced.committed) {
    return { ok: false, accepted: false, code: "stale_epoch" as const };
  }
  const res = fenced.value;
  if (!res.ok) return res;
  store.afterCommit(() => {
    if (res.action === "answered") {
      hooks.emitUpdate("worker_updated", {
        topicId: res.topicId,
        threadId: res.workerSessionId,
        workerSessionId: res.workerSessionId,
      });
      hooks.runGuarded(`resume-worker-ask-${res.workerSessionId}`, () =>
        hooks.spawnDelegatedTurn(res.workerSessionId, res.resumePrompt, "secretary"),
      );
    } else {
      hooks.emitUpdate("attention_updated", {
        topicId: res.topicId,
        workerSessionId: res.workerSessionId,
        attentionItemId: res.attentionItemId,
      });
    }
  });
  return res;
}

export function resolveTurnParentNotice(params: {
  store: SessionStore;
  threadId: string;
  settledEpoch: number;
  attentionItemId: string | null;
  prepared: {
    readonly topicId: string | null;
    readonly topicTitle: string | null;
    readonly workerName: string | null;
    readonly parentThreadId: string | null;
  };
  translated: {
    readonly askRelay?: AskRelayDescriptor | null;
    readonly humanAskEscalation?: HumanAskEscalationDescriptor | null;
  };
  fallback: ParentNoticePayload;
  nowIso: string;
}): ParentNoticePayload {
  const { store, translated, prepared } = params;
  const direct = translated.humanAskEscalation;
  if (direct && params.attentionItemId && prepared.topicId) {
    store.mailbox.upsertWorkerAskRelay({
      ...direct,
      targetThreadId: params.threadId,
      workerSessionId: params.threadId,
      topicId: prepared.topicId,
      workerEpoch: params.settledEpoch,
      receiptIds: [],
      status: "escalated_human",
      attentionItemId: params.attentionItemId,
    });
  }
  if (!translated.askRelay || !prepared.parentThreadId || !prepared.topicId) {
    return params.fallback;
  }
  store.mailbox.stampWorkerAskRelayEpoch(
    params.threadId,
    translated.askRelay.askId,
    params.settledEpoch,
  );
  return {
    targetThreadId: prepared.parentThreadId,
    dedupKey: `ask:${params.threadId}:${translated.askRelay.askId}`,
    update: {
      kind: "worker_ask",
      wakeSecretary: true,
      targetSessionId: prepared.parentThreadId,
      topicId: prepared.topicId,
      topicTitle: prepared.topicTitle ?? prepared.topicId,
      workerSessionId: params.threadId,
      workerName: prepared.workerName,
      summary: translated.askRelay.question,
      blocker: null,
      needsUserInput: translated.askRelay.question,
      decisionOptions: translated.askRelay.options,
      ...(translated.askRelay.recommendedIndex !== undefined &&
      translated.askRelay.recommendedIndex !== null
        ? { recommendedIndex: translated.askRelay.recommendedIndex }
        : {}),
      askId: translated.askRelay.askId,
      receiptIds: translated.askRelay.receiptIds,
      timestamp: params.nowIso,
    },
  };
}

export function extractAskRelayFromEvidence(
  askReq:
    | {
        route?: string;
        askId?: string;
        question: string;
        options: readonly string[];
        receiptIds: readonly string[];
        recommendedIndex?: number | null;
      }
    | null
    | undefined,
): AskRelayDescriptor | undefined {
  if (askReq?.route !== "secretary_relay" || !askReq.askId) return undefined;
  return {
    askId: askReq.askId,
    question: askReq.question,
    options: askReq.options,
    receiptIds: askReq.receiptIds,
    ...(askReq.recommendedIndex !== undefined ? { recommendedIndex: askReq.recommendedIndex } : {}),
  };
}

export function extractHumanAskEscalationFromEvidence(
  askReq:
    | {
        route?: string;
        askId?: string;
        question: string;
        options: readonly string[];
        recommendedIndex?: number | null;
      }
    | null
    | undefined,
): HumanAskEscalationDescriptor | undefined {
  if (askReq?.route !== "human_attention" || !askReq.askId) return undefined;
  return {
    askId: askReq.askId,
    question: askReq.question,
    options: askReq.options,
    ...(askReq.recommendedIndex !== undefined ? { recommendedIndex: askReq.recommendedIndex } : {}),
  };
}
