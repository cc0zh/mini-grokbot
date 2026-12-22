import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { parse as parseYaml } from "yaml";

export type SkillLayer = "repo" | "global" | "builtin";

export interface SkillMeta {
  readonly name: string;
  readonly description: string;
  readonly layer: SkillLayer;
  readonly dir: string;
  readonly skillMdPath: string;
}

export interface LoadedSkill extends SkillMeta {
  readonly content: string;
}

export interface SkillScanOptions {
  readonly workspacePath?: string | null;
  readonly globalSkillsDir?: string | null;
  readonly builtinSkillsDir?: string | null;
}

export function parseSkillFrontmatter(raw: string): { name?: string; description?: string } {
  const match = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(raw);
  if (!match?.[1]) return {};
  try {
    const parsed = parseYaml(match[1]) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    const rec = parsed as Record<string, unknown>;
    const result: { name?: string; description?: string } = {};
    if (typeof rec.name === "string" && rec.name.trim()) {
      result.name = rec.name.trim();
    }
    if (typeof rec.description === "string" && rec.description.trim()) {
      result.description = rec.description.trim();
    }
    return result;
  } catch {
    return {};
  }
}

function scanLayerDir(dir: string | null | undefined, layer: SkillLayer): SkillMeta[] {
  if (!dir || !existsSync(dir)) return [];
  let entries: string[];
  try {
    entries = readdirSync(dir);
  } catch {
    return [];
  }
  const results: SkillMeta[] = [];
  for (const entry of entries) {
    const skillDir = path.join(dir, entry);
    try {
      if (!statSync(skillDir).isDirectory()) continue;
    } catch {
      continue;
    }
    const skillMdPath = path.join(skillDir, "SKILL.md");
    if (!existsSync(skillMdPath)) continue;
    try {
      const raw = readFileSync(skillMdPath, "utf8");
      const fm = parseSkillFrontmatter(raw);
      results.push({
        name: fm.name ?? entry,
        description: fm.description ?? "",
        layer,
        dir: skillDir,
        skillMdPath,
      });
    } catch {
      // skip unreadable skill
    }
  }
  return results;
}

/**
 * Scans skills in precedence order: `repo > global > builtin`.
 * Higher-priority layers override lower-priority layers with the same skill name.
 */
export function listSkills(opts: SkillScanOptions): SkillMeta[] {
  const byName = new Map<string, SkillMeta>();
  const layers: Array<{ dir: string | null | undefined; layer: SkillLayer }> = [
    { dir: opts.builtinSkillsDir, layer: "builtin" },
    { dir: opts.globalSkillsDir, layer: "global" },
    {
      dir: opts.workspacePath ? path.join(opts.workspacePath, "skills") : null,
      layer: "repo",
    },
  ];
  for (const { dir, layer } of layers) {
    for (const meta of scanLayerDir(dir, layer)) {
      byName.set(meta.name, meta);
    }
  }
  return [...byName.values()].sort((a, b) => a.name.localeCompare(b.name));
}

export function activateSkill(name: string, opts: SkillScanOptions): LoadedSkill | null {
  const normalized = name.trim();
  if (!normalized) return null;
  const meta = listSkills(opts).find((s) => s.name === normalized);
  if (!meta) return null;
  return {
    ...meta,
    content: readFileSync(meta.skillMdPath, "utf8"),
  };
}
