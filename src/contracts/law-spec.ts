export type LawFamily =
  | "forbid_pattern"
  | "forbid_path_write"
  | "forbid_shell_cmd"
  | "require_csv_columns"
  | "max_chars";

export interface LawSpec {
  family: LawFamily;
  scope: string;
  pattern: string;
  reason: string;
  maxChars?: number;
}

export function normalizeLawPath(rawPath: string): string {
  return rawPath.replaceAll("\\", "/").replace(/^\.\//, "").replace(/\/+/g, "/").trim();
}

export function canonicalLawKey(spec: Pick<LawSpec, "family" | "scope" | "pattern">): string {
  const scope = normalizeLawPath(spec.scope || "*");
  const pattern = spec.pattern.trim().toLowerCase();
  return `${spec.family}::${scope}::${pattern}`;
}

export function encodeLawRule(spec: LawSpec): { summary: string; detail: string } {
  const norm: LawSpec = {
    family: spec.family,
    scope: normalizeLawPath(spec.scope || "*"),
    pattern: spec.pattern.trim(),
    reason: spec.reason.trim().slice(0, 120) || "Compiled LawGate invariant",
    ...(spec.maxChars !== undefined ? { maxChars: spec.maxChars } : {}),
  };
  const tag = `[LAW:${norm.family}:${norm.scope}] ${norm.reason}`;
  return {
    summary: tag.slice(0, 118),
    detail: JSON.stringify(norm),
  };
}

export function compileLawsFromNote(input: {
  note: string;
  touchedFiles?: readonly string[];
}): LawSpec[] {
  const text = input.note.trim();
  if (!text) return [];
  const specs: LawSpec[] = [];
  const touched = (input.touchedFiles ?? []).map(normalizeLawPath);
  const inferScope = (fallback = "*") => {
    if (touched.some((p) => p.startsWith("resume/"))) return "resume/*.md";
    if (touched.some((p) => p.startsWith("jd/"))) return "jd/**";
    if (touched.some((p) => p.endsWith("tracker.csv"))) return "tracker.csv";
    if (touched.length === 1 && touched[0]) return touched[0];
    return fallback;
  };

  if (/禁止占位符|不能.*(?:TBD|TODO|待补充)|占位符/iu.test(text)) {
    specs.push({
      family: "forbid_pattern",
      scope: inferScope("resume/*.md"),
      pattern: "TBD|TODO|\\[待补充\\]|\\[Insert\\b",
      reason: "禁止写入 TBD/TODO/待补充 占位符",
    });
  }
  if (/禁止空话|不能.*(?:熟练掌握|精通各种)|虚词/iu.test(text)) {
    specs.push({
      family: "forbid_pattern",
      scope: inferScope("resume/*.md"),
      pattern: "熟练掌握|精通各种",
      reason: "禁止使用空洞自评词汇",
    });
  }
  if (/只读|不可修改|别改\s*jd|保护\s*jd|误改/iu.test(text)) {
    specs.push({
      family: "forbid_path_write",
      scope: touched.find((p) => p.startsWith("jd/")) ? "jd/**" : inferScope("jd/**"),
      pattern: "readonly_source",
      reason: "禁止覆盖原始只读输入文件",
    });
  }
  if (/危险命令|禁止\s*rm|删库/iu.test(text)) {
    specs.push({
      family: "forbid_shell_cmd",
      scope: "*",
      pattern: "rm\\s+-rf|del\\s+/s|format\\s+",
      reason: "禁止执行破坏性 Shell 命令",
    });
  }
  const csvMatch = text.match(/必须包含列[:：\s]*([a-zA-Z0-9_,\u4e00-\u9fa5]+)/u);
  if (csvMatch?.[1]) {
    specs.push({
      family: "require_csv_columns",
      scope: inferScope("tracker.csv"),
      pattern: csvMatch[1].trim(),
      reason: `CSV 表头必须保留列: ${csvMatch[1].trim()}`,
    });
  }
  const maxMatch = text.match(/不超过\s*(\d+)\s*字/u);
  if (maxMatch?.[1]) {
    const limit = Number.parseInt(maxMatch[1], 10);
    if (Number.isFinite(limit) && limit > 0) {
      specs.push({
        family: "max_chars",
        scope: inferScope("*"),
        pattern: `max:${limit}`,
        maxChars: limit,
        reason: `输出正文不得超过 ${limit} 字`,
      });
    }
  }
  const forbidQuoted = text.match(/禁止(?:使用|包含|出现)[“"']([^”"']{2,40})[”"']/u);
  if (forbidQuoted?.[1]) {
    const raw = forbidQuoted[1].trim();
    specs.push({
      family: "forbid_pattern",
      scope: inferScope("*"),
      pattern: raw.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"),
      reason: `禁止出现「${raw}」`,
    });
  }
  return specs;
}
