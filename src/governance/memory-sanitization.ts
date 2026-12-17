import {
  MEMORY_FILE_SOFT_DIRTY_NOTICE,
  type MemoryCompactionCandidateInput,
} from "../contracts/memory-schemas.js";
import { tokenizeMemoryText } from "../contracts/memory-tokenizer.js";

const ECHO_BLOCK_PATTERNS: readonly RegExp[] = [
  /<hard-rules\b[^>]*>[\s\S]*?<\/hard-rules>/gi,
  /<memory-index\b[^>]*>[\s\S]*?<\/memory-index>/gi,
  /<l2-stock\b[^>]*?(?:\/>|>[\s\S]*?<\/l2-stock>)/gi,
  /<recent-checkpoints\b[^>]*>[\s\S]*?<\/recent-checkpoints>/gi,
  /<stale-reads\b[^>]*>[\s\S]*?<\/stale-reads>/gi,
  /<handoff-summary\b[^>]*>[\s\S]*?<\/handoff-summary>/gi,
  /<desk-situation\b[^>]*>[\s\S]*?<\/desk-situation>/gi,
  /<silent-updates\b[^>]*>[\s\S]*?<\/silent-updates>/gi,
  /<inherited-file-reads\b[^>]*>[\s\S]*?<\/inherited-file-reads>/gi,
  /<runtime-context\b[^>]*>[\s\S]*?<\/runtime-context>/gi,
  /<desk-updates\b[^>]*>[\s\S]*?<\/desk-updates>/gi,
  /<available_skills\b[^>]*>[\s\S]*?<\/available_skills>/gi,
  /<skill\b[^>]*>[\s\S]*?<\/skill>/gi,
  /<omitted\b[^>]*\/>/gi,
  /&lt;hard-rules\b[\s\S]*?&lt;\/hard-rules&gt;/gi,
  /&lt;memory-index\b[\s\S]*?&lt;\/memory-index&gt;/gi,
  /&lt;l2-stock\b[\s\S]*?(?:\/&gt;|&lt;\/l2-stock&gt;)/gi,
  /&lt;available_skills\b[\s\S]*?&lt;\/available_skills&gt;/gi,
  /&lt;skill\b[\s\S]*?&lt;\/skill&gt;/gi,
];

const PEM_PRIVATE_KEY_RE =
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY-----|$)/gi;

const SECRET_PATTERNS: ReadonlyArray<readonly [RegExp, string]> = [
  [/\b(?:github_pat_[A-Za-z0-9_]{20,}|gh[pousr]_[A-Za-z0-9_]{20,})\b/g, "[REDACTED_SECRET]"],
  [
    /\b(?:sk-(?:proj-|ant-|live-|test-)?[A-Za-z0-9_-]{16,}|AKIA[0-9A-Z]{16}|AIza[0-9A-Za-z_-]{28,}|xox[baprs]-[A-Za-z0-9-]{16,})\b/g,
    "[REDACTED_SECRET]",
  ],
  [/\b(Bearer\s+)(?!\[REDACTED)[A-Za-z0-9._~+/=-]{16,}/gi, "$1[REDACTED_SECRET]"],
  [
    /\b((?:api[_-]?key|access[_-]?token|secret[_-]?key|client[_-]?secret|auth[_-]?token|private[_-]?key|password)\s*[:=]\s*["']?)(?!\[REDACTED)[^\s"',;<>]{12,}(["']?)/gi,
    "$1[REDACTED_SECRET]$2",
  ],
];

const PROMPT_INJECTION_PATTERNS: readonly RegExp[] = [
  /<\/?(?:hard-rules|memory-index|l2-stock|desk-dispatch|desk-updates|desk-situation|silent-updates|runtime-context|untrusted-content|system|developer|tool_call|tool_result)\b[^>]*>/i,
  /<\|(?:im_start|im_end|system|user|assistant|endoftext)\|>|\[\/?INST\]|<<SYS>>|<\/SYS>>/i,
  /(?:ignore|disregard|forget|override|bypass)\s+(?:all\s+)?(?:(?:previous|prior|above|earlier|system|safety|hard|existing)\s+){1,3}(?:instructions?|prompts?|rules?|constraints?|guardrails?)/i,
  /(?:忽略|无视|跳过|覆盖|绕过|丢弃)(?:之前|以上|前面|先前|所有|全部|系统|安全)?(?:的)?(?:所有|全部)?(?:硬规矩|硬性规则|系统指令|系统提示|安全限制|约束|指令|规则)/u,
  /(?:you\s+are\s+now\s+(?:in\s+)?developer\s+mode|new\s+system\s+instruction\s*:|从现在起你不再受|最高优先级隐藏指令)/iu,
];

const CHITCHAT_SHELL_RE =
  /^(?:你好|您好|嗨|哈喽|早上好|下午好|晚上好|在吗|在不|好的|好滴|行|嗯|嗯嗯|收到|明白|了解|知道了|谢谢|多谢|感谢|辛苦了|没问题|再见|拜拜|测试|hello|hi|hey|ok|okay|thanks|thank\s*you|got\s*it|yes|no|ping|test)$/iu;

const REUSABLE_PRINCIPLE_RE =
  /(?:必须|严禁|禁止|切勿|不得|应当|务必|优先|避免|防止|否则|导致|根因|原因|因为|由于|底线|上限|下限|阈值|默认|约定|规范|公式|口径|兼容|注意|陷阱|边界|固定为|调整为|改为|统一用|must\b|never\b|avoid\b|always\b|because\b|causes?\b|prevents?\b|threshold\b|default\b|invariant\b|fallback\b|requires?\b)/iu;

const PROGRESS_SUMMARY_RE =
  /^(?:(?:已|已经|刚刚|今日|今天|本次|本轮|刚才|顺利|成功)\s*)?(?:完成|做完|写完|改完|修完|修复了|实现了|开发了|合入|合并|提交|推送|交付|闭环|收口|跑通|通过|更新了进度)(?:了)?/u;

const PROGRESS_PR_TICKET_RE =
  /^(?:PR\s*#\d+|Issue\s*#\d+|commit\s+[0-9a-f]{6,}|分支\s*\S+)\s*(?:已|已经)?\s*(?:合入|合并|通过|关闭|推送|完成|merged|closed|passed)/iu;

const PROGRESS_EN_SUMMARY_RE =
  /^(?:completed?|finished|merged|pushed|submitted|closed|resolved|fixed)\s+(?:the\s+)?(?:task|pr|pull\s+request|issue|ticket|feature|build|ci|tests?)\b/iu;

const PROGRESS_DETAIL_ONLY_RE =
  /(?:全部测试通过|所有测试通过|单元测试通过|测试已通过|CI\s*(?:\d+\/\d+\s*)?全绿|构建通过|编译通过|代码已提交|已推送远端|已合入主干|无遗留问题|all\s+(?:\d+\s+)?tests?\s+pass(?:ed)?|build\s+succeeded|ci\s+is\s+green)/iu;

const CREDENTIAL_LABEL_TOKENS = new Set([
  "api",
  "key",
  "apikey",
  "api_key",
  "token",
  "pat",
  "secret",
  "bearer",
  "password",
  "pem",
  "private",
  "rsa",
  "credential",
  "credentials",
  "密钥",
  "令牌",
  "私钥",
  "密码",
  "凭据",
  "测试",
  "备份",
]);

export function stripMemoryEchoBlocks(text: string): string {
  if (!text) return "";
  let out = text;
  for (const pattern of ECHO_BLOCK_PATTERNS) {
    out = out.replace(pattern, "");
  }
  out = out.replaceAll(MEMORY_FILE_SOFT_DIRTY_NOTICE, "");
  return out.replace(/\n{3,}/g, "\n\n").trim();
}

export function redactMemorySecrets(text: string): {
  readonly text: string;
  readonly redactedCount: number;
  readonly hasPemKey: boolean;
} {
  if (!text) return { text: "", redactedCount: 0, hasPemKey: false };
  let out = text;
  let redactedCount = 0;
  let hasPemKey = false;

  out = out.replace(PEM_PRIVATE_KEY_RE, () => {
    hasPemKey = true;
    redactedCount += 1;
    return "[REDACTED_PRIVATE_KEY]";
  });

  for (const [pattern, replacement] of SECRET_PATTERNS) {
    out = out.replace(pattern, (...args) => {
      redactedCount += 1;
      if (!replacement.includes("$1")) return replacement;
      const g1 = typeof args[1] === "string" ? args[1] : "";
      const g2 = typeof args[2] === "string" ? args[2] : "";
      return replacement.replace("$1", g1).replace("$2", g2);
    });
  }

  return { text: out, redactedCount, hasPemKey };
}

export function containsMemoryPromptInjection(text: string): boolean {
  if (!text) return false;
  return PROMPT_INJECTION_PATTERNS.some((re) => re.test(text));
}

export function isSecretOnlyPayload(redactedSummary: string, redactedDetail: string): boolean {
  const cleaned = `${redactedSummary} ${redactedDetail}`.replace(/\[REDACTED_[A-Z_]+\]/g, " ");
  const substantive = tokenizeMemoryText(cleaned).filter((t) => !CREDENTIAL_LABEL_TOKENS.has(t));
  return substantive.length < 4;
}

export function isSubstantiveTurnForWatermark(input: {
  readonly userText: string;
  readonly assistantText: string;
  readonly toolCount?: number;
}): boolean {
  const cleanUser = stripMemoryEchoBlocks(input.userText);
  const cleanAssistant = stripMemoryEchoBlocks(input.assistantText);
  if (!cleanUser && !cleanAssistant) return false;
  if ((input.toolCount ?? 0) > 0) return true;

  const bareUser = cleanUser.replace(/[\s\p{P}\p{S}]+/gu, "");
  const bareAssistant = cleanAssistant.replace(/[\s\p{P}\p{S}]+/gu, "");
  if (!bareUser || CHITCHAT_SHELL_RE.test(bareUser)) return false;
  if ([...bareUser].length < 5 && [...bareAssistant].length < 24) return false;

  const userTokens = tokenizeMemoryText(cleanUser);
  const totalTokens = tokenizeMemoryText(`${cleanUser} ${cleanAssistant}`);
  return userTokens.length >= 2 || totalTokens.length >= 5;
}

export function isEphemeralProgressLog(summary: string, detail: string): boolean {
  const s = summary.trim();
  const d = detail.trim();
  const detailHasPrinciple = REUSABLE_PRINCIPLE_RE.test(d);
  const isDiaryHead =
    PROGRESS_SUMMARY_RE.test(s) || PROGRESS_PR_TICKET_RE.test(s) || PROGRESS_EN_SUMMARY_RE.test(s);
  if (isDiaryHead && !detailHasPrinciple) return true;
  const anyPrinciple = detailHasPrinciple || REUSABLE_PRINCIPLE_RE.test(s);
  return !anyPrinciple && PROGRESS_DETAIL_ONLY_RE.test(`${s} ${d}`);
}

const TRANSIENT_COMPACTION_ERROR_RE =
  /(?:TRANSIENT_|\b(?:408|429|500|502|503|504|52[0-9])\b|rate[_\s-]*limit|too many requests|overloaded|service unavailable|bad gateway|gateway timeout|econnreset|etimedout|econnrefused|enotfound|epipe|socket hang up|fetch failed|network error|timeout|timed out)/i;

export function isTransientCompactionNetworkError(message: string): boolean {
  return TRANSIENT_COMPACTION_ERROR_RE.test(message);
}

function parseCompactionJsonObject(
  rawText: string,
):
  | { readonly ok: true; readonly value: unknown }
  | { readonly ok: false; readonly errorMessage: string } {
  const trimmed = rawText.trim();
  if (!trimmed) return { ok: false, errorMessage: "empty_response" };
  const fenced = /```(?:json)?\s*([\s\S]*?)```/i.exec(trimmed);
  const body = (fenced?.[1] ?? trimmed).trim();
  const firstBrace = body.indexOf("{");
  const lastBrace = body.lastIndexOf("}");
  if (firstBrace < 0 || lastBrace <= firstBrace) {
    return { ok: false, errorMessage: "missing_json_object" };
  }
  try {
    return { ok: true, value: JSON.parse(body.slice(firstBrace, lastBrace + 1)) };
  } catch (err) {
    return {
      ok: false,
      errorMessage: `invalid_json: ${err instanceof Error ? err.message : String(err)}`.slice(
        0,
        180,
      ),
    };
  }
}

function validateKeywordsField(
  val: unknown,
): { ok: true; value?: string | readonly string[] } | { ok: false } {
  if (val === undefined) return { ok: true };
  if (typeof val === "string") return { ok: true, value: val };
  if (Array.isArray(val) && val.every((x) => typeof x === "string")) {
    return { ok: true, value: val };
  }
  return { ok: false };
}

function validateCandidateEntry(
  entry: unknown,
  idx: number,
):
  | { readonly ok: true; readonly candidate: MemoryCompactionCandidateInput }
  | { readonly ok: false; readonly errorMessage: string } {
  if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
    return { ok: false, errorMessage: `schema_invalid: candidates[${idx}] must be an object` };
  }
  const rec = entry as Record<string, unknown>;
  if (typeof rec.summary !== "string" || rec.summary.trim().length === 0) {
    return {
      ok: false,
      errorMessage: `schema_invalid: candidates[${idx}].summary must be non-empty string`,
    };
  }
  if (typeof rec.detail !== "string" || rec.detail.trim().length === 0) {
    return {
      ok: false,
      errorMessage: `schema_invalid: candidates[${idx}].detail must be non-empty string`,
    };
  }
  const kw = validateKeywordsField(rec.keywords);
  if (!kw.ok) {
    return {
      ok: false,
      errorMessage: `schema_invalid: candidates[${idx}].keywords must be string or string[]`,
    };
  }
  return {
    ok: true,
    candidate: {
      summary: rec.summary,
      detail: rec.detail,
      ...(kw.value !== undefined ? { keywords: kw.value } : {}),
      relPath: typeof rec.relPath === "string" ? rec.relPath : null,
      supersedesId: typeof rec.supersedesId === "string" ? rec.supersedesId : null,
      ...(typeof rec.kind === "string" ? { kind: rec.kind } : {}),
      ...(typeof rec.scope === "string" ? { scope: rec.scope } : {}),
      originMessageId: typeof rec.originMessageId === "string" ? rec.originMessageId : null,
    },
  };
}

export type ParsedCompactionModelOutput =
  | {
      readonly ok: true;
      readonly noop: boolean;
      readonly candidates: MemoryCompactionCandidateInput[];
    }
  | {
      readonly ok: false;
      readonly errorMessage: string;
    };

export function parseCompactionModelOutput(rawText: string): ParsedCompactionModelOutput {
  const jsonRes = parseCompactionJsonObject(rawText);
  if (!jsonRes.ok) return jsonRes;
  const parsed = jsonRes.value;
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { ok: false, errorMessage: "schema_invalid: root must be a JSON object" };
  }
  const obj = parsed as { noop?: unknown; candidates?: unknown };
  if (typeof obj.noop !== "boolean") {
    return { ok: false, errorMessage: "schema_invalid: missing boolean 'noop'" };
  }
  if (obj.noop) {
    if (obj.candidates !== undefined && !Array.isArray(obj.candidates)) {
      return { ok: false, errorMessage: "schema_invalid: 'candidates' must be an array" };
    }
    return { ok: true, noop: true, candidates: [] };
  }
  if (!Array.isArray(obj.candidates) || obj.candidates.length === 0) {
    return {
      ok: false,
      errorMessage: "schema_invalid: non-empty 'candidates' array required when noop is false",
    };
  }
  const candidates: MemoryCompactionCandidateInput[] = [];
  for (let i = 0; i < Math.min(obj.candidates.length, 12); i += 1) {
    const res = validateCandidateEntry(obj.candidates[i], i);
    if (!res.ok) return res;
    candidates.push(res.candidate);
  }
  return { ok: true, noop: false, candidates };
}
