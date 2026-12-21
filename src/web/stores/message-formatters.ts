import type { AttentionItem } from "../../shared/attention-protocol.js";
import type { DeskTurnToolReceipt } from "../../shared/http.js";
import type { UserMessage } from "../../shared/session-protocol.js";
import { normalizeWorkspaceRelPath } from "../../shared/workspace-path.js";
import { parseMessageAttachments, stripInternalTaskJargon } from "./parsers.js";

export interface FoldedEnvelope {
  readonly id: string;
  readonly tag: "inherited-file-reads" | "upstream-workflow-handoff" | "desk-situation";
  readonly label: string;
  readonly content: string;
}

type ClassifiedUserMessage = {
  readonly text: string;
  readonly envelopes: readonly FoldedEnvelope[];
  readonly attachments: readonly string[];
} & (
  | { readonly kind: "system_notice" | "secretary_reply" | "dispatch" | "user" }
  | { readonly kind: "user_decision"; readonly badge: string }
);

type WorkspaceFileRef = {
  readonly path: string;
  readonly startLine?: number | undefined;
  readonly endLine?: number | undefined;
};

const FENCE_OPEN_RE = /^[ \t]{0,3}(`{3,}|~{3,})/;
const TABLE_SEP_LINE_RE =
  /^[ \t]*(?:>[ \t]*)*\|?(?:[ \t]*:?-{3,}:?[ \t]*\|)+[ \t]*(?::?-{3,}:?[ \t]*)?$/;
const SINGLE_COL_TABLE_SEP_RE = /^[ \t]*(?:>[ \t]*)*\|[ \t]*:?-{3,}:?[ \t]*\|[ \t]*$/;

function isTableSeparatorLine(line: string): boolean {
  return line.includes("|") && (TABLE_SEP_LINE_RE.test(line) || SINGLE_COL_TABLE_SEP_RE.test(line));
}

function findInlineCodeClose(line: string, ticks: string, contentStart: number): number {
  const tickCount = ticks.length;
  let searchPos = contentStart;
  while (searchPos < line.length) {
    const idx = line.indexOf(ticks, searchPos);
    if (idx < 0) return -1;
    const prevIsTick = idx > contentStart && line[idx - 1] === "`";
    const nextIsTick = line[idx + tickCount] === "`";
    if (!prevIsTick && !nextIsTick) return idx;
    searchPos = idx + 1;
  }
  return -1;
}

function escapePipesInInlineCode(line: string): string {
  if (!line.includes("`") || !line.includes("|")) return line;
  let out = "";
  let i = 0;
  while (i < line.length) {
    if (line[i] !== "`") {
      out += line[i];
      i += 1;
      continue;
    }
    let tickCount = 0;
    while (i + tickCount < line.length && line[i + tickCount] === "`") {
      tickCount += 1;
    }
    const ticks = "`".repeat(tickCount);
    const contentStart = i + tickCount;
    const closePos = findInlineCodeClose(line, ticks, contentStart);
    if (closePos < 0) {
      out += ticks;
      i = contentStart;
      continue;
    }
    const inner = line.slice(contentStart, closePos).replace(/(?<!\\)\|/g, "\\|");
    out += `${ticks}${inner}${ticks}`;
    i = closePos + tickCount;
  }
  return out;
}

function transformLinesOutsideFences(
  text: string,
  onOutsideLine: (line: string, index: number, lines: readonly string[], out: string[]) => void,
): string {
  const lines = text.replace(/\r\n/g, "\n").split("\n");
  const out: string[] = [];
  let fenceChar = "";
  let fenceLen = 0;
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i] ?? "";
    const fenceMatch = FENCE_OPEN_RE.exec(line);
    if (!fenceChar) {
      if (fenceMatch?.[1]) {
        fenceChar = fenceMatch[1][0] ?? "";
        fenceLen = fenceMatch[1].length;
        out.push(line);
        continue;
      }
      onOutsideLine(line, i, lines, out);
      continue;
    }
    out.push(line);
    if (
      fenceMatch?.[1] &&
      fenceMatch[1][0] === fenceChar &&
      fenceMatch[1].length >= fenceLen &&
      line.slice(fenceMatch[0].length).trim().length === 0
    ) {
      fenceChar = "";
      fenceLen = 0;
    }
  }
  return out.join("\n");
}

export function normalizeMarkdownTables(text: string): string {
  if (!text.includes("|")) return text;
  let inTable = false;
  return transformLinesOutsideFences(text, (line, i, lines, out) => {
    if (!inTable) {
      const nextLine = lines[i + 1];
      const nextIsTableSep =
        nextLine !== undefined && !FENCE_OPEN_RE.test(nextLine) && isTableSeparatorLine(nextLine);
      if (line.includes("|") && line.trim().length > 0 && nextIsTableSep) {
        const prevOut = out.at(-1);
        if (prevOut !== undefined && prevOut.trim().length > 0) {
          out.push("");
        }
        out.push(escapePipesInInlineCode(line));
        inTable = true;
        return;
      }
      out.push(line);
      return;
    }
    if (line.trim().length === 0 || !line.includes("|")) {
      inTable = false;
      out.push(line);
      return;
    }
    out.push(escapePipesInInlineCode(line));
  });
}

function formatOpeningDispatchText(raw: string): string {
  const briefMatch = /^<desk-brief\b[^>]*>([\s\S]*?)<\/desk-brief>\s*([\s\S]*)$/i.exec(raw.trim());
  if (!briefMatch) return stripInternalTaskJargon(raw);
  const briefBody = stripInternalTaskJargon(briefMatch[1] ?? "");
  const taskBody = stripInternalTaskJargon(briefMatch[2] ?? "");
  if (briefBody && taskBody) return `${briefBody}\n\n${taskBody}`;
  return taskBody || briefBody;
}

const parsePairTable = (spec: string): Readonly<Record<string, string>> =>
  Object.freeze(
    Object.fromEntries(
      spec.split("|").map((pair) => {
        const idx = pair.indexOf(":");
        return [pair.slice(0, idx), pair.slice(idx + 1)];
      }),
    ),
  );

const TOOL_GATE_CODE_LABELS = parsePairTable(
  "secretary_tool_forbidden:常驻秘书不可直接执行项目工具|worker_control_tool_forbidden:执行代理不可调用调度工具|capability_not_mounted:项目未开启该权限|cross_topic_denied:禁止跨项目访问|scope_forbidden:超出允许作用域|write_scope_forbidden:超出允许写入范围|readonly_sandbox_write_forbidden:只读沙箱禁止写入|delegated_trust_forbidden:受托模式下禁止该操作|caller_depth_forbidden:超出子代理深度限制|coworker_only_tool_forbidden:仅限驻场同事调用|duplicate_mutation_blocked:同一回合重复变更已拦截|mutation_budget_exceeded:超出单轮受托变更次数上限|agent_type_tool_forbidden:当前角色无权调用|workflow_nested_spawn_forbidden:工作流内禁止嵌套派发",
);

const KNOWN_TOOL_UI_LABELS = parsePairTable(
  "create_topic:创建新项目|dispatch_worker:派发驻场同事|dispatch_workflow:启动事务工作流|cancel_workflow:终止事务工作流|resume_workflow:续跑失败工作流|steer_worker:中场纠偏同事|stop_worker:叫停同事|dismiss_coworker:解雇归档同事|get_worker_receipt:读取同事回执|session_stats:巡检会话健康度|session_activity:巡检工具活动流|session_read:只读查看会话对话|inspect_receipt:查看存根切片|reply_worker_ask:回复或升级提问|manage_schedule:管理定时|list_topics:列出主题|memory_search:检索记忆摘要|memory_read:读取记忆正文|memory_rule_write:写入项目规则|web_search:联网搜索|web_fetch:读取网页|list_project_files:列出项目文件|read_project_file:读取项目文件|write_project_file:写入项目文件|edit_project_file:局部编辑项目文件|grep_project_files:搜索项目文件内容|find_project_files:查找项目文件|run_project_script:运行项目脚本|ask:发起提问或求助|spawn_subagent:派生子代理|activate_skill:加载技能指令|todo_write:更新任务清单",
);

const ENVELOPE_DEFS: readonly {
  readonly tag: FoldedEnvelope["tag"];
  readonly re: RegExp;
  readonly makeLabel: (body: string) => string;
}[] = [
  {
    tag: "inherited-file-reads",
    re: /<inherited-file-reads\b[^>]*>([\s\S]*?)<\/inherited-file-reads>/gi,
    makeLabel: (body) => {
      const count = (body.match(/<file\b/gi) ?? []).length;
      return count > 0 ? `已继承上游文件内容（${count} 个文件）` : "已继承上游文件内容";
    },
  },
  {
    tag: "upstream-workflow-handoff",
    re: /<upstream-workflow-handoff\b[^>]*>([\s\S]*?)<\/upstream-workflow-handoff>/gi,
    makeLabel: () => "上游交接摘要",
  },
  {
    tag: "desk-situation",
    re: /<desk-situation\b[^>]*>([\s\S]*?)<\/desk-situation>/gi,
    makeLabel: () => "当前上下文快照",
  },
];

const PROTOCOL_ID_PATTERNS: readonly RegExp[] = [
  /\[(?:ask_[a-zA-Z0-9_-]+)\][ \t]*/g,
  /#ask_[a-zA-Z0-9_-]+/g,
  /\[receipt[ \t]+#r_[a-zA-Z0-9_-]+\]/gi,
  /\([ \t]*#r_[a-zA-Z0-9_-]+[ \t]*\)/g,
  /#r_[a-zA-Z0-9_-]+/g,
];

export function stripProtocolIds(text: string): string {
  let out = text;
  for (const re of PROTOCOL_ID_PATTERNS) out = out.replace(re, "");
  out = out.replace(/\n\n【审批补充要求】/g, "\n\n补充要求：");
  return transformLinesOutsideFences(out, (line, _i, _lines, acc) => {
    acc.push(line.replace(/(?<=\S)[ \t]{2,}/g, " "));
  }).trim();
}

export function extractInternalEnvelopes(raw: string): {
  readonly mainText: string;
  readonly envelopes: readonly FoldedEnvelope[];
} {
  let mainText = raw;
  const envelopes: FoldedEnvelope[] = [];
  let seq = 0;
  for (const def of ENVELOPE_DEFS) {
    def.re.lastIndex = 0;
    mainText = mainText.replace(def.re, (_full, inner: string) => {
      seq += 1;
      const body = stripProtocolIds(inner.trim());
      if (body) {
        envelopes.push({
          id: `${def.tag}-${seq}`,
          tag: def.tag,
          label: def.makeLabel(inner),
          content: body,
        });
      }
      return "";
    });
  }
  return { mainText: mainText.replace(/\n{3,}/g, "\n\n").trim(), envelopes };
}

function formatSettlementNotice(body: string): string {
  const filesPart = /（([^）]+)）/.exec(body)?.[1]?.trim();
  return filesPart
    ? `系统提示：检测到源码或配置变更（${filesPart}），已提醒完成项目验证后再收口。`
    : "系统提示：已提醒执行项目验证后再汇报收口。";
}

const USER_DECISION_PREFIXES: readonly (readonly [RegExp, string])[] = [
  [/^【用户拍板决定】\s*/, "已确认选择"],
  [/^【审批补充要求】\s*/, "审批补充"],
  [/^【用户打回重做】\s*/, "要求修改"],
];

export function classifyUserMessage(msg: UserMessage): ClassifiedUserMessage {
  const { cleanText: withoutAttachmentTags, attachments } = parseMessageAttachments(msg.text);
  const { mainText, envelopes } = extractInternalEnvelopes(withoutAttachmentTags);
  const cleaned = stripProtocolIds(stripInternalTaskJargon(mainText));

  if (/^\[系统实证收口提示\]/.test(cleaned)) {
    return { kind: "system_notice", text: formatSettlementNotice(cleaned), envelopes, attachments };
  }
  for (const [re, badge] of USER_DECISION_PREFIXES) {
    if (re.test(cleaned)) {
      return {
        kind: "user_decision",
        badge,
        text: cleaned.replace(re, "").trim(),
        envelopes,
        attachments,
      };
    }
  }
  const secReplyMatch = /^\[秘书回复(?:\s+#ask_[a-zA-Z0-9_-]+)?\]\s*([\s\S]*)$/.exec(
    stripInternalTaskJargon(mainText),
  );
  if (secReplyMatch) {
    return {
      kind: "secretary_reply",
      text: stripProtocolIds(secReplyMatch[1] ?? ""),
      envelopes,
      attachments,
    };
  }
  const hasBrief = /^<desk-brief\b/i.test(mainText.trim());
  if (msg.senderKind !== "user" || hasBrief) {
    return {
      kind: "dispatch",
      text: stripProtocolIds(hasBrief ? formatOpeningDispatchText(mainText) : cleaned),
      envelopes,
      attachments,
    };
  }
  return { kind: "user", text: cleaned, envelopes, attachments };
}

export function formatBlockedToolAttempts(
  attempts: readonly { readonly toolName: string; readonly code: string }[],
): { readonly text: string; readonly codes: readonly string[] } {
  if (attempts.length === 0) return { text: "", codes: [] };
  const codes = [...new Set(attempts.map((a) => a.code))];
  const parts = attempts.map((a) => {
    const toolLabel = KNOWN_TOOL_UI_LABELS[a.toolName] ?? a.toolName;
    const reason = TOOL_GATE_CODE_LABELS[a.code] ?? "权限策略拦截";
    return `${toolLabel}（${reason}）`;
  });
  return { text: `已拦截越权操作：${parts.join("、")}`, codes };
}

function parseJsonObject(raw: string): Record<string, unknown> | null {
  if (!raw.trim().startsWith("{")) return null;
  try {
    const parsed = JSON.parse(raw) as unknown;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

function clipOneLine(val: string, maxLen = 72): string {
  const oneLine = val.replace(/\s+/g, " ").trim();
  return oneLine.length <= maxLen ? oneLine : `${oneLine.slice(0, maxLen - 1)}…`;
}

function readTrimmedStr(obj: Record<string, unknown>, key: string): string {
  const val = obj[key];
  return typeof val === "string" ? val.trim() : "";
}

const SPECIAL_TOOL_FORMATTERS: Readonly<Record<string, (obj: Record<string, unknown>) => string>> =
  {
    activate_skill: (obj) => {
      const name = readTrimmedStr(obj, "name");
      const resPath = readTrimmedStr(obj, "resourcePath");
      return resPath ? `${name} · ${resPath}` : name;
    },
    ask: (obj) => {
      const q = readTrimmedStr(obj, "question");
      return q ? clipOneLine(stripProtocolIds(q)) : "";
    },
    memory_read: (obj) => {
      const id = readTrimmedStr(obj, "id");
      if (id) return `记忆条目 ${id}`;
      return Array.isArray(obj.ids) && obj.ids.length > 0 ? `记忆条目 (${obj.ids.length})` : "";
    },
    web_fetch: (obj) => {
      const rawUrl = readTrimmedStr(obj, "url");
      if (!rawUrl) return "";
      try {
        const u = new URL(rawUrl);
        return clipOneLine(`${u.hostname}${u.pathname === "/" ? "" : u.pathname}`);
      } catch {
        return clipOneLine(rawUrl);
      }
    },
    spawn_subagent: (obj) => {
      const label = readTrimmedStr(obj, "name");
      const body = readTrimmedStr(obj, "brief") || readTrimmedStr(obj, "task");
      return [label, body ? clipOneLine(body, 56) : ""].filter(Boolean).join(" · ");
    },
  };

const FALLBACK_ARG_KEYS =
  "path,query,pattern,command,title,brief,instruction,summary,question,url,name,id,workerSessionId,workflowRunId".split(
    ",",
  );

export function formatToolReceiptDisplay(
  receipt: Pick<DeskTurnToolReceipt, "toolName" | "argsSummary" | "argsJson" | "targetPath">,
): { readonly label: string; readonly summary: string } {
  const label = KNOWN_TOOL_UI_LABELS[receipt.toolName] ?? receipt.toolName;
  const obj = parseJsonObject(receipt.argsJson);
  const specialFn = SPECIAL_TOOL_FORMATTERS[receipt.toolName];
  if (obj && specialFn) {
    const special = specialFn(obj);
    if (special) return { label, summary: special };
  }
  const rawSummary = receipt.argsSummary.trim();
  if (rawSummary && !rawSummary.startsWith("{")) {
    return { label, summary: clipOneLine(stripProtocolIds(rawSummary)) };
  }
  if (receipt.targetPath) return { label, summary: receipt.targetPath };
  if (obj) {
    for (const key of FALLBACK_ARG_KEYS) {
      const val = readTrimmedStr(obj, key);
      if (val) return { label, summary: clipOneLine(stripProtocolIds(val)) };
    }
  }
  return { label, summary: "" };
}

const KNOWN_EXTLESS_FILE_RE = /^(?:Dockerfile|Makefile|LICENSE|README)$/i;
const FILE_EXT_RE = /\.[a-zA-Z0-9]{1,12}$/;
const LINE_SUFFIX_RE = /^(.*?)(?:#L(\d+)(?:-L?(\d+))?|:(\d+)(?:-(\d+))?)$/;

function splitLineRangeSuffix(trimmed: string): {
  readonly pathPart: string;
  readonly startLine?: number | undefined;
  readonly endLine?: number | undefined;
} {
  const suffix = LINE_SUFFIX_RE.exec(trimmed);
  if (!suffix?.[1]) return { pathPart: trimmed };
  const s = Number(suffix[2] ?? suffix[4]);
  const rawEnd = suffix[3] || suffix[5];
  const e = rawEnd ? Number(rawEnd) : undefined;
  const startLine = Number.isInteger(s) && s > 0 ? s : undefined;
  const endLine = e !== undefined && Number.isInteger(e) && e >= (startLine ?? 1) ? e : undefined;
  return { pathPart: suffix[1], startLine, endLine };
}

function collapseRelativeSegments(pathPart: string): string | null {
  const stack: string[] = [];
  for (const seg of pathPart.replaceAll("\\", "/").split("/")) {
    if (!seg || seg === ".") continue;
    if (seg === "..") {
      if (stack.length === 0) return null;
      stack.pop();
    } else {
      stack.push(seg);
    }
  }
  if (stack.length === 0) return null;
  const base = stack[stack.length - 1] ?? "";
  if (!FILE_EXT_RE.test(base) && !KNOWN_EXTLESS_FILE_RE.test(base)) return null;
  return stack.join("/");
}

export function parseWorkspaceFileRef(raw: string): WorkspaceFileRef | null {
  const trimmed = raw.trim().replace(/^['"`]|['"`]$/g, "");
  if (!trimmed || /\s/.test(trimmed) || /[，。；：！？（）【】「」]/.test(trimmed)) return null;
  if (/^(?:[a-zA-Z]+:\/\/|mailto:|data:|\/|[a-zA-Z]:)/i.test(trimmed)) return null;

  const { pathPart, startLine, endLine } = splitLineRangeSuffix(trimmed);
  const collapsed = collapseRelativeSegments(pathPart);
  if (!collapsed) return null;
  const norm = normalizeWorkspaceRelPath(collapsed);
  if (!norm.ok) return null;
  return {
    path: norm.relPath,
    ...(startLine !== undefined ? { startLine } : {}),
    ...(endLine !== undefined ? { endLine } : {}),
  };
}

export function extractWorkspaceFilePaths(text: string): readonly string[] {
  if (!text) return [];
  const found: string[] = [];
  const seen = new Set<string>();
  const tokens =
    text.match(/`[^`\n]+`|[a-zA-Z0-9._\-\u4e00-\u9fff/\\]+(?:#L\d+(?:-L?\d+)?|:\d+(?:-\d+)?)?/g) ??
    [];
  for (const tok of tokens) {
    const parsed = parseWorkspaceFileRef(tok);
    if (!parsed || seen.has(parsed.path)) continue;
    seen.add(parsed.path);
    found.push(parsed.path);
    if (found.length >= 6) break;
  }
  return found;
}

const REC_MARKER_RE = /^(?:推荐[:：]\s*)|[（([]\s*(?:推荐|Recommended)\s*[）)\]]/gi;

export function resolveDecision(item: AttentionItem | null, stored?: string) {
  const payload = item?.payload;
  const options =
    payload && "options" in payload && Array.isArray(payload.options)
      ? payload.options.filter((opt) => typeof opt === "string" && opt.trim())
      : [];
  const recommendedIdx = resolveRecommendedDecisionIndex(
    options,
    item?.type === "NEED_DECISION" ? item.payload.suggestedAction : undefined,
  );
  const selectedOpt =
    stored && options.includes(stored) ? stored : (options[Math.max(recommendedIdx, 0)] ?? "");
  return { options, recommendedIdx, selectedOpt };
}

export function resolveRecommendedDecisionIndex(
  options: readonly string[],
  suggestedAction?: unknown,
): number {
  if (options.length === 0) return -1;
  if (typeof suggestedAction === "string" && suggestedAction.trim()) {
    const hint = suggestedAction.trim().toLowerCase();
    const exactMatched = options.findIndex((opt) => opt.trim().toLowerCase() === hint);
    if (exactMatched >= 0) return exactMatched;
    const fuzzyMatched = options.findIndex((opt) => {
      const low = opt.trim().toLowerCase();
      return low.includes(hint) || hint.includes(low);
    });
    if (fuzzyMatched >= 0) return fuzzyMatched;
  }
  return options.findIndex((opt) =>
    /(?:^推荐[:：]|[（([]\s*(?:推荐|Recommended)\s*[）)\]])/i.test(opt.trim()),
  );
}

export function stripRedundantRecommendedTag(text: string): string {
  const cleaned = text.replace(REC_MARKER_RE, "").trim();
  return cleaned || text.trim();
}
