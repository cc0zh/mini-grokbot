import {
  canonicalLawKey,
  compileLawsFromNote,
  encodeLawRule,
  type LawFamily,
  type LawSpec,
  type MemoryItem,
  normalizeLawPath,
} from "../contracts/index.js";

export type { LawFamily, LawSpec };
export { canonicalLawKey, compileLawsFromNote, encodeLawRule, normalizeLawPath };

export interface CompiledLaw extends LawSpec {
  key: string;
  regex: RegExp | null;
}

const ZERO_WIDTH_RE = /[\u200B-\u200D\uFEFF]/g;

export function normalizeLawText(text: string): string {
  return text.replace(ZERO_WIDTH_RE, "").replace(/\s+/g, " ").trim();
}

export function matchLawScope(scope: string, relPath: string): boolean {
  const normScope = normalizeLawPath(scope);
  const normPath = normalizeLawPath(relPath);
  if (!normScope || normScope === "*" || normScope === "**") return true;
  if (normScope.endsWith("/**")) {
    const prefix = normScope.slice(0, -3);
    return normPath === prefix || normPath.startsWith(`${prefix}/`);
  }
  if (normScope.endsWith("/*.md")) {
    const prefix = normScope.slice(0, -4);
    return normPath.startsWith(prefix) && normPath.endsWith(".md");
  }
  if (normScope.includes("*")) {
    const escaped = normScope.replace(/[.+?^$()|[\]\\]/g, "\\$&").replace(/\*/g, "[^/]*");
    return new RegExp(`^${escaped}$`, "i").test(normPath);
  }
  return normPath === normScope || normPath.startsWith(`${normScope}/`);
}

export function compileLawSpec(spec: LawSpec): CompiledLaw {
  const scope = normalizeLawPath(spec.scope || "*");
  const pattern = spec.pattern.trim();
  let regex: RegExp | null = null;
  if (spec.family === "forbid_pattern" || spec.family === "forbid_shell_cmd") {
    try {
      regex = new RegExp(pattern, "iu");
    } catch {
      const escaped = pattern.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      regex = new RegExp(escaped, "iu");
    }
  }
  return {
    ...spec,
    scope,
    pattern,
    key: canonicalLawKey({ family: spec.family, scope, pattern }),
    regex,
  };
}

export function deduplicateLaws(specs: readonly LawSpec[]): CompiledLaw[] {
  const map = new Map<string, CompiledLaw>();
  for (const spec of specs) {
    const compiled = compileLawSpec(spec);
    if (!map.has(compiled.key)) {
      map.set(compiled.key, compiled);
    }
  }
  return [...map.values()];
}

export function parseLawFromMemoryItem(
  item: Pick<MemoryItem, "summary" | "detail">,
): CompiledLaw | null {
  const detail = item.detail.trim();
  if (detail.startsWith("{") && detail.endsWith("}")) {
    try {
      const parsed = JSON.parse(detail) as Partial<LawSpec>;
      if (
        typeof parsed.family === "string" &&
        typeof parsed.scope === "string" &&
        typeof parsed.pattern === "string"
      ) {
        return compileLawSpec({
          family: parsed.family as LawFamily,
          scope: parsed.scope,
          pattern: parsed.pattern,
          reason: typeof parsed.reason === "string" ? parsed.reason : item.summary,
          ...(typeof parsed.maxChars === "number" ? { maxChars: parsed.maxChars } : {}),
        });
      }
    } catch {
      // Fallback to natural-language extraction below
    }
  }
  const extracted = compileLawsFromNote({
    note: `${item.summary}\n${item.detail}`,
    touchedFiles: [],
  });
  return extracted[0] ? compileLawSpec(extracted[0]) : null;
}

export function compileLawsFromMemoryItems(
  items: readonly Pick<MemoryItem, "summary" | "detail">[],
): CompiledLaw[] {
  const specs: LawSpec[] = [];
  for (const item of items) {
    const parsed = parseLawFromMemoryItem(item);
    if (parsed) specs.push(parsed);
  }
  return deduplicateLaws(specs);
}

export function evaluateLawGate(
  laws: readonly CompiledLaw[],
  toolName: string,
  args: unknown,
): { allowed: true } | { allowed: false; lawKey: string; reason: string } {
  if (laws.length === 0 || !args || typeof args !== "object") {
    return { allowed: true };
  }
  const rec = args as Record<string, unknown>;
  const relPath = normalizeLawPath(String(rec.path ?? rec.relPath ?? ""));
  const content = String(rec.content ?? "");
  const normalizedContent = normalizeLawText(content);

  for (const law of laws) {
    if (toolName === "write_project_file") {
      if (!matchLawScope(law.scope, relPath)) continue;
      if (law.family === "forbid_path_write") {
        return { allowed: false, lawKey: law.key, reason: law.reason };
      }
      if (law.family === "forbid_pattern" && law.regex) {
        if (law.regex.test(content) || law.regex.test(normalizedContent)) {
          return { allowed: false, lawKey: law.key, reason: law.reason };
        }
      }
      if (law.family === "require_csv_columns") {
        const header = (content.split(/\r?\n/)[0] ?? "").trim();
        const required = law.pattern
          .split(",")
          .map((c) => c.trim())
          .filter(Boolean);
        if (required.some((col) => !header.includes(col))) {
          return { allowed: false, lawKey: law.key, reason: law.reason };
        }
      }
      if (law.family === "max_chars" && law.maxChars !== undefined) {
        if ([...content].length > law.maxChars) {
          return { allowed: false, lawKey: law.key, reason: law.reason };
        }
      }
    } else if (
      toolName === "run_project_script" &&
      law.family === "forbid_shell_cmd" &&
      law.regex
    ) {
      const cmd = normalizeLawText(
        `${String(rec.command ?? "")} ${Array.isArray(rec.args) ? rec.args.map(String).join(" ") : ""}`,
      );
      if (law.regex.test(cmd)) {
        return { allowed: false, lawKey: law.key, reason: law.reason };
      }
    }
  }
  return { allowed: true };
}
