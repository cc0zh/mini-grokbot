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

export const DEFAULT_SKILL_CATALOG_BUDGET_TOKENS = 1_500;
export const MAX_SKILL_DESCRIPTION_CHARS = 240;
export const MAX_SKILL_BODY_CHARS = 32_000;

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

export interface SkillDiscoveryDiagnostic {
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

export type ActivateSkillResult =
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

export type SkillFrontmatterParseResult =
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

export interface SkillCatalogBuildResult {
  readonly skills: readonly DiscoveredSkillMeta[];
  readonly availableSkillsXml: string;
  readonly totalTokens: number;
  readonly omittedCount: number;
}

export interface LeadingSkillInvocationsResult {
  readonly skillNames: readonly string[];
  readonly remainder: string;
}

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

function normalizeRawSkillText(rawContent: string): string {
  return rawContent.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n");
}

function findFrontmatterClosingLine(lines: readonly string[]): number {
  for (let i = 1; i < lines.length; i += 1) {
    if (FRONTMATTER_CLOSE_RE.test(lines[i] as string)) return i;
  }
  return -1;
}

function countLeadingSpaces(line: string): number {
  let count = 0;
  while (count < line.length && line[count] === " ") {
    count += 1;
  }
  return count;
}

function stripInlineComment(raw: string): string {
  return raw.replace(/(?:^|[ \t])#.*$/, "").trimEnd();
}

function parseDoubleQuotedScalar(
  raw: string,
):
  | { readonly ok: true; readonly value: string }
  | { readonly ok: false; readonly message: string } {
  let out = "";
  for (let i = 1; i < raw.length; i += 1) {
    const ch = raw[i] as string;
    if (ch === "\\") {
      if (i + 1 >= raw.length) {
        return { ok: false, message: "Unterminated escape in double-quoted YAML scalar" };
      }
      const next = raw[i + 1] as string;
      out += DOUBLE_QUOTE_ESCAPES.get(next) ?? next;
      i += 1;
      continue;
    }
    if (ch === '"') {
      if (!BLANK_OR_COMMENT_RE.test(raw.slice(i + 1))) {
        return { ok: false, message: "Unexpected trailing characters after double-quoted scalar" };
      }
      return { ok: true, value: out };
    }
    out += ch;
  }
  return { ok: false, message: "Unterminated double-quoted YAML scalar" };
}

function parseSingleQuotedScalar(
  raw: string,
):
  | { readonly ok: true; readonly value: string }
  | { readonly ok: false; readonly message: string } {
  let out = "";
  for (let i = 1; i < raw.length; i += 1) {
    const ch = raw[i] as string;
    if (ch === "'") {
      if (raw[i + 1] === "'") {
        out += "'";
        i += 1;
        continue;
      }
      if (!BLANK_OR_COMMENT_RE.test(raw.slice(i + 1))) {
        return { ok: false, message: "Unexpected trailing characters after single-quoted scalar" };
      }
      return { ok: true, value: out };
    }
    out += ch;
  }
  return { ok: false, message: "Unterminated single-quoted YAML scalar" };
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
  while (end > 0 && collected[end - 1]?.blank) {
    end -= 1;
  }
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
    if (blockIndent === null) {
      blockIndent = indent;
    } else if (indent < blockIndent) {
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

function parseFrontmatterKeyLine(
  line: string,
): { readonly key: string; readonly rest: string } | null {
  const match = KEY_LINE_RE.exec(line);
  if (!match) return null;
  const key = (match[1] ?? match[2] ?? match[3] ?? "").trim();
  if (!key) return null;
  return { key, rest: (match[4] ?? "").trim() };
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
  if (rest.startsWith('"')) {
    const parsed = parseDoubleQuotedScalar(rest);
    return parsed.ok ? { ok: true, value: parsed.value, nextIdx } : parsed;
  }
  if (rest.startsWith("'")) {
    const parsed = parseSingleQuotedScalar(rest);
    return parsed.ok ? { ok: true, value: parsed.value, nextIdx } : parsed;
  }
  if (BLANK_OR_COMMENT_RE.test(rest)) {
    if (key !== "name" && key !== "description") {
      return { ok: true, value: "", nextIdx: skipIndentedChildren(lines, nextIdx) };
    }
    const plain = parsePlainContinuation(lines, nextIdx, "");
    return { ok: true, value: plain.value, nextIdx: plain.nextIdx };
  }
  const initial = stripInlineComment(rest);
  const plain = parsePlainContinuation(lines, nextIdx, initial);
  return { ok: true, value: plain.value, nextIdx: plain.nextIdx };
}

function parseFrontmatterFields(
  fmLines: readonly string[],
):
  | { readonly ok: true; readonly fields: Record<string, string> }
  | { readonly ok: false; readonly message: string } {
  const fields: Record<string, string> = {};
  let idx = 0;

  while (idx < fmLines.length) {
    const line = fmLines[idx] as string;
    if (BLANK_OR_COMMENT_RE.test(line)) {
      idx += 1;
      continue;
    }
    if (line[0] === " " || line[0] === "\t") {
      return { ok: false, message: "Unexpected top-level indentation in YAML frontmatter" };
    }
    const parsedLine = parseFrontmatterKeyLine(line);
    if (!parsedLine) {
      return { ok: false, message: `Malformed YAML frontmatter line: ${line.trim()}` };
    }
    const parsedVal = parseFrontmatterValue(fmLines, idx + 1, parsedLine.key, parsedLine.rest);
    if (!parsedVal.ok) return parsedVal;
    fields[parsedLine.key] = parsedVal.value;
    idx = parsedVal.nextIdx;
  }

  return { ok: true, fields };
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
  const parsedFields = parseFrontmatterFields(lines.slice(1, closeIdx));
  if (!parsedFields.ok) {
    return { ok: false, code: "malformed_frontmatter", message: parsedFields.message };
  }
  const rawName = Object.hasOwn(parsedFields.fields, "name")
    ? (parsedFields.fields.name ?? "")
    : fallbackName;
  const validName = skillNameSchema.safeParse(rawName);
  if (!validName.success) {
    return {
      ok: false,
      code: "invalid_name",
      message: validName.error.issues[0]?.message ?? "Invalid skill name",
    };
  }
  const description = (parsedFields.fields.description ?? "").trim();
  if (!description) {
    return {
      ok: false,
      code: "missing_description",
      message: "Skill frontmatter must include a non-empty description",
    };
  }
  const rawDisableModel = (parsedFields.fields["disable-model-invocation"] ?? "")
    .trim()
    .toLowerCase();
  const manualOnly = rawDisableModel === "true";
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
  if (chars.length <= MAX_SKILL_DESCRIPTION_CHARS) return collapsed;
  return `${chars.slice(0, MAX_SKILL_DESCRIPTION_CHARS - 1).join("")}…`;
}

function estimateSkillIndexTokens(text: string): number {
  return Math.max(estimateTextTokens(text), tokenizeMemoryText(text).length);
}

function formatSkillCatalogXml(skills: readonly DiscoveredSkillMeta[]): string {
  if (skills.length === 0) return "";
  const lines = skills.map(
    (skill) =>
      `  <skill name="${escapeXmlAttr(skill.name)}" origin="${escapeXmlAttr(skill.origin)}">${escapePromptData(skill.description)}</skill>`,
  );
  return `<available_skills>\n${lines.join("\n")}\n</available_skills>`;
}

const SKILL_ORIGIN_OVERRIDE_PRIORITY: Readonly<Record<SkillOrigin, number>> = Object.freeze({
  repo: 3,
  global: 2,
  builtin: 1,
});

const SKILL_ORIGIN_BUDGET_ORDER: Readonly<Record<SkillOrigin, number>> = Object.freeze({
  repo: 0,
  builtin: 1,
  global: 2,
});

function compareSkillCatalogEntry(a: DiscoveredSkillMeta, b: DiscoveredSkillMeta): number {
  const orderDiff = SKILL_ORIGIN_BUDGET_ORDER[a.origin] - SKILL_ORIGIN_BUDGET_ORDER[b.origin];
  if (orderDiff !== 0) return orderDiff;
  return a.name < b.name ? -1 : a.name > b.name ? 1 : 0;
}

function shouldOverrideSkillOrigin(existing: SkillOrigin, incoming: SkillOrigin): boolean {
  return SKILL_ORIGIN_OVERRIDE_PRIORITY[incoming] > SKILL_ORIGIN_OVERRIDE_PRIORITY[existing];
}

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
): SkillCatalogBuildResult {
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

function parseLeadingSkillInvocations(text: string): LeadingSkillInvocationsResult {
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
  normalizeSkillDescription,
  estimateSkillIndexTokens,
  formatSkillCatalogXml,
  dedupAndSortSkills,
  toPublicSkillList,
  shouldOverrideSkillOrigin,
  buildSkillCatalog,
  parseLeadingSkillInvocations,
  mergeSkillNames,
  truncateSkillContent,
  formatTransientSkillBlock,
});

export interface SkillRuntimePort {
  resolveControlPlaneCatalog(input: {
    workspaceRoots: readonly string[];
    budgetTokens?: number;
  }): FrozenSkillCatalog;
  resolveDataPlaneCatalog(input: {
    workspaceRoot: string | null;
    assignedSkills?: readonly string[];
    budgetTokens?: number;
  }): FrozenSkillCatalog;
  activateSkill(input: {
    catalog: FrozenSkillCatalog;
    name: string;
    resourcePath?: string;
    activatedGlobalSkillDirs: Set<string>;
  }): ActivateSkillResult;
  listSessionSkills?(input: {
    plane: "control" | "data";
    workspaceRoot: string | null;
  }): readonly PublicSkillMeta[];
}
