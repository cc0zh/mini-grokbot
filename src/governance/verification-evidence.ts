import type { ObservedScriptRun, VerificationStatus, WorkerReceipt } from "../contracts/index.js";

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

export function isProseOnlyPath(rawPath: string): boolean {
  const norm = rawPath.replaceAll("\\", "/").trim();
  if (!norm) return true;
  const slashIdx = norm.lastIndexOf("/");
  const base = (slashIdx >= 0 ? norm.slice(slashIdx + 1) : norm).toLowerCase();
  const dotIdx = base.lastIndexOf(".");
  if (dotIdx <= 0) return PROSE_ONLY_BASENAMES.has(base);
  return PROSE_ONLY_EXTS.has(base.slice(dotIdx));
}

export function hasExecutableOrConfigChanges(changedFiles: readonly string[] | undefined): boolean {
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

export function isSubstantiveVerificationCommand(
  command: string,
  args: readonly string[] = [],
): boolean {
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

export function resolveVerificationOutcome(input: {
  readonly scriptRuns?: readonly ObservedScriptRun[] | undefined;
  readonly verificationNotes?: readonly string[] | undefined;
  readonly changedFiles?: readonly string[] | undefined;
  readonly prior?: WorkerReceipt | null | undefined;
}): { verificationStatus: VerificationStatus; verification?: string; unverified?: string } {
  const records = input.scriptRuns?.length
    ? input.scriptRuns.map((run) => ({
        note: formatObservedScriptNote(run),
        substantive: isSubstantiveVerificationCommand(run.command, run.args),
        ok: run.ok && run.exitCode === 0 && !run.timedOut && !run.blockedCode,
      }))
    : (input.verificationNotes ?? [])
        .map((n) => n.trim())
        .filter(Boolean)
        .map((note) => {
          const split = note.lastIndexOf(": ");
          return {
            note,
            substantive: isSubstantiveVerificationCommand(split < 0 ? note : note.slice(0, split)),
            ok: split >= 0 && note.slice(split + 2).startsWith("ok"),
          };
        });
  const latest = records.findLast((r) => r.substantive);
  if (!latest) {
    if (input.prior?.verificationStatus === "failed") {
      const failure = input.prior.unverified || input.prior.verification || "最近验证未通过";
      return {
        verificationStatus: "failed",
        verification: input.prior.verification || failure,
        unverified: failure,
      };
    }
    if (records.length)
      return {
        verificationStatus: "unverified",
        verification: sanitizeDigestText(
          records
            .slice(-5)
            .map((r) => r.note)
            .join("; "),
        ),
        unverified: "仅运行了探针/版本查看命令，尚未执行实质项目验证脚本",
      };
    return {
      verificationStatus: "unverified",
      ...(hasExecutableOrConfigChanges(input.changedFiles)
        ? { unverified: "未运行项目脚本验证" }
        : {}),
    };
  }
  const lead = `${latest.ok ? "最终验证通过" : "最近验证未通过"} (${latest.note})`;
  const others = records
    .filter((r) => r !== latest)
    .slice(-4)
    .map((r) => r.note);
  const verification = sanitizeDigestText(
    others.length ? `${lead}；其他记录: ${others.join("; ")}` : latest.note,
  );
  return {
    verificationStatus: latest.ok ? "passed" : "failed",
    verification,
    ...(latest.ok ? {} : { unverified: sanitizeDigestText(lead) }),
  };
}
