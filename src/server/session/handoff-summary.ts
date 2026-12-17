import type { Message } from "../../shared/session-protocol.js";

const HARD_RULES_HEADER = "【硬规矩与长期约束（必须持续遵守）】";
const WORKSPACE_PROGRESS_HEADER = "【工作区进度锚点】";
const MODIFIED_FILES_PREFIX = "- 已改动文件：";
const UNRESOLVED_HEADER = "【未决事项（优先跟进）】";
const ROLLED_COUNT_RE = /^【已滚动归档消息】累计\s*(\d+)\s*条/;
const INLINE_CONSTRAINT_RE =
  /(?:硬性规则|硬规矩|严禁|禁止|必须|务必|绝对不|切勿|底线|约束|原则|要求[:：]|never\b|must\b|do not\b|don't\b)/i;
const MAX_HANDOFF_SUMMARY_CHARS = 2800;

function extractInlineConstraints(messages: readonly Message[]): string[] {
  const out: string[] = [];
  for (const msg of messages) {
    if (msg.author !== "user" || msg.text.trim().startsWith("<desk-updates")) continue;
    for (const rawClause of msg.text.split(/[\r\n。！？!?]+/u)) {
      const clause = rawClause.replace(/\s+/g, " ").trim();
      if (clause.length < 4 || !INLINE_CONSTRAINT_RE.test(clause)) continue;
      out.push(clause.slice(0, 120));
    }
  }
  return out;
}

function parsePrevProgressLine(line: string, pinnedFiles: string[]): void {
  if (!line.startsWith(MODIFIED_FILES_PREFIX)) return;
  for (const item of line.slice(MODIFIED_FILES_PREFIX.length).split(",")) {
    const trimmed = item.trim();
    if (trimmed) pinnedFiles.push(trimmed);
  }
}

function extractTaggedFileLines(text: string, tag: "read-files" | "modified-files"): string[] {
  const re = new RegExp(`<${tag}>([\\s\\S]*?)<\\/${tag}>`, "gi");
  const files: string[] = [];
  let match: RegExpExecArray | null = re.exec(text);
  while (match) {
    for (const raw of (match[1] ?? "").split(/\r?\n/)) {
      const cleaned = raw.replace(/^\s*[-*]\s*/, "").trim();
      if (cleaned) files.push(cleaned);
    }
    match = re.exec(text);
  }
  return files;
}

function extractPrevHandoffMeta(prevSummary: string | null): {
  pinnedRules: string[];
  pinnedFiles: string[];
  pinnedReadFiles: string[];
  prevRolledCount: number;
  narrative: string;
} {
  if (!prevSummary) {
    return {
      pinnedRules: [],
      pinnedFiles: [],
      pinnedReadFiles: [],
      prevRolledCount: 0,
      narrative: "",
    };
  }
  const pinnedReadFiles = extractTaggedFileLines(prevSummary, "read-files");
  const pinnedFiles = extractTaggedFileLines(prevSummary, "modified-files");
  const body = prevSummary
    .replace(/<read-files>[\s\S]*?<\/read-files>/gi, "")
    .replace(/<modified-files>[\s\S]*?<\/modified-files>/gi, "");
  const pinnedRules: string[] = [];
  const narrativeLines: string[] = [];
  let prevRolledCount = 0;
  let section: "none" | "rules" | "progress" = "none";
  for (const rawLine of body.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    if (line === HARD_RULES_HEADER) {
      section = "rules";
      continue;
    }
    if (line === WORKSPACE_PROGRESS_HEADER) {
      section = "progress";
      continue;
    }
    if (line.startsWith("【")) {
      section = "none";
      const rolledMatch = ROLLED_COUNT_RE.exec(line);
      if (rolledMatch) {
        prevRolledCount = Number.parseInt(rolledMatch[1] ?? "0", 10) || 0;
        continue;
      }
      if (line.startsWith("【交接原因】") || line === "【自动滚动交接摘要】") {
        continue;
      }
    }
    if (section === "rules" && line.startsWith("- ")) {
      const rule = line.slice(2).trim();
      if (rule) pinnedRules.push(rule);
      continue;
    }
    if (section === "progress" && line.startsWith("- ")) {
      parsePrevProgressLine(line, pinnedFiles);
      continue;
    }
    narrativeLines.push(line);
  }
  return {
    pinnedRules,
    pinnedFiles,
    pinnedReadFiles,
    prevRolledCount,
    narrative: narrativeLines.join(" ").replace(/\s+/g, " ").trim(),
  };
}

function buildProgressAnchorLines(
  mergedFiles: readonly string[],
  recentReceiptAnchors: readonly string[] | undefined,
): string[] {
  const lines: string[] = [];
  if (mergedFiles.length > 0) {
    lines.push(`${MODIFIED_FILES_PREFIX}${mergedFiles.join(", ")}`);
  }
  for (const anchor of (recentReceiptAnchors ?? []).slice(0, 4)) {
    lines.push(`- 最近存根：${anchor}`);
  }
  return lines.length > 0 ? [WORKSPACE_PROGRESS_HEADER, ...lines] : [];
}

function buildFileTagBlocks(
  readFiles: readonly string[],
  modifiedFiles: readonly string[],
): string[] {
  const blocks: string[] = [];
  if (readFiles.length > 0) {
    blocks.push(`<read-files>\n${readFiles.map((f) => `- ${f}`).join("\n")}\n</read-files>`);
  }
  if (modifiedFiles.length > 0) {
    blocks.push(
      `<modified-files>\n${modifiedFiles.map((f) => `- ${f}`).join("\n")}\n</modified-files>`,
    );
  }
  return blocks;
}

export function buildCompactHandoffSummary(
  messages: readonly Message[],
  prevSummary: string | null,
  reason?: string,
  anchors?: {
    openAttentions?: readonly string[];
    activeWorkers?: readonly string[];
    hardRules?: readonly string[];
    readFiles?: readonly string[];
    modifiedFiles?: readonly string[];
    recentReceiptAnchors?: readonly string[];
    rolledMessageCount?: number;
  },
): string {
  const prevMeta = extractPrevHandoffMeta(prevSummary);
  const inlineConstraints = extractInlineConstraints(messages);
  const mergedRules = [
    ...new Set([...(anchors?.hardRules ?? []), ...prevMeta.pinnedRules, ...inlineConstraints]),
  ]
    .map((rule) => rule.replace(/\s+/g, " ").trim().slice(0, 120))
    .filter(Boolean)
    .slice(0, 8);
  const mergedFiles = [...new Set([...prevMeta.pinnedFiles, ...(anchors?.modifiedFiles ?? [])])]
    .filter(Boolean)
    .slice(0, 24);
  const mergedReadFiles = [...new Set([...prevMeta.pinnedReadFiles, ...(anchors?.readFiles ?? [])])]
    .filter(Boolean)
    .slice(0, 32);
  const rolledThisTurn = messages.length;
  const totalRolled = anchors?.rolledMessageCount ?? prevMeta.prevRolledCount + rolledThisTurn;

  const recentUsers = messages
    .filter((m) => m.author === "user" && !m.text.trim().startsWith("<desk-updates"))
    .slice(-4)
    .map((m) => `- 用户诉求：${m.text.replace(/\s+/g, " ").trim().slice(0, 140)}`);
  const recentAssistants = messages
    .filter((m) => m.author === "assistant")
    .slice(-3)
    .map((m) => `- 最新进展：${m.text.replace(/\s+/g, " ").trim().slice(0, 160)}`);
  const progressLines = buildProgressAnchorLines(mergedFiles, anchors?.recentReceiptAnchors);
  const unresolvedLines = [
    ...(anchors?.openAttentions ?? []).slice(0, 5).map((item) => `- 待拍板：${item}`),
    ...(anchors?.activeWorkers ?? []).slice(0, 5).map((item) => `- 推进中：${item}`),
  ];

  const pinnedLines = [
    reason ? `【交接原因】${reason}` : "【自动滚动交接摘要】",
    ...(mergedRules.length > 0
      ? [HARD_RULES_HEADER, ...mergedRules.map((rule) => `- ${rule}`)]
      : []),
    ...progressLines,
    ...buildFileTagBlocks(mergedReadFiles, mergedFiles),
    ...(unresolvedLines.length > 0 ? [UNRESOLVED_HEADER, ...unresolvedLines] : []),
    `【已滚动归档消息】累计 ${totalRolled} 条（本轮归档 ${rolledThisTurn} 条）`,
  ];
  const tailLines = [
    ...(prevMeta.narrative ? [`前序摘要：${prevMeta.narrative.slice(0, 220)}`] : []),
    ...recentUsers,
    ...recentAssistants,
  ];

  const pinnedText = pinnedLines.join("\n");
  if (pinnedText.length >= MAX_HANDOFF_SUMMARY_CHARS) {
    return pinnedText.slice(0, MAX_HANDOFF_SUMMARY_CHARS);
  }
  const out = [...pinnedLines];
  let used = pinnedText.length;
  for (const line of tailLines) {
    const remaining = MAX_HANDOFF_SUMMARY_CHARS - used - 1;
    if (remaining <= 16) break;
    const fitted = line.length <= remaining ? line : `${line.slice(0, remaining - 1)}…`;
    out.push(fitted);
    used += 1 + fitted.length;
  }
  return out.join("\n");
}
