import type { ObservedFileMutation, ObservedScriptRun } from "../contracts/receipt-schemas.js";
import type { VerificationStatus } from "../contracts/session-state.js";

export interface VerificationOutcomeResult {
  readonly verificationStatus: VerificationStatus;
  readonly verification?: string;
  readonly unverified?: string;
  readonly treeVerified?: boolean;
  readonly verifiedTreeSha256?: string;
}

export interface FailureVerificationEvidenceInput {
  readonly changedFiles?: readonly string[] | undefined;
  readonly fileMutations?: readonly ObservedFileMutation[] | undefined;
  readonly verification?: string | undefined;
  readonly verificationNotes?: readonly string[] | undefined;
  readonly scriptRuns?: readonly ObservedScriptRun[] | undefined;
  readonly currentTreeSha256?: string | null | undefined;
  readonly hostTreeSha256?: string | null | undefined;
}

export interface VerificationCommandClassification {
  readonly isSubstantive: boolean;
  readonly satisfiesStaticCheck: boolean;
  readonly satisfiesTypecheck: boolean;
  readonly satisfiesLintOrArch: boolean;
  readonly satisfiesTests: boolean;
}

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

export function isProseOnlyPath(rawPath: string): boolean {
  const norm = rawPath.replaceAll("\\", "/").trim();
  if (!norm) return true;
  const slashIdx = norm.lastIndexOf("/");
  const base = (slashIdx >= 0 ? norm.slice(slashIdx + 1) : norm).toLowerCase();
  const dotIdx = base.lastIndexOf(".");
  return dotIdx <= 0 ? PROSE_ONLY_BASENAMES.has(base) : PROSE_ONLY_EXTS.has(base.slice(dotIdx));
}

export function hasExecutableOrConfigChanges(changedFiles: readonly string[] | undefined): boolean {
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

export function isSubstantiveVerificationCommand(
  command: string,
  args: readonly string[] = [],
): boolean {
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

export function classifyVerificationCommand(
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

function isStaticClass(cls: VerificationCommandClassification): boolean {
  return cls.satisfiesStaticCheck || cls.satisfiesTypecheck || cls.satisfiesLintOrArch;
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
    if (isStaticClass(cls)) lastStaticFail = failed;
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

function resolveOutcomeFromScriptRuns(input: {
  readonly scriptRuns: readonly ObservedScriptRun[];
  readonly changedFiles: readonly string[] | undefined;
  readonly fileMutations?: readonly ObservedFileMutation[] | undefined;
  readonly currentTreeSha256?: string | null | undefined;
  readonly hostTreeSha256?: string | null | undefined;
}): VerificationOutcomeResult {
  const { scriptRuns, changedFiles } = input;
  const verification = formatVerificationDigestFromNotes(scriptRuns.map(formatObservedScriptNote));
  const substantive = scriptRuns.filter((r) => isSubstantiveVerificationCommand(r.command, r.args));
  const hasCodeChanges = hasExecutableOrConfigChanges(changedFiles);
  if (substantive.length === 0) {
    const needReason = hasCodeChanges || scriptRuns.length > 0;
    return withOptionalVerification(
      {
        verificationStatus: "unverified",
        ...(hasCodeChanges ? { treeVerified: false } : {}),
        ...(needReason
          ? {
              unverified: "仅运行了探针/版本查看命令，尚未执行实质项目验证脚本",
            }
          : {}),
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

export function resolveVerificationOutcome(input: {
  readonly scriptRuns?: readonly ObservedScriptRun[] | undefined;
  readonly verificationNotes?: readonly string[] | undefined;
  readonly changedFiles?: readonly string[] | undefined;
  readonly fileMutations?: readonly ObservedFileMutation[] | undefined;
  readonly currentTreeSha256?: string | null | undefined;
  readonly hostTreeSha256?: string | null | undefined;
}): VerificationOutcomeResult {
  if (input.scriptRuns && input.scriptRuns.length > 0) {
    return resolveOutcomeFromScriptRuns({
      scriptRuns: input.scriptRuns,
      changedFiles: input.changedFiles,
      fileMutations: input.fileMutations,
      currentTreeSha256: input.currentTreeSha256,
      hostTreeSha256: input.hostTreeSha256,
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

export function resolveFailureVerificationFields(evidence?: FailureVerificationEvidenceInput) {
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
