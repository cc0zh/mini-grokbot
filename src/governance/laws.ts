import { randomUUID } from "node:crypto";
import type { DatabaseSync, SQLOutputValue } from "node:sqlite";
import { type Law, type LawRuleType, lawSchema, type Violation } from "../contracts/index.js";

type Row = Record<string, SQLOutputValue>;

const ZERO_WIDTH_RE = /[\u200b-\u200f\u202a-\u202e\ufeff\u00ad]/g;
const WHITESPACE_RE = /\s+/g;

export function normalizeForMatch(text: string): string {
  return text.normalize("NFKC").replace(ZERO_WIDTH_RE, "");
}

function parseCsvRows(text: string): string[][] {
  return text
    .trim()
    .split(/\r?\n/)
    .filter((l) => l.length > 0)
    .map((line) => line.split(",").map((c) => c.trim()));
}

export class LawCompiler {
  constructor(private readonly db: DatabaseSync) {}

  private insertLaw(
    projectId: string,
    ruleType: LawRuleType,
    spec: Record<string, unknown>,
    originCheckpointId: string | null = null,
    originDiff = "",
  ): string {
    const targetKey = typeof spec.targetKey === "string" ? spec.targetKey : null;
    if (targetKey) {
      const active = this.db
        .prepare(
          "SELECT id, spec_json FROM laws WHERE project_id = ? AND rule_type = ? AND status = 'active'",
        )
        .all(projectId, ruleType) as Row[];
      for (const r of active) {
        const oldSpec = JSON.parse(String(r.spec_json ?? "{}")) as Record<string, unknown>;
        if (oldSpec.targetKey === targetKey) {
          this.db.prepare("UPDATE laws SET status = 'superseded' WHERE id = ?").run(String(r.id));
        }
      }
    }
    const id = `law_${randomUUID().slice(0, 10)}`;
    this.db
      .prepare(
        `INSERT INTO laws(id, project_id, rule_type, spec_json, origin_checkpoint_id, origin_diff, status, hits, created_at)
         VALUES (?, ?, ?, ?, ?, ?, 'active', 0, ?)`,
      )
      .run(
        id,
        projectId,
        ruleType,
        JSON.stringify(spec),
        originCheckpointId,
        originDiff.slice(0, 500),
        Date.now() / 1000,
      );
    return id;
  }

  overturnLaw(
    projectId: string,
    lawId: string,
    replacementType?: LawRuleType,
    replacementSpec?: Record<string, unknown>,
  ): string | null {
    this.db
      .prepare("UPDATE laws SET status = 'superseded' WHERE id = ? AND project_id = ?")
      .run(lawId, projectId);
    if (replacementType && replacementSpec) {
      return this.insertLaw(projectId, replacementType, replacementSpec);
    }
    return null;
  }

  compileFromHumanEdit(
    projectId: string,
    relPath: string,
    beforeText: string,
    afterText: string,
    reason = "",
    originCheckpointId: string | null = null,
  ): string[] {
    const compiled: string[] = [];
    const diffSummary = `- ${beforeText.slice(0, 120)}\n+ ${afterText.slice(0, 120)}`;

    if (relPath.endsWith(".csv") && afterText.trim()) {
      const rows = parseCsvRows(afterText);
      if (rows[0]) {
        compiled.push(
          this.insertLaw(
            projectId,
            "csv_schema",
            { fileGlob: relPath, columns: rows[0], targetKey: `csv:${relPath}` },
            originCheckpointId,
            diffSummary,
          ),
        );
      }
    }

    // Extract exact deleted span via common-prefix / common-suffix diff
    let p = 0;
    while (p < beforeText.length && p < afterText.length && beforeText[p] === afterText[p]) p++;
    let s = 0;
    while (
      s < beforeText.length - p &&
      s < afterText.length - p &&
      beforeText[beforeText.length - 1 - s] === afterText[afterText.length - 1 - s]
    ) {
      s++;
    }
    const deletedSpan = beforeText.slice(p, beforeText.length - s).trim();
    if (deletedSpan.length >= 2 && deletedSpan.length <= 24 && !afterText.includes(deletedSpan)) {
      compiled.push(
        this.insertLaw(
          projectId,
          "forbid_pattern",
          {
            fileGlob: relPath,
            pattern: deletedSpan,
            targetKey: `forbid:${relPath}:${deletedSpan}`,
          },
          originCheckpointId,
          diffSummary,
        ),
      );
    }

    // Extract newly added evidence / quantitative tags
    const reqMatches = afterText.matchAll(/(\[证据:|QPS|ms|%|P99)/g);
    for (const m of reqMatches) {
      const tok = m[1];
      if (tok && !beforeText.includes(tok)) {
        compiled.push(
          this.insertLaw(
            projectId,
            "require_pattern",
            { fileGlob: relPath, pattern: tok, targetKey: `require:${relPath}:${tok}` },
            originCheckpointId,
            diffSummary,
          ),
        );
      }
    }

    compiled.push(...this.compileFromReason(projectId, reason, relPath, originCheckpointId));
    return compiled;
  }

  compileFromReason(
    projectId: string,
    reason: string,
    relPath = "*",
    originCheckpointId: string | null = null,
  ): string[] {
    const compiled: string[] = [];
    if (!reason.trim()) return compiled;

    for (const m of reason.matchAll(
      /(?:禁止使用|禁止|不要用|不要出现|forbid:)\s*[「"'“]?([^」"'”，。,\s]{2,24})[」"'”]?/g,
    )) {
      const pat = m[1];
      if (pat) {
        compiled.push(
          this.insertLaw(
            projectId,
            "forbid_pattern",
            { fileGlob: relPath, pattern: pat, targetKey: `forbid:${relPath}:${pat}` },
            originCheckpointId,
            reason,
          ),
        );
      }
    }

    for (const m of reason.matchAll(
      /(?:必须包含|必须有|require:)\s*[「"'“]?([^」"'”，。,\s]{1,24})[」"'”]?/g,
    )) {
      const pat = m[1];
      if (pat) {
        compiled.push(
          this.insertLaw(
            projectId,
            "require_pattern",
            { fileGlob: relPath, pattern: pat, targetKey: `require:${relPath}:${pat}` },
            originCheckpointId,
            reason,
          ),
        );
      }
    }

    const mLen = reason.match(/(?:不超过|最多|max_chars:)\s*(\d+)\s*(?:字|字符)?/);
    if (mLen?.[1]) {
      compiled.push(
        this.insertLaw(
          projectId,
          "max_length",
          {
            fileGlob: relPath,
            maxChars: Number.parseInt(mLen[1], 10),
            targetKey: `maxlen:${relPath}`,
          },
          originCheckpointId,
          reason,
        ),
      );
    }

    for (const m of reason.matchAll(
      /(?:不要改|禁止修改|锁定|protect:)\s*([A-Za-z0-9_./-]+\.[A-Za-z0-9]+)/g,
    )) {
      const protectedPath = m[1];
      if (protectedPath) {
        compiled.push(
          this.insertLaw(
            projectId,
            "protected_path",
            { path: protectedPath, targetKey: `protect:${protectedPath}` },
            originCheckpointId,
            reason,
          ),
        );
      }
    }

    return compiled;
  }

  listActiveLaws(projectId: string): Law[] {
    const rows = this.db
      .prepare(
        "SELECT * FROM laws WHERE project_id = ? AND status = 'active' ORDER BY created_at ASC",
      )
      .all(projectId) as Row[];
    return rows.map((r) =>
      lawSchema.parse({
        id: String(r.id),
        projectId: String(r.project_id),
        ruleType: String(r.rule_type),
        spec: JSON.parse(String(r.spec_json ?? "{}")),
        originCheckpointId: r.origin_checkpoint_id ? String(r.origin_checkpoint_id) : null,
        originDiff: String(r.origin_diff ?? ""),
        status: String(r.status),
        hits: Number(r.hits),
        createdAt: Number(r.created_at),
      }),
    );
  }
}

export class LawGate {
  constructor(private readonly db: DatabaseSync) {}

  private matchesGlob(fileGlob: string, relPath: string): boolean {
    if (fileGlob === "*" || fileGlob === relPath) return true;
    if (fileGlob.startsWith("*.")) return relPath.endsWith(fileGlob.slice(1));
    return false;
  }

  verifyArtifacts(projectId: string, candidateFiles: Record<string, string>): Violation[] {
    const laws = new LawCompiler(this.db).listActiveLaws(projectId);
    const violations: Violation[] = [];

    for (const law of laws) {
      if (law.ruleType === "protected_path") {
        const target = String(law.spec.path ?? "");
        if (target && target in candidateFiles) {
          violations.push({
            lawId: law.id,
            ruleType: law.ruleType,
            filePath: target,
            message: `Protected path '${target}' cannot be modified`,
          });
        }
        continue;
      }

      const fileGlob = String(law.spec.fileGlob ?? "*");
      for (const [relPath, content] of Object.entries(candidateFiles)) {
        if (!this.matchesGlob(fileGlob, relPath)) continue;
        const norm = normalizeForMatch(content);
        const compact = norm.replace(WHITESPACE_RE, "");

        if (law.ruleType === "forbid_pattern") {
          const pat = normalizeForMatch(String(law.spec.pattern ?? ""));
          const patCompact = pat.replace(WHITESPACE_RE, "");
          if (
            norm.toLowerCase().includes(pat.toLowerCase()) ||
            (patCompact.length >= 2 && compact.toLowerCase().includes(patCompact.toLowerCase()))
          ) {
            violations.push({
              lawId: law.id,
              ruleType: law.ruleType,
              filePath: relPath,
              message: `Forbidden pattern '${pat}' detected`,
            });
          }
        } else if (law.ruleType === "require_pattern") {
          if (fileGlob === "*" && (relPath.endsWith(".csv") || relPath.endsWith(".json"))) {
            continue;
          }
          const pat = normalizeForMatch(String(law.spec.pattern ?? ""));
          if (!norm.toLowerCase().includes(pat.toLowerCase())) {
            violations.push({
              lawId: law.id,
              ruleType: law.ruleType,
              filePath: relPath,
              message: `Required pattern '${pat}' missing`,
            });
          }
        } else if (law.ruleType === "max_length") {
          const limit = Number(law.spec.maxChars ?? 0);
          if (norm.length > limit) {
            violations.push({
              lawId: law.id,
              ruleType: law.ruleType,
              filePath: relPath,
              message: `Length ${norm.length} exceeds maxChars ${limit}`,
            });
          }
        } else if (law.ruleType === "csv_schema") {
          const expected = (law.spec.columns as string[]) ?? [];
          const rows = parseCsvRows(content);
          const header = rows[0] ?? [];
          if (header.length !== expected.length || header.some((c, i) => c !== expected[i])) {
            violations.push({
              lawId: law.id,
              ruleType: law.ruleType,
              filePath: relPath,
              message: `CSV header mismatch; expected ${expected.join(",")}`,
            });
          } else {
            for (let i = 1; i < rows.length; i++) {
              const row = rows[i];
              if (row && row.length !== expected.length) {
                violations.push({
                  lawId: law.id,
                  ruleType: law.ruleType,
                  filePath: relPath,
                  message: `CSV row ${i + 1} has ${row.length} cols, expected ${expected.length}`,
                });
              }
            }
          }
        }
      }
    }

    if (violations.length > 0) {
      for (const id of new Set(violations.map((v) => v.lawId))) {
        this.db.prepare("UPDATE laws SET hits = hits + 1 WHERE id = ?").run(id);
      }
    }
    return violations;
  }
}
