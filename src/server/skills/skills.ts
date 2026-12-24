import { parse as parseYaml } from "yaml";
import { type ConfinedFs, createConfinedRootFs, createHostWorkspaceFs } from "../workspace.js";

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

interface ScannedSkillEntry {
  readonly meta: SkillMeta;
  readonly fs: ConfinedFs;
  readonly skillMdRelPath: string;
}

function scanLayerFs(
  fs: ConfinedFs | null,
  baseRelDir: string,
  layer: SkillLayer,
): ScannedSkillEntry[] {
  if (!fs) return [];
  const listed = fs.listDir(baseRelDir);
  if (!listed.ok) return [];
  const results: ScannedSkillEntry[] = [];
  for (const entry of listed.entries) {
    const skillDirRel = baseRelDir === "." ? entry : `${baseRelDir}/${entry}`;
    const resolvedDir = fs.resolve(skillDirRel);
    if (!resolvedDir.ok || !fs.isDirectory(skillDirRel)) continue;
    const skillMdRelPath = `${skillDirRel}/SKILL.md`;
    const readRes = fs.readText(skillMdRelPath);
    if (!readRes.ok) continue;
    const fm = parseSkillFrontmatter(readRes.content);
    results.push({
      meta: {
        name: fm.name ?? entry,
        description: fm.description ?? "",
        layer,
        dir: resolvedDir.absPath,
        skillMdPath: readRes.absPath,
      },
      fs,
      skillMdRelPath,
    });
  }
  return results;
}

function scanAllSkills(opts: SkillScanOptions): ScannedSkillEntry[] {
  const byName = new Map<string, ScannedSkillEntry>();
  const layers: Array<{
    readonly fs: ConfinedFs | null;
    readonly baseRelDir: string;
    readonly layer: SkillLayer;
  }> = [
    {
      fs: opts.builtinSkillsDir ? createConfinedRootFs(opts.builtinSkillsDir) : null,
      baseRelDir: ".",
      layer: "builtin",
    },
    {
      fs: opts.globalSkillsDir ? createConfinedRootFs(opts.globalSkillsDir) : null,
      baseRelDir: ".",
      layer: "global",
    },
    {
      fs: opts.workspacePath ? createHostWorkspaceFs(opts.workspacePath) : null,
      baseRelDir: "skills",
      layer: "repo",
    },
  ];
  for (const { fs, baseRelDir, layer } of layers) {
    for (const scanned of scanLayerFs(fs, baseRelDir, layer)) {
      byName.set(scanned.meta.name, scanned);
    }
  }
  return [...byName.values()].sort((a, b) => a.meta.name.localeCompare(b.meta.name));
}

/**
 * Scans skills in precedence order: `repo > global > builtin`.
 * Higher-priority layers override lower-priority layers with the same skill name.
 */
export function listSkills(opts: SkillScanOptions): SkillMeta[] {
  return scanAllSkills(opts).map((entry) => entry.meta);
}

export function activateSkill(name: string, opts: SkillScanOptions): LoadedSkill | null {
  const normalized = name.trim();
  if (!normalized) return null;
  const entry = scanAllSkills(opts).find((s) => s.meta.name === normalized);
  if (!entry) return null;
  const readRes = entry.fs.readText(entry.skillMdRelPath);
  if (!readRes.ok) return null;
  return {
    ...entry.meta,
    content: readRes.content,
  };
}
