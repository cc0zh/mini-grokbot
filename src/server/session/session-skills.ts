import {
  type Dirent,
  existsSync,
  readdirSync,
  readFileSync,
  realpathSync,
  type Stats,
  statSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import {
  MAX_NODE_SKILLS,
  type PublicSkillMeta,
  type SkillOrigin,
  skillNameSchema,
} from "../../shared/skill-protocol.js";
import { estimateTextTokens } from "../../shared/text-tokens.js";
import { escapePromptData, escapeXmlAttr } from "../infra/prompt-xml.js";
import { tokenizeMemoryText } from "../infra/text-tokenizer.js";

const DEFAULT_SKILL_CATALOG_BUDGET_TOKENS = 1_500;
const MAX_SKILL_DESCRIPTION_CHARS = 240;
const MAX_SKILL_BODY_CHARS = 32_000;
const WINDOWS_DRIVE_RE = /^[a-zA-Z]:/;

export interface DiscoveredSkillMeta {
  readonly name: string;
  readonly description: string;
  readonly origin: SkillOrigin;
  readonly manualOnly?: boolean | undefined;
  readonly skillDir: string;
  readonly skillFilePath: string;
}

export const activateSkillInputSchema = z.strictObject({
  name: skillNameSchema,
  resourcePath: z.string().trim().min(1).max(512).optional(),
});
export type ActivateSkillInput = z.infer<typeof activateSkillInputSchema>;

interface SkillDiscoveryDiagnostic {
  readonly origin: SkillOrigin;
  readonly skillDir: string;
  readonly skillFilePath: string;
  readonly code:
    | "missing_frontmatter"
    | "malformed_frontmatter"
    | "missing_description"
    | "invalid_name"
    | "read_error";
  readonly message: string;
}

export interface FrozenSkillCatalog {
  readonly skills: readonly DiscoveredSkillMeta[];
  readonly availableSkillsXml: string;
  readonly totalTokens: number;
  readonly omittedCount: number;
  readonly diagnostics: readonly SkillDiscoveryDiagnostic[];
}

type ActivateSkillResult =
  | {
      readonly ok: true;
      readonly name: string;
      readonly origin: SkillOrigin;
      readonly skillDir: string;
      readonly mode: "skill";
      readonly content: string;
      readonly truncated: boolean;
      readonly resources: {
        readonly references: readonly string[];
        readonly scripts: readonly string[];
      };
    }
  | {
      readonly ok: true;
      readonly name: string;
      readonly origin: SkillOrigin;
      readonly mode: "resource";
      readonly resourcePath: string;
      readonly content: string;
      readonly truncated: boolean;
    }
  | {
      readonly ok: false;
      readonly code:
        | "skill_not_found"
        | "invalid_resource_path"
        | "resource_not_found"
        | "resource_outside_skill"
        | "read_failed";
      readonly message: string;
    };

type SkillFrontmatterParseResult =
  | {
      readonly ok: true;
      readonly name: string;
      readonly description: string;
      readonly manualOnly: boolean;
      readonly body: string;
    }
  | {
      readonly ok: false;
      readonly code: Exclude<SkillDiscoveryDiagnostic["code"], "read_error">;
      readonly message: string;
    };

const EMPTY_SKILL_CATALOG: FrozenSkillCatalog = Object.freeze({
  skills: Object.freeze([]),
  availableSkillsXml: "",
  totalTokens: 0,
  omittedCount: 0,
  diagnostics: Object.freeze([]),
});

const FRONTMATTER_OPEN_RE = /^---[ \t]*$/;
const FRONTMATTER_CLOSE_RE = /^(?:---|\.\.\.)[ \t]*$/;
const BLANK_OR_COMMENT_RE = /^[ \t]*(?:#.*)?$/;
const BLANK_LINE_RE = /^[ \t]*$/;
const KEY_LINE_RE = /^(?:([A-Za-z0-9_.-]+)|"([^"]+)"|'([^']+)'):(?:[ \t]+(.*)|[ \t]*)$/;
const BLOCK_SCALAR_HEADER_RE = /^([|>])([+-])?(?:[ \t]+#.*|[ \t]*)?$/;
const DOUBLE_QUOTE_ESCAPES = new Map<string, string>([
  ["n", "\n"],
  ["r", "\r"],
  ["t", "\t"],
  ['"', '"'],
  ["\\", "\\"],
  ["/", "/"],
]);

const normalizeRawSkillText = (raw: string) => raw.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n");

function findFrontmatterClosingLine(lines: readonly string[]): number {
  for (let i = 1; i < lines.length; i += 1) {
    if (FRONTMATTER_CLOSE_RE.test(lines[i] as string)) return i;
  }
  return -1;
}

function countLeadingSpaces(line: string): number {
  let count = 0;
  while (count < line.length && line[count] === " ") count += 1;
  return count;
}

const stripInlineComment = (raw: string) => raw.replace(/(?:^|[ \t])#.*$/, "").trimEnd();

function parseQuotedScalar(
  raw: string,
  quote: '"' | "'",
):
  | { readonly ok: true; readonly value: string }
  | { readonly ok: false; readonly message: string } {
  let out = "";
  for (let i = 1; i < raw.length; i += 1) {
    const ch = raw[i] as string;
    if (quote === '"' && ch === "\\") {
      if (i + 1 >= raw.length) {
        return { ok: false, message: "Unterminated escape in double-quoted YAML scalar" };
      }
      const next = raw[i + 1] as string;
      out += DOUBLE_QUOTE_ESCAPES.get(next) ?? next;
      i += 1;
      continue;
    }
    if (ch === quote) {
      if (quote === "'" && raw[i + 1] === "'") {
        out += "'";
        i += 1;
        continue;
      }
      if (!BLANK_OR_COMMENT_RE.test(raw.slice(i + 1))) {
        return {
          ok: false,
          message: `Unexpected trailing characters after ${quote}-quoted scalar`,
        };
      }
      return { ok: true, value: out };
    }
    out += ch;
  }
  return { ok: false, message: `Unterminated ${quote}-quoted YAML scalar` };
}

function foldBlockLines(
  items: readonly { readonly blank: boolean; readonly text: string }[],
): string {
  let out = "";
  let prevWasText = false;
  for (const item of items) {
    if (item.blank) {
      out += "\n";
      prevWasText = false;
    } else {
      out += prevWasText ? ` ${item.text}` : item.text;
      prevWasText = true;
    }
  }
  return out;
}

function formatBlockScalar(
  collected: readonly { readonly blank: boolean; readonly text: string }[],
  style: "|" | ">",
  chomp: "" | "-" | "+",
): string {
  let end = collected.length;
  while (end > 0 && collected[end - 1]?.blank) end -= 1;
  const coreLines = collected.slice(0, end);
  const trailingCount = collected.length - end;
  const core =
    style === "|"
      ? coreLines.map((item) => (item.blank ? "" : item.text)).join("\n")
      : foldBlockLines(coreLines);
  if (chomp === "-") return core;
  if (chomp === "+") {
    return `${core}${"\n".repeat(trailingCount + (coreLines.length > 0 ? 1 : 0))}`;
  }
  return coreLines.length > 0 ? `${core}\n` : "";
}

function parseBlockScalar(
  lines: readonly string[],
  startIdx: number,
  style: "|" | ">",
  chomp: "" | "-" | "+",
):
  | { readonly ok: true; readonly value: string; readonly nextIdx: number }
  | { readonly ok: false; readonly message: string } {
  const collected: Array<{ readonly blank: boolean; readonly text: string }> = [];
  let blockIndent: number | null = null;
  let idx = startIdx;
  while (idx < lines.length) {
    const line = lines[idx] as string;
    if (BLANK_LINE_RE.test(line)) {
      collected.push({ blank: true, text: "" });
      idx += 1;
      continue;
    }
    if (line[0] === "\t") {
      return { ok: false, message: "Tab indentation is not allowed in YAML block scalars" };
    }
    const indent = countLeadingSpaces(line);
    if (indent === 0) break;
    if (blockIndent === null) blockIndent = indent;
    else if (indent < blockIndent) {
      return { ok: false, message: "Invalid indentation inside YAML block scalar" };
    }
    collected.push({ blank: false, text: line.slice(blockIndent) });
    idx += 1;
  }
  return { ok: true, value: formatBlockScalar(collected, style, chomp), nextIdx: idx };
}

function hasIndentedContinuationAhead(lines: readonly string[], startIdx: number): boolean {
  for (let i = startIdx; i < lines.length; i += 1) {
    const line = lines[i] as string;
    if (BLANK_LINE_RE.test(line)) continue;
    return line[0] === " ";
  }
  return false;
}

function parsePlainContinuation(
  lines: readonly string[],
  startIdx: number,
  initial: string,
): { readonly value: string; readonly nextIdx: number } {
  const items: Array<{ readonly blank: boolean; readonly text: string }> = initial
    ? [{ blank: false, text: initial }]
    : [];
  let idx = startIdx;
  while (idx < lines.length) {
    const line = lines[idx] as string;
    if (BLANK_LINE_RE.test(line)) {
      if (!hasIndentedContinuationAhead(lines, idx + 1)) break;
      items.push({ blank: true, text: "" });
      idx += 1;
      continue;
    }
    if (line[0] !== " ") break;
    const text = stripInlineComment(line.trim());
    if (text) items.push({ blank: false, text });
    idx += 1;
  }
  return { value: foldBlockLines(items), nextIdx: idx };
}

function skipIndentedChildren(lines: readonly string[], startIdx: number): number {
  let idx = startIdx;
  while (idx < lines.length) {
    const line = lines[idx] as string;
    if (BLANK_LINE_RE.test(line)) {
      if (!hasIndentedContinuationAhead(lines, idx + 1)) break;
      idx += 1;
      continue;
    }
    if (line[0] !== " " && line[0] !== "\t") break;
    idx += 1;
  }
  return idx;
}

function parseFrontmatterValue(
  lines: readonly string[],
  nextIdx: number,
  key: string,
  rest: string,
):
  | { readonly ok: true; readonly value: string; readonly nextIdx: number }
  | { readonly ok: false; readonly message: string } {
  const blockMatch = BLOCK_SCALAR_HEADER_RE.exec(rest);
  if (blockMatch) {
    return parseBlockScalar(
      lines,
      nextIdx,
      blockMatch[1] as "|" | ">",
      (blockMatch[2] ?? "") as "" | "-" | "+",
    );
  }
  if (rest.startsWith('"') || rest.startsWith("'")) {
    const parsed = parseQuotedScalar(rest, rest[0] as '"' | "'");
    return parsed.ok ? { ok: true, value: parsed.value, nextIdx } : parsed;
  }
  if (BLANK_OR_COMMENT_RE.test(rest)) {
    if (key !== "name" && key !== "description") {
      return { ok: true, value: "", nextIdx: skipIndentedChildren(lines, nextIdx) };
    }
    const plain = parsePlainContinuation(lines, nextIdx, "");
    return { ok: true, value: plain.value, nextIdx: plain.nextIdx };
  }
  const plain = parsePlainContinuation(lines, nextIdx, stripInlineComment(rest));
  return { ok: true, value: plain.value, nextIdx: plain.nextIdx };
}

function parseSkillFrontmatter(
  rawContent: string,
  fallbackName: string,
): SkillFrontmatterParseResult {
  const normalized = normalizeRawSkillText(rawContent);
  const lines = normalized.split("\n");
  if (!FRONTMATTER_OPEN_RE.test(lines[0] ?? "")) {
    return {
      ok: false,
      code: "missing_frontmatter",
      message: "Skill file must begin with YAML frontmatter delimiter '---'",
    };
  }
  const closeIdx = findFrontmatterClosingLine(lines);
  if (closeIdx < 1) {
    return {
      ok: false,
      code: "malformed_frontmatter",
      message: "Skill frontmatter is missing closing '---' or '...' delimiter",
    };
  }
  const fields: Record<string, string> = {};
  const fmLines = lines.slice(1, closeIdx);
  let idx = 0;
  while (idx < fmLines.length) {
    const line = fmLines[idx] as string;
    if (BLANK_OR_COMMENT_RE.test(line)) {
      idx += 1;
      continue;
    }
    if (line[0] === " " || line[0] === "\t") {
      return {
        ok: false,
        code: "malformed_frontmatter",
        message: "Unexpected top-level indentation in YAML frontmatter",
      };
    }
    const match = KEY_LINE_RE.exec(line);
    const key = (match?.[1] ?? match?.[2] ?? match?.[3] ?? "").trim();
    if (!match || !key) {
      return {
        ok: false,
        code: "malformed_frontmatter",
        message: `Malformed YAML frontmatter line: ${line.trim()}`,
      };
    }
    const parsedVal = parseFrontmatterValue(fmLines, idx + 1, key, (match[4] ?? "").trim());
    if (!parsedVal.ok) {
      return { ok: false, code: "malformed_frontmatter", message: parsedVal.message };
    }
    fields[key] = parsedVal.value;
    idx = parsedVal.nextIdx;
  }

  const rawName = Object.hasOwn(fields, "name") ? (fields.name ?? "") : fallbackName;
  const validName = skillNameSchema.safeParse(rawName);
  if (!validName.success) {
    return {
      ok: false,
      code: "invalid_name",
      message: validName.error.issues[0]?.message ?? "Invalid skill name",
    };
  }
  const description = (fields.description ?? "").trim();
  if (!description) {
    return {
      ok: false,
      code: "missing_description",
      message: "Skill frontmatter must include a non-empty description",
    };
  }
  const manualOnly = (fields["disable-model-invocation"] ?? "").trim().toLowerCase() === "true";
  return {
    ok: true,
    name: validName.data,
    description,
    manualOnly,
    body: lines
      .slice(closeIdx + 1)
      .join("\n")
      .trim(),
  };
}

function stripSkillFrontmatter(rawContent: string): string {
  const normalized = normalizeRawSkillText(rawContent);
  const lines = normalized.split("\n");
  if (!FRONTMATTER_OPEN_RE.test(lines[0] ?? "")) return normalized;
  const closeIdx = findFrontmatterClosingLine(lines);
  if (closeIdx < 1) return normalized;
  return lines
    .slice(closeIdx + 1)
    .join("\n")
    .trim();
}

function normalizeSkillDescription(raw: string): string {
  const collapsed = raw.replace(/\s+/g, " ").trim();
  const chars = [...collapsed];
  return chars.length <= MAX_SKILL_DESCRIPTION_CHARS
    ? collapsed
    : `${chars.slice(0, MAX_SKILL_DESCRIPTION_CHARS - 1).join("")}…`;
}

const estimateSkillIndexTokens = (text: string) =>
  Math.max(estimateTextTokens(text), tokenizeMemoryText(text).length);

function formatSkillCatalogXml(skills: readonly DiscoveredSkillMeta[]): string {
  if (skills.length === 0) return "";
  const lines = skills.map(
    (skill) =>
      `  <skill name="${escapeXmlAttr(skill.name)}" origin="${escapeXmlAttr(skill.origin)}">${escapePromptData(skill.description)}</skill>`,
  );
  return `<available_skills>\n${lines.join("\n")}\n</available_skills>`;
}

const SKILL_ORIGIN_OVERRIDE_PRIORITY: Readonly<Record<SkillOrigin, number>> = {
  repo: 3,
  global: 2,
  builtin: 1,
};
const SKILL_ORIGIN_BUDGET_ORDER: Readonly<Record<SkillOrigin, number>> = {
  repo: 0,
  builtin: 1,
  global: 2,
};

function compareSkillCatalogEntry(a: DiscoveredSkillMeta, b: DiscoveredSkillMeta): number {
  const orderDiff = SKILL_ORIGIN_BUDGET_ORDER[a.origin] - SKILL_ORIGIN_BUDGET_ORDER[b.origin];
  if (orderDiff !== 0) return orderDiff;
  return a.name < b.name ? -1 : a.name > b.name ? 1 : 0;
}

const shouldOverrideSkillOrigin = (existing: SkillOrigin, incoming: SkillOrigin) =>
  SKILL_ORIGIN_OVERRIDE_PRIORITY[incoming] > SKILL_ORIGIN_OVERRIDE_PRIORITY[existing];

function dedupAndSortSkills(
  discovered: readonly DiscoveredSkillMeta[],
): readonly DiscoveredSkillMeta[] {
  const byName = new Map<string, DiscoveredSkillMeta>();
  for (const item of discovered) {
    const normalized: DiscoveredSkillMeta = {
      ...item,
      description: normalizeSkillDescription(item.description),
      manualOnly: Boolean(item.manualOnly),
    };
    const existing = byName.get(normalized.name);
    if (!existing || shouldOverrideSkillOrigin(existing.origin, normalized.origin)) {
      byName.set(normalized.name, normalized);
    }
  }
  return [...byName.values()].sort(compareSkillCatalogEntry);
}

function toPublicSkillList(discovered: readonly DiscoveredSkillMeta[]): PublicSkillMeta[] {
  return dedupAndSortSkills(discovered).map((skill) => ({
    name: skill.name,
    description: skill.description,
    origin: skill.origin,
    manualOnly: Boolean(skill.manualOnly),
  }));
}

function buildSkillCatalog(
  discovered: readonly DiscoveredSkillMeta[],
  options?: { readonly budgetTokens?: number },
) {
  const rawBudget = options?.budgetTokens;
  const budgetTokens =
    typeof rawBudget === "number" && Number.isFinite(rawBudget)
      ? Math.max(0, Math.floor(rawBudget))
      : DEFAULT_SKILL_CATALOG_BUDGET_TOKENS;
  const sorted = dedupAndSortSkills(discovered);
  const autoDiscoverable = sorted.filter((skill) => !skill.manualOnly);
  const manualOnlySkills = sorted.filter((skill) => Boolean(skill.manualOnly));
  const selectedAuto: DiscoveredSkillMeta[] = [];
  let availableSkillsXml = "";
  let totalTokens = 0;

  for (const skill of autoDiscoverable) {
    const candidateList = [...selectedAuto, skill];
    const candidateXml = formatSkillCatalogXml(candidateList);
    const candidateTokens = estimateSkillIndexTokens(candidateXml);
    if (candidateTokens > budgetTokens) break;
    selectedAuto.push(skill);
    availableSkillsXml = candidateXml;
    totalTokens = candidateTokens;
  }

  const skills =
    manualOnlySkills.length > 0
      ? [...selectedAuto, ...manualOnlySkills].sort(compareSkillCatalogEntry)
      : selectedAuto;

  return {
    skills,
    availableSkillsXml,
    totalTokens,
    omittedCount: autoDiscoverable.length - selectedAuto.length,
  };
}

const LEADING_SKILL_INVOCATION_RE = /^\s*\/skill:([^\s]+)(?=\s|$)/;

function parseLeadingSkillInvocations(text: string): {
  readonly skillNames: readonly string[];
  readonly remainder: string;
} {
  const skillNames: string[] = [];
  const seen = new Set<string>();
  let cursor = text;
  while (true) {
    const match = LEADING_SKILL_INVOCATION_RE.exec(cursor);
    if (!match) break;
    const parsed = skillNameSchema.safeParse(match[1] ?? "");
    if (!parsed.success) break;
    if (!seen.has(parsed.data)) {
      seen.add(parsed.data);
      skillNames.push(parsed.data);
    }
    cursor = cursor.slice(match[0].length);
  }
  return {
    skillNames,
    remainder: skillNames.length > 0 ? cursor.trimStart() : text,
  };
}

function mergeSkillNames(...lists: ReadonlyArray<readonly string[] | undefined>): string[] {
  const merged: string[] = [];
  const seen = new Set<string>();
  for (const list of lists) {
    if (!list) continue;
    for (const rawName of list) {
      const parsed = skillNameSchema.safeParse(rawName);
      if (!parsed.success || seen.has(parsed.data)) continue;
      seen.add(parsed.data);
      merged.push(parsed.data);
      if (merged.length >= MAX_NODE_SKILLS) return merged;
    }
  }
  return merged;
}

function truncateSkillContent(
  text: string,
  maxChars = MAX_SKILL_BODY_CHARS,
): { readonly content: string; readonly truncated: boolean } {
  const chars = [...text];
  if (chars.length <= maxChars) return { content: text, truncated: false };
  if (maxChars <= 0) return { content: "", truncated: true };
  return {
    content: `${chars.slice(0, maxChars - 1).join("")}…`,
    truncated: true,
  };
}

function formatTransientSkillBlock(
  skill: Pick<DiscoveredSkillMeta, "name" | "origin">,
  body: string,
): string {
  const { content } = truncateSkillContent(body);
  return `<skill name="${escapeXmlAttr(skill.name)}" origin="${escapeXmlAttr(skill.origin)}">\n${escapePromptData(content)}\n</skill>`;
}

export const SkillPolicy = Object.freeze({
  DEFAULT_SKILL_CATALOG_BUDGET_TOKENS,
  MAX_SKILL_DESCRIPTION_CHARS,
  MAX_SKILL_BODY_CHARS,
  MAX_NODE_SKILLS,
  parseSkillFrontmatter,
  stripSkillFrontmatter,
  formatSkillCatalogXml,
  toPublicSkillList,
  buildSkillCatalog,
  parseLeadingSkillInvocations,
  mergeSkillNames,
});

function isStrictlyInsideDir(parentReal: string, targetReal: string): boolean {
  const rel = path.relative(parentReal, targetReal);
  return rel !== "" && !rel.startsWith("..") && !path.isAbsolute(rel);
}

export function isPathInsideActivatedSkillScripts(
  candidateAbs: string,
  activatedGlobalSkillDirs?: readonly string[],
): boolean {
  if (!activatedGlobalSkillDirs?.length || !existsSync(candidateAbs)) return false;
  let targetReal: string;
  try {
    targetReal = realpathSync(candidateAbs);
  } catch {
    return false;
  }
  for (const rawSkillDir of activatedGlobalSkillDirs) {
    if (!rawSkillDir || !existsSync(rawSkillDir)) continue;
    try {
      const skillRealDir = realpathSync(rawSkillDir);
      if (!statSync(skillRealDir).isDirectory()) continue;
      const scriptsAbs = path.join(skillRealDir, "scripts");
      if (!existsSync(scriptsAbs)) continue;
      const scriptsReal = realpathSync(scriptsAbs);
      if (
        isStrictlyInsideDir(skillRealDir, scriptsReal) &&
        isStrictlyInsideDir(scriptsReal, targetReal)
      ) {
        return true;
      }
    } catch {
      // Ignore unreadable or broken skill directories.
    }
  }
  return false;
}

function normalizeRelativeResourcePath(rawResource: string): string | null {
  if (rawResource.includes("\0")) return null;
  const trimmed = rawResource.trim();
  if (
    !trimmed ||
    path.isAbsolute(trimmed) ||
    trimmed.startsWith("/") ||
    trimmed.startsWith("\\") ||
    WINDOWS_DRIVE_RE.test(trimmed)
  ) {
    return null;
  }
  const normalized = trimmed.replaceAll("\\", "/").replace(/^(?:\.\/)+/, "");
  if (!normalized || normalized.endsWith("/")) return null;
  const segments = normalized.split("/");
  if (segments.some((seg) => seg === "" || seg === "." || seg === "..")) return null;
  return segments.join("/");
}

function walkResourceDir(
  skillRealDir: string,
  currentRealDir: string,
  relPrefix: string,
  visitedDirs: Set<string>,
  out: string[],
): void {
  let entries: Dirent[];
  try {
    entries = readdirSync(currentRealDir, { withFileTypes: true }).sort((a, b) =>
      a.name < b.name ? -1 : a.name > b.name ? 1 : 0,
    );
  } catch {
    return;
  }
  for (const entry of entries) {
    if (entry.name.startsWith(".") || entry.name === "node_modules") continue;
    if (!entry.isFile() && !entry.isDirectory() && !entry.isSymbolicLink()) continue;
    const entryAbs = path.join(currentRealDir, entry.name);
    let entryReal: string;
    let st: Stats;
    try {
      entryReal = realpathSync(entryAbs);
      if (!isStrictlyInsideDir(skillRealDir, entryReal)) continue;
      st = statSync(entryReal);
    } catch {
      continue;
    }
    const relPosix = `${relPrefix}/${entry.name}`;
    if (st.isDirectory()) {
      if (visitedDirs.has(entryReal)) continue;
      visitedDirs.add(entryReal);
      walkResourceDir(skillRealDir, entryReal, relPosix, visitedDirs, out);
    } else if (st.isFile()) {
      out.push(relPosix);
    }
  }
}

function listSkillResourcePaths(
  skillRealDir: string,
  subDirName: "references" | "scripts",
): string[] {
  const subAbs = path.join(skillRealDir, subDirName);
  if (!existsSync(subAbs)) return [];
  try {
    const subReal = realpathSync(subAbs);
    if (!isStrictlyInsideDir(skillRealDir, subReal) || !statSync(subReal).isDirectory()) {
      return [];
    }
    const visitedDirs = new Set<string>([skillRealDir, subReal]);
    const out: string[] = [];
    walkResourceDir(skillRealDir, subReal, subDirName, visitedDirs, out);
    return out.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  } catch {
    return [];
  }
}

function readSkillResource(
  skill: DiscoveredSkillMeta,
  skillRealDir: string,
  rawResource: string,
): ActivateSkillResult {
  const normalizedRel = normalizeRelativeResourcePath(rawResource);
  if (!normalizedRel) {
    return {
      ok: false,
      code: "invalid_resource_path",
      message: `Invalid skill resourcePath: "${rawResource}"`,
    };
  }
  const candidateAbs = path.resolve(skillRealDir, normalizedRel);
  if (!existsSync(candidateAbs)) {
    return {
      ok: false,
      code: "resource_not_found",
      message: `Skill resource not found: "${normalizedRel}"`,
    };
  }
  try {
    const targetReal = realpathSync(candidateAbs);
    if (!isStrictlyInsideDir(skillRealDir, targetReal)) {
      return {
        ok: false,
        code: "resource_outside_skill",
        message: `Skill resource escapes skill directory: "${normalizedRel}"`,
      };
    }
    if (!statSync(targetReal).isFile()) {
      return {
        ok: false,
        code: "invalid_resource_path",
        message: `Skill resourcePath must reference a file: "${normalizedRel}"`,
      };
    }
    const rawText = readFileSync(targetReal, "utf8");
    const { content, truncated } = truncateSkillContent(rawText);
    return {
      ok: true,
      name: skill.name,
      origin: skill.origin,
      mode: "resource",
      resourcePath: normalizedRel,
      content,
      truncated,
    };
  } catch (err) {
    return {
      ok: false,
      code: "read_failed",
      message: err instanceof Error ? err.message : String(err),
    };
  }
}

function executeActivateSkill(input: {
  catalog: FrozenSkillCatalog;
  name: string;
  resourcePath?: string;
  activatedGlobalSkillDirs: Set<string>;
}): ActivateSkillResult {
  const skill = input.catalog.skills.find((s) => s.name === input.name);
  if (!skill) {
    return {
      ok: false,
      code: "skill_not_found",
      message: `Skill "${input.name}" is not available in this session's catalog.`,
    };
  }
  let skillRealDir: string;
  try {
    skillRealDir = realpathSync(skill.skillDir);
    if (!statSync(skillRealDir).isDirectory()) {
      return {
        ok: false,
        code: "read_failed",
        message: `Skill directory is not a directory: "${skill.skillDir}"`,
      };
    }
  } catch (err) {
    return {
      ok: false,
      code: "read_failed",
      message: err instanceof Error ? err.message : String(err),
    };
  }

  if (input.resourcePath !== undefined) {
    return readSkillResource(skill, skillRealDir, input.resourcePath);
  }

  try {
    const skillFileReal = realpathSync(skill.skillFilePath);
    if (!isStrictlyInsideDir(skillRealDir, skillFileReal)) {
      return {
        ok: false,
        code: "resource_outside_skill",
        message: `Skill file escapes skill directory: "${skill.skillFilePath}"`,
      };
    }
    if (!statSync(skillFileReal).isFile()) {
      return {
        ok: false,
        code: "read_failed",
        message: `Skill file is not a regular file: "${skill.skillFilePath}"`,
      };
    }
    const body = stripSkillFrontmatter(readFileSync(skillFileReal, "utf8"));
    const { content, truncated } = truncateSkillContent(body);
    const references = listSkillResourcePaths(skillRealDir, "references");
    const scripts = listSkillResourcePaths(skillRealDir, "scripts");
    if (skill.origin === "global") {
      input.activatedGlobalSkillDirs.add(skillRealDir);
    }
    return {
      ok: true,
      name: skill.name,
      origin: skill.origin,
      skillDir: skillRealDir,
      mode: "skill",
      content,
      truncated,
      resources: { references, scripts },
    };
  } catch (err) {
    return {
      ok: false,
      code: "read_failed",
      message: err instanceof Error ? err.message : String(err),
    };
  }
}

export function expandLeadingSkillsForPrompt(input: {
  text: string;
  loadedSkills?: readonly DiscoveredSkillMeta[];
  activatedGlobalSkillDirs?: Set<string>;
}): { skillBlocks: readonly string[]; displayText: string } {
  const parsed = parseLeadingSkillInvocations(input.text);
  if (parsed.skillNames.length === 0 || !input.loadedSkills?.length) {
    return { skillBlocks: [], displayText: input.text };
  }
  const byName = new Map<string, DiscoveredSkillMeta>();
  for (const skill of input.loadedSkills) {
    const existing = byName.get(skill.name);
    if (!existing || shouldOverrideSkillOrigin(existing.origin, skill.origin)) {
      byName.set(skill.name, skill);
    }
  }
  const skillBlocks: string[] = [];
  for (const skillName of parsed.skillNames) {
    const skill = byName.get(skillName);
    if (!skill) continue;
    try {
      const skillDirReal = realpathSync(skill.skillDir);
      const skillFileReal = realpathSync(skill.skillFilePath);
      if (!isStrictlyInsideDir(skillDirReal, skillFileReal) || !statSync(skillFileReal).isFile()) {
        continue;
      }
      const body = stripSkillFrontmatter(readFileSync(skillFileReal, "utf8"));
      skillBlocks.push(formatTransientSkillBlock(skill, body));
      if (skill.origin === "global" && input.activatedGlobalSkillDirs) {
        input.activatedGlobalSkillDirs.add(skillDirReal);
      }
    } catch {
      // Skip unreadable transient skill cleanly.
    }
  }
  return skillBlocks.length === 0
    ? { skillBlocks: [], displayText: input.text }
    : { skillBlocks, displayText: parsed.remainder || input.text };
}

interface CachedSkillRootScan {
  readonly signature: string;
  readonly skills: readonly DiscoveredSkillMeta[];
  readonly diagnostics: readonly SkillDiscoveryDiagnostic[];
}

const skillRootScanCache = new Map<string, CachedSkillRootScan>();

function isReadableDirectory(dirPath: string): boolean {
  try {
    return existsSync(dirPath) && statSync(dirPath).isDirectory();
  } catch {
    return false;
  }
}

function isReadableFile(filePath: string): boolean {
  try {
    return existsSync(filePath) && statSync(filePath).isFile();
  } catch {
    return false;
  }
}

function resolveGlobalSkillsDir(
  env?: NodeJS.ProcessEnv,
  explicitDir?: string | null,
): string | null {
  if (explicitDir !== undefined) return explicitDir;
  const fromEnv = env?.DESK_GLOBAL_SKILLS_DIR?.trim();
  return fromEnv || path.join(os.homedir(), ".agents", "skills");
}

function resolveBuiltinSkillsDir(
  env?: NodeJS.ProcessEnv,
  explicitDir?: string | null,
): string | null {
  if (explicitDir !== undefined) return explicitDir;
  const fromEnv = env?.DESK_BUILTIN_SKILLS_DIR?.trim();
  if (fromEnv) return fromEnv;
  const moduleDir = path.dirname(fileURLToPath(import.meta.url));
  const candidateFromModule = path.resolve(moduleDir, "..", "..", "..", "skills");
  if (isReadableDirectory(candidateFromModule)) return candidateFromModule;
  const candidateFromCwd = path.resolve(process.cwd(), "skills");
  return isReadableDirectory(candidateFromCwd) ? candidateFromCwd : null;
}

function computeRootMtimeSignature(rootDir: string, entries: readonly Dirent[]): string {
  let rootMtime = 0;
  try {
    rootMtime = statSync(rootDir).mtimeMs;
  } catch {
    return "";
  }
  const parts: string[] = [String(rootMtime)];
  for (const entry of entries) {
    if (entry.name.startsWith(".") || entry.name === "node_modules") continue;
    if (!entry.isDirectory() && !entry.isSymbolicLink()) continue;
    const candidateDir = path.resolve(rootDir, entry.name);
    const skillFilePath = path.join(candidateDir, "SKILL.md");
    try {
      const dirSt = statSync(candidateDir);
      if (!dirSt.isDirectory()) continue;
      let fileSig = "0";
      if (existsSync(skillFilePath)) {
        const fileSt = statSync(skillFilePath);
        if (fileSt.isFile()) fileSig = `${fileSt.mtimeMs}:${fileSt.size}`;
      }
      parts.push(`${entry.name}=${dirSt.mtimeMs}:${fileSig}`);
    } catch {
      parts.push(`${entry.name}=err`);
    }
  }
  return parts.join("|");
}

function scanSkillsRoot(
  rootDir: string,
  origin: SkillOrigin,
): { skills: DiscoveredSkillMeta[]; diagnostics: SkillDiscoveryDiagnostic[] } {
  if (!rootDir || !isReadableDirectory(rootDir)) return { skills: [], diagnostics: [] };
  let entries: Dirent[];
  try {
    entries = readdirSync(rootDir, { withFileTypes: true }).sort((a, b) =>
      a.name < b.name ? -1 : a.name > b.name ? 1 : 0,
    );
  } catch {
    return { skills: [], diagnostics: [] };
  }

  const cacheKey = `${origin}\0${path.resolve(rootDir)}`;
  const signature = computeRootMtimeSignature(rootDir, entries);
  const cached = signature ? skillRootScanCache.get(cacheKey) : undefined;
  if (cached && cached.signature === signature) {
    return { skills: [...cached.skills], diagnostics: [...cached.diagnostics] };
  }

  const skills: DiscoveredSkillMeta[] = [];
  const diagnostics: SkillDiscoveryDiagnostic[] = [];
  for (const entry of entries) {
    if (entry.name.startsWith(".") || entry.name === "node_modules") continue;
    if (!entry.isDirectory() && !entry.isSymbolicLink()) continue;
    const candidateDir = path.resolve(rootDir, entry.name);
    if (!isReadableDirectory(candidateDir)) continue;
    const skillFilePath = path.join(candidateDir, "SKILL.md");
    if (!isReadableFile(skillFilePath)) continue;

    let raw: string;
    try {
      raw = readFileSync(skillFilePath, "utf8");
    } catch (err) {
      diagnostics.push({
        origin,
        skillDir: candidateDir,
        skillFilePath,
        code: "read_error",
        message: err instanceof Error ? err.message : String(err),
      });
      continue;
    }

    const parsed = parseSkillFrontmatter(raw, entry.name);
    if (!parsed.ok) {
      diagnostics.push({
        origin,
        skillDir: candidateDir,
        skillFilePath,
        code: parsed.code,
        message: parsed.message,
      });
      continue;
    }

    skills.push({
      name: parsed.name,
      description: parsed.description,
      origin,
      manualOnly: parsed.manualOnly,
      skillDir: candidateDir,
      skillFilePath,
    });
  }

  if (signature) {
    skillRootScanCache.set(cacheKey, {
      signature,
      skills: Object.freeze([...skills]),
      diagnostics: Object.freeze([...diagnostics]),
    });
  }
  return { skills, diagnostics };
}

function deduplicateWorkspaceRoots(workspaceRoots: readonly string[]): string[] {
  const seen = new Set<string>();
  const unique: string[] = [];
  for (const raw of workspaceRoots) {
    const trimmed = raw.trim();
    if (!trimmed) continue;
    const resolved = path.resolve(trimmed);
    let key = resolved;
    try {
      key = realpathSync(resolved);
    } catch {}
    if (seen.has(key)) continue;
    seen.add(key);
    unique.push(trimmed);
  }
  return unique;
}

function discoverControlCatalog(input: {
  workspaceRoots: readonly string[];
  globalSkillsDir: string | null;
  builtinSkillsDir: string | null;
  budgetTokens?: number;
}): FrozenSkillCatalog {
  const discovered: DiscoveredSkillMeta[] = [];
  const diagnostics: SkillDiscoveryDiagnostic[] = [];
  if (input.builtinSkillsDir) {
    const scan = scanSkillsRoot(input.builtinSkillsDir, "builtin");
    discovered.push(...scan.skills);
    diagnostics.push(...scan.diagnostics);
  }
  if (input.globalSkillsDir) {
    const scan = scanSkillsRoot(input.globalSkillsDir, "global");
    discovered.push(...scan.skills);
    diagnostics.push(...scan.diagnostics);
  }
  for (const ws of deduplicateWorkspaceRoots(input.workspaceRoots)) {
    const scan = scanSkillsRoot(path.join(ws, ".agents", "skills"), "repo");
    discovered.push(...scan.skills);
    diagnostics.push(...scan.diagnostics);
  }
  const built = buildSkillCatalog(
    discovered,
    input.budgetTokens !== undefined ? { budgetTokens: input.budgetTokens } : undefined,
  );
  return Object.freeze({ ...built, diagnostics });
}

function discoverDataCatalog(input: {
  workspaceRoot: string | null;
  globalSkillsDir: string | null;
  builtinSkillsDir: string | null;
  assignedSkills?: readonly string[];
  budgetTokens?: number;
}): FrozenSkillCatalog {
  const discovered: DiscoveredSkillMeta[] = [];
  const diagnostics: SkillDiscoveryDiagnostic[] = [];
  if (input.builtinSkillsDir) {
    const scan = scanSkillsRoot(input.builtinSkillsDir, "builtin");
    discovered.push(...scan.skills);
    diagnostics.push(...scan.diagnostics);
  }
  if (input.workspaceRoot?.trim()) {
    const scan = scanSkillsRoot(path.join(input.workspaceRoot, ".agents", "skills"), "repo");
    discovered.push(...scan.skills);
    diagnostics.push(...scan.diagnostics);
  }
  const repoNames = new Set(discovered.filter((s) => s.origin === "repo").map((s) => s.name));
  const missingAssigned = new Set(
    (input.assignedSkills ?? []).filter((name) => !repoNames.has(name)),
  );
  if (missingAssigned.size > 0 && input.globalSkillsDir) {
    const globalScan = scanSkillsRoot(input.globalSkillsDir, "global");
    for (const skill of globalScan.skills) {
      if (missingAssigned.has(skill.name)) discovered.push(skill);
    }
    diagnostics.push(...globalScan.diagnostics);
  }
  const built = buildSkillCatalog(
    discovered,
    input.budgetTokens !== undefined ? { budgetTokens: input.budgetTokens } : undefined,
  );
  return Object.freeze({ ...built, diagnostics });
}

export class SkillSessionManager {
  private readonly assignedSkillsByThread = new Map<string, readonly string[]>();
  private readonly frozenCatalogByThread = new Map<string, FrozenSkillCatalog>();
  private readonly activatedGlobalDirsByThread = new Map<string, Set<string>>();
  private readonly globalSkillsDir: string | null;
  private readonly builtinSkillsDir: string | null;

  constructor(options?: {
    readonly env?: NodeJS.ProcessEnv | undefined;
    readonly globalSkillsDir?: string | null | undefined;
    readonly builtinSkillsDir?: string | null | undefined;
  }) {
    const env = options?.env ?? process.env;
    this.globalSkillsDir = resolveGlobalSkillsDir(env, options?.globalSkillsDir);
    this.builtinSkillsDir = resolveBuiltinSkillsDir(env, options?.builtinSkillsDir);
  }

  assignSkills(threadId: string, skills: readonly string[] | undefined): readonly string[] {
    const existing = this.assignedSkillsByThread.get(threadId);
    if (!skills || skills.length === 0) return existing ?? [];
    const merged = mergeSkillNames(existing, skills);
    if (merged.length > 0) this.assignedSkillsByThread.set(threadId, merged);
    return merged;
  }

  getAssignedSkills(threadId: string): readonly string[] {
    return this.assignedSkillsByThread.get(threadId) ?? [];
  }

  prepareControlTurn(input: {
    readonly threadId: string;
    readonly workspaceRoots: readonly string[];
  }): {
    readonly availableSkillsXml?: string;
    readonly loadedSkills?: readonly DiscoveredSkillMeta[];
  } {
    const fresh = discoverControlCatalog({
      workspaceRoots: input.workspaceRoots,
      globalSkillsDir: this.globalSkillsDir,
      builtinSkillsDir: this.builtinSkillsDir,
    });
    const existing = this.frozenCatalogByThread.get(input.threadId);
    if (!existing) {
      this.frozenCatalogByThread.set(input.threadId, fresh);
      return { availableSkillsXml: fresh.availableSkillsXml, loadedSkills: fresh.skills };
    }
    return { availableSkillsXml: existing.availableSkillsXml, loadedSkills: fresh.skills };
  }

  prepareDataTurn(input: {
    readonly threadId: string;
    readonly executionRootDir: string | null;
    readonly topicWorkspacePath: string | null;
    readonly explicitSkills: readonly string[] | null;
  }): {
    readonly skillCatalog: FrozenSkillCatalog | undefined;
    readonly activatedGlobalSkillDirs: Set<string>;
    readonly promptFields: {
      readonly availableSkillsXml?: string;
      readonly loadedSkills?: readonly DiscoveredSkillMeta[];
      readonly activatedGlobalSkillDirs: Set<string>;
    };
  } {
    const assignedSkills = mergeSkillNames(
      input.explicitSkills ?? undefined,
      this.assignedSkillsByThread.get(input.threadId),
    );
    const activeCatalog = discoverDataCatalog({
      workspaceRoot: input.executionRootDir ?? input.topicWorkspacePath,
      globalSkillsDir: this.globalSkillsDir,
      builtinSkillsDir: this.builtinSkillsDir,
      ...(assignedSkills.length > 0 ? { assignedSkills } : {}),
    });
    let frozen = this.frozenCatalogByThread.get(input.threadId);
    if (!frozen) {
      frozen = activeCatalog;
      this.frozenCatalogByThread.set(input.threadId, frozen);
    }
    let activatedGlobalSkillDirs = this.activatedGlobalDirsByThread.get(input.threadId);
    if (!activatedGlobalSkillDirs) {
      activatedGlobalSkillDirs = new Set<string>();
      this.activatedGlobalDirsByThread.set(input.threadId, activatedGlobalSkillDirs);
    }
    return {
      skillCatalog: activeCatalog,
      activatedGlobalSkillDirs,
      promptFields: {
        availableSkillsXml: frozen.availableSkillsXml,
        loadedSkills: activeCatalog.skills,
        activatedGlobalSkillDirs,
      },
    };
  }

  activateSkill(input: {
    readonly catalog?: FrozenSkillCatalog | undefined;
    readonly name: string;
    readonly resourcePath?: string | undefined;
    readonly activatedGlobalSkillDirs?: Set<string> | undefined;
  }): ActivateSkillResult {
    return executeActivateSkill({
      catalog: input.catalog ?? EMPTY_SKILL_CATALOG,
      name: input.name,
      ...(input.resourcePath !== undefined ? { resourcePath: input.resourcePath } : {}),
      activatedGlobalSkillDirs: input.activatedGlobalSkillDirs ?? new Set<string>(),
    });
  }

  listSessionSkills(input: {
    readonly plane: "control" | "data";
    readonly workspaceRoot: string | null;
  }): readonly PublicSkillMeta[] {
    const discovered: DiscoveredSkillMeta[] = [];
    if (this.builtinSkillsDir) {
      discovered.push(...scanSkillsRoot(this.builtinSkillsDir, "builtin").skills);
    }
    if (this.globalSkillsDir) {
      discovered.push(...scanSkillsRoot(this.globalSkillsDir, "global").skills);
    }
    if (input.plane === "data" && input.workspaceRoot?.trim()) {
      discovered.push(
        ...scanSkillsRoot(path.join(input.workspaceRoot, ".agents", "skills"), "repo").skills,
      );
    }
    return toPublicSkillList(discovered);
  }

  clearThread(threadId: string): void {
    this.assignedSkillsByThread.delete(threadId);
    this.frozenCatalogByThread.delete(threadId);
    this.activatedGlobalDirsByThread.delete(threadId);
  }

  hasThreadState(threadId: string): boolean {
    return (
      this.assignedSkillsByThread.has(threadId) ||
      this.frozenCatalogByThread.has(threadId) ||
      this.activatedGlobalDirsByThread.has(threadId)
    );
  }
}

export interface SkillAssignmentTracker {
  assignSkills(threadId: string, skills: readonly string[] | undefined): readonly string[];
  getAssignedSkills(threadId: string): readonly string[];
  clearThread(threadId: string): void;
  prepareControlTurn?(input: {
    readonly threadId: string;
    readonly workspaceRoots: readonly string[];
  }): {
    readonly availableSkillsXml?: string;
    readonly loadedSkills?: readonly DiscoveredSkillMeta[];
  };
  prepareDataTurn?(input: {
    readonly threadId: string;
    readonly executionRootDir: string | null;
    readonly topicWorkspacePath: string | null;
    readonly explicitSkills: readonly string[] | null;
  }): {
    readonly skillCatalog: FrozenSkillCatalog | undefined;
    readonly activatedGlobalSkillDirs: Set<string>;
    readonly promptFields: {
      readonly availableSkillsXml?: string;
      readonly loadedSkills?: readonly DiscoveredSkillMeta[];
      readonly activatedGlobalSkillDirs: Set<string>;
    };
  };
  activateSkill?(input: {
    readonly catalog?: FrozenSkillCatalog | undefined;
    readonly name: string;
    readonly resourcePath?: string | undefined;
    readonly activatedGlobalSkillDirs?: Set<string> | undefined;
  }): ActivateSkillResult;
  listSessionSkills?(input: {
    readonly plane: "control" | "data";
    readonly workspaceRoot: string | null;
  }): readonly PublicSkillMeta[];
}

export function createInMemorySkillAssignmentTracker(): SkillAssignmentTracker {
  const assignedByThread = new Map<string, readonly string[]>();
  return {
    assignSkills(threadId, skills) {
      const existing = assignedByThread.get(threadId);
      if (!skills || skills.length === 0) return existing ?? [];
      const merged = SkillPolicy.mergeSkillNames(existing, skills);
      if (merged.length > 0) assignedByThread.set(threadId, merged);
      return merged;
    },
    getAssignedSkills(threadId) {
      return assignedByThread.get(threadId) ?? [];
    },
    clearThread(threadId) {
      assignedByThread.delete(threadId);
    },
  };
}
