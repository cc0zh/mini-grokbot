import type {
  AgentType,
  ObservedFileMutation,
  ObservedScriptRun,
  VerificationStatus,
  WorkerReceiptStatus,
} from "../contracts/index.js";

export interface VerificationOutcomeResult {
  readonly verificationStatus: VerificationStatus;
  readonly verification?: string;
  readonly unverified?: string;
  readonly treeVerified?: boolean;
  readonly verifiedTreeSha256?: string;
}

export const DEFAULT_VERIFICATION_RETRY_BUDGET = 2;
export const MAX_VERIFICATION_RETRY_BUDGET = 3;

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
const RETRYABLE_COMPLETION_BLOCKERS = new Set([
  "model_output_truncated",
  "llm_turn_budget_exceeded",
  "tool_call_budget_exceeded",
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
const VERSION_HELP_TOKENS = new Set(["-v", "--version", "version", "-h", "--help", "help"]);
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
]);
const NODE_ASSERTIVE_RE = /\b(?:assert|test|expect|require|import|throw|exitCode|exit)\b/i;

function isProseOnlyPath(rawPath: string): boolean {
  const norm = rawPath.replaceAll("\\", "/").trim();
  if (!norm) return true;
  const slashIdx = norm.lastIndexOf("/");
  const base = (slashIdx >= 0 ? norm.slice(slashIdx + 1) : norm).toLowerCase();
  const dotIdx = base.lastIndexOf(".");
  if (dotIdx <= 0) return PROSE_ONLY_BASENAMES.has(base);
  return PROSE_ONLY_EXTS.has(base.slice(dotIdx));
}

function hasExecutableOrConfigChanges(changedFiles: readonly string[] | undefined): boolean {
  if (!changedFiles || changedFiles.length === 0) return false;
  return changedFiles.some((filePath) => !isProseOnlyPath(filePath));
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
    return { base: normalizeBaseCmd(command), argv: args.map((a) => a.trim()).filter(Boolean) };
  }
  const parts = command.trim().split(/\s+/).filter(Boolean);
  return { base: normalizeBaseCmd(parts[0] ?? ""), argv: parts.slice(1) };
}

function isTrivialNodeEval(argv: readonly string[]): boolean {
  if (argv[0] !== "-e" && argv[0] !== "-p") return false;
  const body = argv.slice(1).join(" ");
  return !NODE_ASSERTIVE_RE.test(body);
}

function isSubstantiveVerificationCommand(command: string, args: readonly string[] = []): boolean {
  const { base, argv } = splitCmdAndArgs(command, args);
  if (!base || TRIVIAL_PROBE_COMMANDS.has(base)) return false;
  const nonFlag = argv.filter((a) => !a.startsWith("-"));
  if (
    argv.length > 0 &&
    argv.every((a) => VERSION_HELP_TOKENS.has(a.toLowerCase()) || a === "-V")
  ) {
    return false;
  }
  const sub = (nonFlag[0] ?? "").toLowerCase();
  if (sub === "version" || sub === "help") return false;
  if (base === "git") return Boolean(sub) && !READONLY_GIT_SUBS.has(sub);
  if (base === "npm" || base === "pnpm" || base === "yarn") {
    return Boolean(sub) && !READONLY_PM_SUBS.has(sub);
  }
  if (base === "node" && isTrivialNodeEval(argv)) return false;
  return true;
}

function formatScriptLabel(command: string, args?: readonly string[]): string {
  const joined = args && args.length > 0 ? `${command.trim()} ${args.join(" ")}` : command;
  return joined.replace(/\s+/g, " ").trim().slice(0, 60) || "script";
}

function formatObservedScriptNote(run: ObservedScriptRun): string {
  const label = formatScriptLabel(run.command, run.args);
  if (run.ok && run.exitCode === 0 && !run.timedOut && !run.blockedCode) {
    return `${label}: ok (exit 0)`;
  }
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
  if (notes.length === 1) return sanitizeDigestText(notes[0] ?? "");
  const latest = notes.at(-1) ?? "";
  const lead = latest.includes(": ok") ? `最终验证通过 (${latest})` : `最近验证未通过 (${latest})`;
  const history = notes.slice(-5, -1).join("; ");
  return sanitizeDigestText(`${lead}；前序记录: ${history}`);
}

function parseNoteParts(note: string): { cmd: string; ok: boolean } {
  const idx = note.lastIndexOf(": ");
  const cmd = idx >= 0 ? note.slice(0, idx).trim() : note.trim();
  const status = idx >= 0 ? note.slice(idx + 2).trim() : "";
  return { cmd, ok: status.startsWith("ok") };
}

function resolvePassedSubstantiveOutcome(params: {
  readonly latestSub: ObservedScriptRun;
  readonly verification: string | undefined;
  readonly fileMutations: readonly ObservedFileMutation[] | undefined;
  readonly currentTreeSha256: string | null | undefined;
}): VerificationOutcomeResult {
  const { latestSub, verification, fileMutations, currentTreeSha256 } = params;
  const verifiedTree = latestSub.postExecTreeSha256?.trim();
  const currentTree = currentTreeSha256?.trim();
  const passLabel = formatScriptLabel(latestSub.command, latestSub.args);

  if (verifiedTree && currentTree) {
    if (verifiedTree === currentTree) {
      return {
        verificationStatus: "passed",
        treeVerified: true,
        verifiedTreeSha256: verifiedTree,
        ...(verification ? { verification } : {}),
      };
    }
    return {
      verificationStatus: "unverified",
      treeVerified: false,
      verification: sanitizeDigestText(
        `写后未复验 (上次通过: ${formatObservedScriptNote(latestSub)})`,
      ),
      unverified: sanitizeDigestText(
        `验证脚本 (${passLabel}) 通过后工作树发生变更，当前工作树未经末次写后复验`,
      ),
    };
  }

  const latestSeq = latestSub.seq;
  const postWrites =
    latestSeq !== undefined
      ? (fileMutations ?? [])
          .filter((m) => m.seq > latestSeq && !isProseOnlyPath(m.path))
          .map((m) => m.path)
      : [];
  if (postWrites.length > 0) {
    const shown = [...new Set(postWrites)].slice(0, 6).join(", ");
    return {
      verificationStatus: "unverified",
      treeVerified: false,
      verification: sanitizeDigestText(
        `写后未复验 (上次通过: ${formatObservedScriptNote(latestSub)})`,
      ),
      unverified: sanitizeDigestText(
        `验证脚本 (${passLabel}) 通过后又修改了 ${shown}，当前工作树未经末次写后复验`,
      ),
    };
  }

  return {
    verificationStatus: "passed",
    ...(verifiedTree ? { treeVerified: true, verifiedTreeSha256: verifiedTree } : {}),
    ...(verification ? { verification } : {}),
  };
}

function resolveOutcomeFromScriptRuns(input: {
  readonly scriptRuns: readonly ObservedScriptRun[];
  readonly changedFiles: readonly string[] | undefined;
  readonly fileMutations?: readonly ObservedFileMutation[] | undefined;
  readonly currentTreeSha256?: string | null | undefined;
}): VerificationOutcomeResult {
  const { scriptRuns, changedFiles } = input;
  const allNotes = scriptRuns.map(formatObservedScriptNote);
  const verification = formatVerificationDigestFromNotes(allNotes);
  const substantive = scriptRuns.filter((r) => isSubstantiveVerificationCommand(r.command, r.args));
  const latestSub = substantive.at(-1);
  const hasCodeChanges = hasExecutableOrConfigChanges(changedFiles);
  if (!latestSub) {
    return {
      verificationStatus: "unverified",
      ...(hasCodeChanges ? { treeVerified: false } : {}),
      ...(verification ? { verification } : {}),
      ...(hasCodeChanges || scriptRuns.length > 0
        ? { unverified: "仅运行了探针/版本查看命令，尚未执行实质项目验证脚本" }
        : {}),
    };
  }
  if (latestSub.ok && latestSub.exitCode === 0 && !latestSub.timedOut && !latestSub.blockedCode) {
    return resolvePassedSubstantiveOutcome({
      latestSub,
      verification,
      fileMutations: input.fileMutations,
      currentTreeSha256: input.currentTreeSha256,
    });
  }
  const latestFailNote = formatObservedScriptNote(latestSub);
  return {
    verificationStatus: "failed",
    treeVerified: false,
    ...(verification ? { verification } : {}),
    unverified: sanitizeDigestText(`最近验证未通过 (${latestFailNote})`),
  };
}

function resolveVerificationOutcome(input: {
  readonly scriptRuns?: readonly ObservedScriptRun[] | undefined;
  readonly verificationNotes?: readonly string[] | undefined;
  readonly changedFiles?: readonly string[] | undefined;
  readonly fileMutations?: readonly ObservedFileMutation[] | undefined;
  readonly currentTreeSha256?: string | null | undefined;
}): VerificationOutcomeResult {
  if (input.scriptRuns && input.scriptRuns.length > 0) {
    return resolveOutcomeFromScriptRuns({
      scriptRuns: input.scriptRuns,
      changedFiles: input.changedFiles,
      fileMutations: input.fileMutations,
      currentTreeSha256: input.currentTreeSha256,
    });
  }
  const notes = (input.verificationNotes ?? []).map((n) => n.trim()).filter(Boolean);
  if (notes.length === 0) {
    const hasCodeChanges = hasExecutableOrConfigChanges(input.changedFiles);
    return {
      verificationStatus: "unverified",
      ...(hasCodeChanges ? { treeVerified: false, unverified: "未运行项目脚本验证" } : {}),
    };
  }
  const verification = formatVerificationDigestFromNotes(notes);
  const substantiveNotes = notes.filter((note) =>
    isSubstantiveVerificationCommand(parseNoteParts(note).cmd),
  );
  const latestSub = substantiveNotes.at(-1);
  if (!latestSub) {
    return {
      verificationStatus: "unverified",
      ...(verification ? { verification } : {}),
      unverified: "仅运行了探针/版本查看命令，尚未执行实质项目验证脚本",
    };
  }
  if (parseNoteParts(latestSub).ok) {
    return { verificationStatus: "passed", ...(verification ? { verification } : {}) };
  }
  return {
    verificationStatus: "failed",
    ...(verification ? { verification } : {}),
    unverified: sanitizeDigestText(`最近验证未通过 (${latestSub})`),
  };
}

function canAdvanceEmpiricalTurn(input: {
  readonly enforceEmpiricalVerification: boolean;
  readonly isHumanTurn: boolean;
  readonly isTopLevelSession: boolean;
  readonly isWorkflowNode: boolean;
  readonly hasActiveChildSubagents: boolean;
  readonly canRunProjectExec: boolean;
  readonly hasAskRequest: boolean;
  readonly receiptStatus: WorkerReceiptStatus | null | undefined;
}): boolean {
  if (!input.enforceEmpiricalVerification || input.isHumanTurn || !input.isTopLevelSession) {
    return false;
  }
  if (input.isWorkflowNode || input.hasActiveChildSubagents || !input.canRunProjectExec) {
    return false;
  }
  return !input.hasAskRequest && input.receiptStatus === "done";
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
  if (!canAdvanceEmpiricalTurn(input) || input.empiricalFollowUpAttempt >= maxAttempts) {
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

function resolveVerificationRetryLimit(input: {
  readonly maxRetries: number;
  readonly maxVerificationRetries?: number | undefined;
}): number {
  if (input.maxVerificationRetries === undefined) {
    return Math.max(0, input.maxRetries);
  }
  return Math.min(
    MAX_VERIFICATION_RETRY_BUDGET,
    Math.max(1, Math.trunc(input.maxVerificationRetries)),
  );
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
    return input.usedRetries < resolveVerificationRetryLimit(input) ? 1 : 0;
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
  if (input.isWorkflowNode || input.agentType === "tester") {
    return false;
  }
  return true;
}

export interface FailureVerificationEvidenceInput {
  readonly changedFiles?: readonly string[] | undefined;
  readonly fileMutations?: readonly ObservedFileMutation[] | undefined;
  readonly verification?: string | undefined;
  readonly verificationNotes?: readonly string[] | undefined;
  readonly scriptRuns?: readonly ObservedScriptRun[] | undefined;
  readonly currentTreeSha256?: string | null | undefined;
}

function resolveFailureVerificationFields(evidence?: FailureVerificationEvidenceInput) {
  if (!evidence) return {};
  const changedFiles = evidence.changedFiles?.slice(0, 32);
  const hasEmpiricalInputs = Boolean(
    evidence.scriptRuns?.length ||
      evidence.verificationNotes?.length ||
      changedFiles?.length ||
      evidence.currentTreeSha256,
  );
  if (!hasEmpiricalInputs) {
    return { changedFiles, verification: evidence.verification };
  }
  const outcome = resolveVerificationOutcome({
    scriptRuns: evidence.scriptRuns,
    verificationNotes: evidence.verificationNotes,
    changedFiles,
    fileMutations: evidence.fileMutations,
    currentTreeSha256: evidence.currentTreeSha256,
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

export const SettlementPolicy = Object.freeze({
  DEFAULT_VERIFICATION_RETRY_BUDGET,
  MAX_VERIFICATION_RETRY_BUDGET,
  isProseOnlyPath,
  hasExecutableOrConfigChanges,
  isSubstantiveVerificationCommand,
  resolveVerificationOutcome,
  resolveFailureVerificationFields,
  evaluateEmpiricalFollowUp,
  computeCompletionRetryBudget,
  shouldForceVerificationFailureError,
});
