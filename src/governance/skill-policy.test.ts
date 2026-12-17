import { describe, expect, it } from "vitest";
import { estimateTextTokens } from "../contracts/domain.js";
import {
  DEFAULT_SKILL_CATALOG_BUDGET_TOKENS,
  type DiscoveredSkillMeta,
} from "../contracts/skill-schemas.js";
import { SkillPolicy } from "./skill-policy.js";

function makeRng(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 0x100000000;
  };
}

describe("governance/skill-policy YAML frontmatter, precedence & catalog budget invariants", () => {
  it("parses all 6 valid YAML frontmatter styles (CRLF/BOM) and rejects malformed frontmatter cleanly", () => {
    const styles = [
      `---\nname: deploy-check\ndescription: Plain description\n---\n# Steps`,
      `\uFEFF---\r\nname: "deploy-check"\r\ndescription: "Double quoted: ok"\r\ndisable-model-invocation: true\r\n---\r\nBody`,
      `---\nname: 'deploy-check'\ndescription: 'Single ''quoted'' description'\n...\nBody`,
      `---\nname: deploy-check\ndescription: |\n  Literal line 1\n  Literal line 2\n---\nBody`,
      `---\nname: deploy-check\ndescription: >-\n  Folded line 1\n  folded line 2\n---\nBody`,
      `---\ndescription:\n  Multi-line plain\n  continuation text\n---\nBody`,
    ];
    for (let i = 0; i < styles.length; i += 1) {
      const parsed = SkillPolicy.parseSkillFrontmatter(styles[i] ?? "", "deploy-check");
      expect(parsed.ok).toBe(true);
      if (parsed.ok) {
        expect(parsed.name).toBe("deploy-check");
        expect(parsed.description.length).toBeGreaterThan(0);
        expect(parsed.manualOnly).toBe(i === 1);
      }
    }

    const malformed = [
      { raw: "# Missing delimiter", code: "missing_frontmatter" },
      { raw: "---\nname: unclosed\ndescription: oops", code: "malformed_frontmatter" },
      { raw: '---\nname: "unclosed\ndescription: ok\n---', code: "malformed_frontmatter" },
      { raw: "---\n  bad_indent: 1\ndescription: ok\n---", code: "malformed_frontmatter" },
      { raw: "---\nname: Invalid Uppercase\ndescription: ok\n---", code: "invalid_name" },
      { raw: "---\nname: valid-name\n---", code: "missing_description" },
    ];
    for (const item of malformed) {
      const res = SkillPolicy.parseSkillFrontmatter(item.raw, "fallback");
      expect(res.ok).toBe(false);
      if (!res.ok) expect(res.code).toBe(item.code);
    }
  });

  it("enforces repo > global > builtin override, repo -> builtin -> global budget priority, permutation invariance, and manualOnly 0-XML-token rule", () => {
    const sameName: DiscoveredSkillMeta[] = [
      {
        name: "shared-skill",
        description: "builtin version",
        origin: "builtin",
        manualOnly: false,
        skillDir: "/tmp/b/shared-skill",
        skillFilePath: "/tmp/b/shared-skill/SKILL.md",
      },
      {
        name: "shared-skill",
        description: "global version",
        origin: "global",
        manualOnly: false,
        skillDir: "/tmp/g/shared-skill",
        skillFilePath: "/tmp/g/shared-skill/SKILL.md",
      },
      {
        name: "shared-skill",
        description: "repo version",
        origin: "repo",
        manualOnly: false,
        skillDir: "/tmp/r/shared-skill",
        skillFilePath: "/tmp/r/shared-skill/SKILL.md",
      },
    ];
    const rng = makeRng(0x5b111001);
    for (let trial = 0; trial < 16; trial += 1) {
      const perm = [...sameName].sort(() => rng() - 0.5);
      const merged = SkillPolicy.buildSkillCatalog(perm);
      expect(merged.skills).toHaveLength(1);
      expect(merged.skills[0]?.origin).toBe("repo");
      expect(merged.skills[0]?.description).toBe("repo version");
    }

    const globalFlood: DiscoveredSkillMeta[] = Array.from({ length: 40 }, (_, i) => ({
      name: `global-flood-${String(i).padStart(2, "0")}`,
      description: `Flood global skill description ${i} ${"x".repeat(160)}`,
      origin: "global",
      manualOnly: false,
      skillDir: `/tmp/g/${i}`,
      skillFilePath: `/tmp/g/${i}/SKILL.md`,
    }));
    const core: DiscoveredSkillMeta[] = [
      {
        name: "repo-core",
        description: "Repo core skill",
        origin: "repo",
        manualOnly: false,
        skillDir: "/tmp/r/repo-core",
        skillFilePath: "/tmp/r/repo-core/SKILL.md",
      },
      {
        name: "builtin-core",
        description: "Builtin core skill",
        origin: "builtin",
        manualOnly: false,
        skillDir: "/tmp/b/builtin-core",
        skillFilePath: "/tmp/b/builtin-core/SKILL.md",
      },
      {
        name: "manual-secret",
        description: "Manual only skill",
        origin: "builtin",
        manualOnly: true,
        skillDir: "/tmp/b/manual-secret",
        skillFilePath: "/tmp/b/manual-secret/SKILL.md",
      },
    ];
    const catalog = SkillPolicy.buildSkillCatalog([...globalFlood, ...core], {
      budgetTokens: DEFAULT_SKILL_CATALOG_BUDGET_TOKENS,
    });
    expect(catalog.availableSkillsXml).toContain('name="repo-core"');
    expect(catalog.availableSkillsXml).toContain('name="builtin-core"');
    expect(catalog.availableSkillsXml).not.toContain('name="manual-secret"');
    expect(catalog.skills.some((s) => s.name === "manual-secret" && s.manualOnly)).toBe(true);
    expect(estimateTextTokens(catalog.availableSkillsXml)).toBeLessThanOrEqual(
      DEFAULT_SKILL_CATALOG_BUDGET_TOKENS + 64,
    );

    // Sanitized public list never exposes host paths
    const pub = SkillPolicy.toPublicSkillList(catalog.skills);
    for (const entry of pub) {
      expect(Object.keys(entry).sort()).toEqual(["description", "manualOnly", "name", "origin"]);
    }
  });

  it("parses leading /skill:<name> invocations and merges node skill lists within MAX_NODE_SKILLS", () => {
    const parsed = SkillPolicy.parseLeadingSkillInvocations(
      "  /skill:sharpen /skill:daily-brief /skill:sharpen 请整理今日重点",
    );
    expect(parsed.skillNames).toEqual(["sharpen", "daily-brief"]);
    expect(parsed.remainder).toBe("请整理今日重点");

    expect(
      SkillPolicy.parseLeadingSkillInvocations("看看 /skill:sharpen 中间出现的不触发").skillNames,
    ).toEqual([]);

    const many = Array.from({ length: 40 }, (_, i) => `s${i + 1}`);
    const merged = SkillPolicy.mergeSkillNames(["s1", "s2", "INVALID NAME"], many);
    expect(merged).toHaveLength(SkillPolicy.MAX_NODE_SKILLS);
    expect(merged[0]).toBe("s1");
  });
});
