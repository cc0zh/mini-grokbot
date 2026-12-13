const ZH_WORD_SEGMENTER = new Intl.Segmenter("zh", { granularity: "word" });

// Pure single-character grammatical function words (no multi-word intent shell regexes, no 2-grams).
const CJK_SINGLE_CHAR_FUNCTION_WORDS = new Set([
  "的",
  "了",
  "着",
  "过",
  "吗",
  "呢",
  "吧",
  "啊",
  "呀",
  "哦",
  "嘛",
  "么",
  "是",
  "在",
  "有",
  "和",
  "与",
  "及",
  "或",
  "而",
  "但",
  "却",
  "把",
  "被",
  "让",
  "给",
  "向",
  "从",
  "到",
  "对",
  "于",
  "为",
  "以",
  "将",
  "就",
  "都",
  "也",
  "还",
  "又",
  "再",
  "很",
  "更",
  "最",
  "这",
  "那",
  "哪",
  "谁",
  "个",
  "位",
  "条",
  "次",
  "里",
  "我",
  "你",
  "他",
  "她",
  "它",
]);

const EN_GRAMMATICAL_STOPWORDS = new Set([
  "a",
  "an",
  "the",
  "of",
  "to",
  "in",
  "on",
  "at",
  "by",
  "for",
  "is",
  "be",
  "as",
  "or",
  "and",
  "it",
]);

const CODE_IDENTIFIER_SPAN_RE = /[A-Za-z0-9]+(?:[_./:-][A-Za-z0-9]+)+|[A-Za-z][A-Za-z0-9_]*/g;
const CJK_CHAR_RE = /[\p{Script=Han}]/u;

function splitIdentifierSubwords(part: string): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  const camelAndSepSplit = part
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2")
    .split(/[^A-Za-z0-9]+/);
  for (const rawWord of camelAndSepSplit) {
    const lowerWord = rawWord.toLowerCase();
    if (lowerWord.length >= 2 && !EN_GRAMMATICAL_STOPWORDS.has(lowerWord) && !seen.has(lowerWord)) {
      seen.add(lowerWord);
      out.push(lowerWord);
    }
    const alphaNumParts = rawWord
      .replace(/([A-Za-z])([0-9])/g, "$1 $2")
      .replace(/([0-9])([A-Za-z])/g, "$1 $2")
      .split(/\s+/);
    for (const sub of alphaNumParts) {
      const lowerSub = sub.toLowerCase();
      if (lowerSub.length >= 2 && !EN_GRAMMATICAL_STOPWORDS.has(lowerSub) && !seen.has(lowerSub)) {
        seen.add(lowerSub);
        out.push(lowerSub);
      }
    }
  }
  return out;
}

function pushUnique(out: string[], seen: Set<string>, token: string): void {
  if (!token || seen.has(token)) return;
  seen.add(token);
  out.push(token);
}

function extractCodeIdentifierTokens(text: string, out: string[], seen: Set<string>): void {
  for (const match of text.matchAll(CODE_IDENTIFIER_SPAN_RE)) {
    const raw = match[0];
    if (!raw) continue;
    const normalizedCompound = raw
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "_")
      .replace(/^_+|_+$/g, "");
    if (normalizedCompound.length >= 2 && !EN_GRAMMATICAL_STOPWORDS.has(normalizedCompound)) {
      pushUnique(out, seen, normalizedCompound);
    }
    for (const seg of raw.split(/[/:.]+/)) {
      const cleanSeg = seg
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, "_")
        .replace(/^_+|_+$/g, "");
      if (cleanSeg.length >= 2 && !EN_GRAMMATICAL_STOPWORDS.has(cleanSeg)) {
        pushUnique(out, seen, cleanSeg);
      }
      for (const sub of splitIdentifierSubwords(seg)) {
        pushUnique(out, seen, sub);
      }
    }
  }
}

/**
 * Single zero-dependency ECMAScript tokenizer shared across FTS5 write indexing and BM25 query scoring:
 * - Natural language content words via built-in `Intl.Segmenter("zh", { granularity: "word" })`
 * - Code identifiers & paths split on camelCase, snake_case, kebab-case, dot/slash, and alphanumeric boundaries
 * - Filters punctuation/whitespace and pure grammatical single-char function words (zero 2-grams, zero intent-shell regexes).
 */
export function tokenizeMemoryText(text: string): string[] {
  if (!text) return [];
  const out: string[] = [];
  const seen = new Set<string>();

  for (const part of ZH_WORD_SEGMENTER.segment(text)) {
    if (!part.isWordLike) continue;
    const raw = part.segment.trim();
    if (!raw) continue;
    if (CJK_CHAR_RE.test(raw)) {
      if ([...raw].length === 1 && CJK_SINGLE_CHAR_FUNCTION_WORDS.has(raw)) continue;
      const lowered = raw.toLowerCase().replace(/[^\p{L}\p{N}_]+/gu, "");
      if (lowered) pushUnique(out, seen, lowered);
      continue;
    }
    const lowerAscii = raw.toLowerCase().replace(/[^a-z0-9_]+/g, "");
    if (lowerAscii.length >= 2 && !EN_GRAMMATICAL_STOPWORDS.has(lowerAscii)) {
      pushUnique(out, seen, lowerAscii);
    }
    for (const sub of splitIdentifierSubwords(raw)) {
      pushUnique(out, seen, sub);
    }
  }

  extractCodeIdentifierTokens(text, out, seen);
  return out;
}

export function tokenizeToFtsColumn(text: string): string {
  return tokenizeMemoryText(text).join(" ");
}

export function buildFtsMatchQuery(tokens: readonly string[]): string | null {
  const safe = tokens.map((t) => t.replace(/["\0\s]+/g, "").trim()).filter((t) => t.length > 0);
  if (safe.length === 0) return null;
  return safe.map((t) => `"${t}"`).join(" OR ");
}

export function canonicalTombstoneSeed(summary: string, detail = ""): string {
  const summaryTokens = tokenizeMemoryText(summary).sort().join(" ");
  const normalizedSummary = summary.replace(/\s+/g, " ").trim().toLowerCase();
  const seed =
    summaryTokens.length > 0 ? `${normalizedSummary}|${summaryTokens}` : normalizedSummary;
  return seed || detail.replace(/\s+/g, " ").trim().toLowerCase();
}
