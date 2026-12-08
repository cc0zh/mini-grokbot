import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import type { MemoryItem, MemoryMirrorFile, MemoryScope } from "../contracts/index.js";
import { listMemoryItems } from "./memory.js";

export const READONLY_MIRROR_BANNER =
  "<!-- 自动生成的只读镜像，请勿直接编辑，修改请使用工作台记忆抽屉 -->";

function formatRuleLines(rules: readonly MemoryItem[]): string {
  if (rules.length === 0) return "_暂无生效硬规矩。_\n";
  return rules
    .map((rule) => {
      const detailText = rule.detail.trim();
      const body = detailText && detailText !== rule.summary ? `\n  ${detailText}` : "";
      return `- **[${rule.id.slice(0, 8)}]** ${rule.summary}${body}`;
    })
    .join("\n");
}

function formatExperienceLines(items: readonly MemoryItem[], heading: string): string {
  const lines = [`## ${heading}`];
  if (items.length === 0) {
    lines.push("_暂无记录。_");
    return lines.join("\n");
  }
  for (const item of items) {
    const sourceLabel = item.source === "owner" ? "主人" : "Agent 提炼";
    const cpRef = item.checkpointId ? ` · CP:${item.checkpointId.slice(0, 8)}` : "";
    const supRef = item.supersededBy ? ` · 已被 ${item.supersededBy.slice(0, 8)} 替代` : "";
    const detailText = item.detail.trim();
    const body = detailText && detailText !== item.summary ? `\n  > ${detailText}` : "";
    lines.push(
      `- **[${item.id.slice(0, 8)}]** ${item.summary} （${sourceLabel}${cpRef}${supRef}）${body}`,
    );
  }
  return lines.join("\n");
}

function renderRulesMarkdown(title: string, rules: readonly MemoryItem[]): string {
  return [READONLY_MIRROR_BANNER, "", `# ${title} · 硬规矩`, "", formatRuleLines(rules), ""].join(
    "\n",
  );
}

function renderMemoryMarkdown(title: string, experiences: readonly MemoryItem[]): string {
  const active = experiences.filter((item) => item.status === "active");
  const superseded = experiences.filter((item) => item.status === "superseded");
  return [
    READONLY_MIRROR_BANNER,
    "",
    `# ${title} · 经验记忆库`,
    "",
    formatExperienceLines(active, "生效经验"),
    "",
    formatExperienceLines(superseded, "已替代历史"),
    "",
  ].join("\n");
}

function writeMirrorFile(absPath: string, content: string): void {
  mkdirSync(path.dirname(absPath), { recursive: true });
  writeFileSync(absPath, content, "utf8");
}

export function syncGlobalMemoryMirrors(db: DatabaseSync, globalMemoryDir: string | null): void {
  if (!globalMemoryDir) return;
  const rules = listMemoryItems(db, {
    scope: "global",
    kind: "rule",
    status: "active",
    limit: 200,
  });
  const experiences = listMemoryItems(db, {
    scope: "global",
    kind: "experience",
    status: "all",
    limit: 200,
  });
  writeMirrorFile(path.join(globalMemoryDir, "RULES.md"), renderRulesMarkdown("全局", rules));
  writeMirrorFile(
    path.join(globalMemoryDir, "MEMORY.md"),
    renderMemoryMarkdown("全局", experiences),
  );
}

export function syncTopicMemoryMirrors(
  db: DatabaseSync,
  topicId: string,
  topicTitle: string,
  workspacePath: string | null | undefined,
): void {
  if (!workspacePath || !existsSync(workspacePath)) return;
  const mirrorDir = path.join(workspacePath, ".desk", "memory");
  const rules = listMemoryItems(db, {
    scope: "topic",
    topicId,
    kind: "rule",
    status: "active",
    limit: 200,
  });
  const experiences = listMemoryItems(db, {
    scope: "topic",
    topicId,
    kind: "experience",
    status: "all",
    limit: 200,
  });
  writeMirrorFile(path.join(mirrorDir, "RULES.md"), renderRulesMarkdown(topicTitle, rules));
  writeMirrorFile(path.join(mirrorDir, "MEMORY.md"), renderMemoryMarkdown(topicTitle, experiences));
}

export function resolveMemoryMirrorPath(input: {
  scope: MemoryScope;
  file: MemoryMirrorFile;
  globalMemoryDir: string | null;
  workspacePath: string | null;
}): { ok: true; absPath: string } | { ok: false; code: "workspace_not_bound" } {
  if (input.scope === "global") {
    if (!input.globalMemoryDir) return { ok: false, code: "workspace_not_bound" };
    return { ok: true, absPath: path.join(input.globalMemoryDir, input.file) };
  }
  if (!input.workspacePath || !existsSync(input.workspacePath)) {
    return { ok: false, code: "workspace_not_bound" };
  }
  return { ok: true, absPath: path.join(input.workspacePath, ".desk", "memory", input.file) };
}
