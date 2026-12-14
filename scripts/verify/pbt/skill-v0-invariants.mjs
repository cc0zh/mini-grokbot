import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  DEFAULT_SKILL_CATALOG_BUDGET_TOKENS,
  estimateTextTokens,
  MAX_SKILL_DESCRIPTION_CHARS,
  tokenizeMemoryText,
} from "../../../dist/contracts/index.js";
import { stripMemoryEchoBlocks } from "../../../dist/governance/memory-sanitization.js";
import { SkillPolicy } from "../../../dist/governance/skill-policy.js";
import { runProjectScript } from "../../../dist/runtime/project-exec.js";
import {
  executeActivateSkill,
  isPathInsideActivatedSkillScripts,
} from "../../../dist/runtime/skill-tools.js";
import { runProperty } from "../pbt-harness.mjs";

function symlinkDirSafe(target, link) {
  try {
    symlinkSync(target, link, "dir");
  } catch (err) {
    if (err && (err.code === "EPERM" || err.code === "EACCES")) {
      symlinkSync(target, link, "junction");
      return;
    }
    throw err;
  }
}

function createEscapingReference(outsideDir, outsideSecretPath, referencesDir, idx) {
  const linkFile = join(referencesDir, `escape-${idx}.md`);
  try {
    symlinkSync(outsideSecretPath, linkFile, "file");
    return `references/escape-${idx}.md`;
  } catch (err) {
    if (err && (err.code === "EPERM" || err.code === "EACCES")) {
      const linkDir = join(referencesDir, `escape-dir-${idx}`);
      symlinkSync(outsideDir, linkDir, "junction");
      return `references/escape-dir-${idx}/secret.txt`;
    }
    throw err;
  }
}

function shuffleWithRng(items, rng) {
  const copy = [...items];
  for (let i = copy.length - 1; i > 0; i -= 1) {
    const j = Math.floor(rng() * (i + 1));
    const tmp = copy[i];
    copy[i] = copy[j];
    copy[j] = tmp;
  }
  return copy;
}

function verifyFrontmatterProperty() {
  const validStyles = [
    "folded-strip",
    "folded",
    "literal",
    "unquoted-colon",
    "quoted-single",
    "quoted-double",
  ];
  const invalidKinds = [
    "missing-frontmatter",
    "unclosed-frontmatter",
    "missing-description",
    "empty-description",
    "broken-double-quote",
    "broken-single-quote",
    "invalid-name",
  ];

  runProperty(
    "skill-frontmatter-random-variants-never-throw",
    48,
    (rng, idx) => {
      const isMalformed = idx % 3 === 2;
      const useBom = rng() > 0.5;
      const useCrlf = rng() > 0.5;
      const fallbackName = `skill-${idx}`;
      const explicitName = rng() > 0.3 ? `skill_fm-${idx}` : null;
      const includeMetadata = rng() > 0.4;
      const longSuffix = rng() > 0.7 ? ` ${"detail".repeat(55)}` : "";
      const style = validStyles[Math.floor(rng() * validStyles.length)];
      const invalidKind = invalidKinds[idx % invalidKinds.length];
      return {
        idx,
        isMalformed,
        useBom,
        useCrlf,
        fallbackName,
        explicitName,
        includeMetadata,
        longSuffix,
        style,
        invalidKind,
      };
    },
    (s) => {
      const metaLines = s.includeMetadata
        ? ["metadata:", "  author: team-a", "  nested:", "    tier: core"]
        : [];
      const bodyText = `# Heading ${s.idx}\n\nRun step check ${s.idx}.`;

      let rawDoc;
      if (s.isMalformed) {
        if (s.invalidKind === "missing-frontmatter") {
          rawDoc = `# No Frontmatter ${s.idx}\n\nJust markdown.`;
        } else if (s.invalidKind === "unclosed-frontmatter") {
          rawDoc = `---\nname: ${s.fallbackName}\ndescription: unclosed`;
        } else if (s.invalidKind === "missing-description") {
          rawDoc = ["---", `name: ${s.fallbackName}`, ...metaLines, "---", bodyText].join("\n");
        } else if (s.invalidKind === "empty-description") {
          rawDoc = ["---", `name: ${s.fallbackName}`, "description:   ", "---", bodyText].join(
            "\n",
          );
        } else if (s.invalidKind === "broken-double-quote") {
          rawDoc = [
            "---",
            `name: ${s.fallbackName}`,
            'description: "unterminated',
            "---",
            bodyText,
          ].join("\n");
        } else if (s.invalidKind === "broken-single-quote") {
          rawDoc = [
            "---",
            `name: ${s.fallbackName}`,
            "description: 'unterminated",
            "---",
            bodyText,
          ].join("\n");
        } else {
          rawDoc = ["---", "name: ../bad name", "description: valid desc", "---", bodyText].join(
            "\n",
          );
        }
      } else {
        let descLines;
        if (s.style === "folded-strip") {
          descLines = [
            "description: >-",
            `  Folded strip line ${s.idx}: check: ok`,
            `  continued detail.${s.longSuffix}`,
          ];
        } else if (s.style === "folded") {
          descLines = ["description: >", `  Folded line ${s.idx}`, `  second part.${s.longSuffix}`];
        } else if (s.style === "literal") {
          descLines = [
            "description: |",
            `  Literal line ${s.idx}: alpha`,
            `  line two.${s.longSuffix}`,
          ];
        } else if (s.style === "unquoted-colon") {
          descLines = [`description: Step ${s.idx}: check: ok${s.longSuffix}`];
        } else if (s.style === "quoted-single") {
          descLines = [`description: 'Single quoted ${s.idx}: it''s ok${s.longSuffix}'`];
        } else {
          descLines = [`description: "Double quoted ${s.idx}: check: ok${s.longSuffix}"`];
        }
        const nameLine = s.explicitName ? [`name: ${s.explicitName}`] : [];
        rawDoc = ["---", ...nameLine, ...descLines, ...metaLines, "---", "", bodyText].join("\n");
      }

      if (s.useCrlf) rawDoc = rawDoc.replaceAll("\n", "\r\n");
      if (s.useBom) rawDoc = `\uFEFF${rawDoc}`;

      const parsed = SkillPolicy.parseSkillFrontmatter(rawDoc, s.fallbackName);
      if (s.isMalformed) {
        assert.equal(parsed.ok, false, `Malformed (${s.invalidKind}) must fail cleanly`);
        assert(
          [
            "missing_frontmatter",
            "malformed_frontmatter",
            "missing_description",
            "invalid_name",
          ].includes(parsed.code),
          `Unexpected diagnostic code: ${parsed.code}`,
        );
        assert(parsed.message.length > 0);
        return;
      }

      assert.equal(parsed.ok, true, `Valid style (${s.style}) must parse`);
      assert.equal(parsed.name, s.explicitName ?? s.fallbackName);
      assert.equal(parsed.body, SkillPolicy.stripSkillFrontmatter(rawDoc));
      const norm = SkillPolicy.normalizeSkillDescription(parsed.description);
      assert(norm.length > 0);
      assert([...norm].length <= MAX_SKILL_DESCRIPTION_CHARS);

      const roundTripDoc = `---\nname: ${parsed.name}\ndescription: ${JSON.stringify(norm)}\n---\n\n${parsed.body}\n`;
      const roundTripped = SkillPolicy.parseSkillFrontmatter(roundTripDoc, "fallback-unused");
      assert.equal(roundTripped.ok, true);
      assert.equal(roundTripped.name, parsed.name);
      assert.equal(SkillPolicy.normalizeSkillDescription(roundTripped.description), norm);
      assert([...SkillPolicy.normalizeSkillDescription(roundTripped.description)].length <= 240);
    },
  );
}

function verifyCatalogBudgetAndPriorityProperty() {
  runProperty(
    "skill-catalog-budget-priority-determinism-and-idempotence",
    48,
    (rng, idx) => {
      const count = 4 + Math.floor(rng() * 18);
      const budgetChoices = [0, 60, 180, 450, 900, DEFAULT_SKILL_CATALOG_BUDGET_TOKENS];
      const budgetTokens = budgetChoices[idx % budgetChoices.length];
      const seenOriginName = new Set();
      const entries = [];
      for (let i = 0; i < count; i += 1) {
        const nameIdx = Math.floor(rng() * 12);
        const name = `sk-${String(nameIdx).padStart(2, "0")}-${String.fromCharCode(97 + ((i + idx) % 6))}`;
        const origin = rng() > 0.45 ? "repo" : "global";
        const key = `${origin}:${name}`;
        if (seenOriginName.has(key)) continue;
        seenOriginName.add(key);
        const repeatWords = 1 + Math.floor(rng() * 8);
        const description = `Desc ${origin} ${name} ${"token ".repeat(repeatWords)}check`;
        entries.push({
          name,
          description,
          origin,
          skillDir: `/tmp/${origin}/${name}`,
          skillFilePath: `/tmp/${origin}/${name}/SKILL.md`,
        });
      }
      const permA = shuffleWithRng(entries, rng);
      const permB = shuffleWithRng(entries, rng);
      return { budgetTokens, entries, permA, permB };
    },
    (s) => {
      const resA = SkillPolicy.buildSkillCatalog(s.permA, { budgetTokens: s.budgetTokens });
      const resB = SkillPolicy.buildSkillCatalog(s.permB, { budgetTokens: s.budgetTokens });

      assert(resA.totalTokens <= s.budgetTokens, "totalTokens must never exceed budgetTokens");
      assert(
        estimateTextTokens(resA.availableSkillsXml) <= s.budgetTokens,
        "estimateTextTokens must stay within budgetTokens",
      );
      assert(
        tokenizeMemoryText(resA.availableSkillsXml).length <= s.budgetTokens,
        "tokenizeMemoryText.length must stay within budgetTokens",
      );

      // Deduplicated priority map for verification
      const expectedByName = new Map();
      for (const item of s.entries) {
        const prev = expectedByName.get(item.name);
        if (!prev || (prev.origin === "global" && item.origin === "repo")) {
          expectedByName.set(item.name, item);
        }
      }
      assert.equal(resA.skills.length + resA.omittedCount, expectedByName.size);

      let seenGlobal = false;
      for (let i = 0; i < resA.skills.length; i += 1) {
        const cur = resA.skills[i];
        const expected = expectedByName.get(cur.name);
        assert(expected);
        assert.equal(cur.origin, expected.origin, "repo origin must override global on collision");
        if (cur.origin === "global") seenGlobal = true;
        if (cur.origin === "repo") {
          assert.equal(seenGlobal, false, "all repo skills must precede global skills");
        }
        if (i > 0 && resA.skills[i - 1].origin === cur.origin) {
          assert(
            resA.skills[i - 1].name < cur.name,
            "skills within same origin must be ASCII-sorted by name",
          );
        }
      }

      // Order-independence
      assert.equal(resA.availableSkillsXml, resB.availableSkillsXml);
      assert.equal(resA.totalTokens, resB.totalTokens);
      assert.equal(resA.omittedCount, resB.omittedCount);
      assert.deepEqual(
        resA.skills.map((k) => `${k.origin}:${k.name}:${k.description}`),
        resB.skills.map((k) => `${k.origin}:${k.name}:${k.description}`),
      );

      // Idempotence
      const idem = SkillPolicy.buildSkillCatalog(resA.skills, { budgetTokens: s.budgetTokens });
      assert.equal(idem.omittedCount, 0);
      assert.equal(idem.availableSkillsXml, resA.availableSkillsXml);
      assert.equal(idem.totalTokens, resA.totalTokens);
      assert.deepEqual(idem.skills, resA.skills);
    },
  );
}

function verifyLeadingInvocationsAndEchoStripProperty() {
  runProperty(
    "skill-leading-invocation-chain-and-echo-strip",
    48,
    (rng, idx) => {
      const pool = ["alpha-1", "beta.check", "gamma_2", "delta"];
      const chainLen = idx % 5 === 0 ? 0 : 1 + Math.floor(rng() * 5);
      const rawChain = [];
      for (let i = 0; i < chainLen; i += 1) {
        rawChain.push(pool[Math.floor(rng() * pool.length)]);
      }
      const sep = rng() > 0.5 ? " " : "\n  ";
      const nonLeadingBody = `please inspect /skill:inline-keep and finish task ${idx}`;
      const prompt =
        chainLen > 0
          ? `${rng() > 0.5 ? "  " : ""}${rawChain.map((n) => `/skill:${n}`).join(sep)} ${nonLeadingBody}`
          : nonLeadingBody;
      const secretMarker = `SECRET_SKILL_PAYLOAD_${idx}`;
      const keepText = `Genuine user note ${idx}`;
      const echoText = [
        `<available_skills><skill name="a" origin="repo">${secretMarker}_IDX</skill></available_skills>`,
        keepText,
        `<skill name="b" origin="global">\n${secretMarker}_RAW\n</skill>`,
        `&lt;available_skills&gt;&lt;skill name="c" origin="repo"&gt;${secretMarker}_ESC_IDX&lt;/skill&gt;&lt;/available_skills&gt;`,
        `&lt;skill name="d" origin="global"&gt;${secretMarker}_ESC_RAW&lt;/skill&gt;`,
      ].join("\n\n");
      return { rawChain, nonLeadingBody, prompt, secretMarker, keepText, echoText };
    },
    (s) => {
      const parsed = SkillPolicy.parseLeadingSkillInvocations(s.prompt);
      const expectedUnique = [];
      for (const n of s.rawChain) {
        if (!expectedUnique.includes(n)) expectedUnique.push(n);
      }
      assert.deepEqual(parsed.skillNames, expectedUnique);
      if (s.rawChain.length === 0) {
        assert.equal(parsed.remainder, s.prompt);
      } else {
        assert.equal(parsed.remainder, s.nonLeadingBody);
        assert(parsed.remainder.includes("/skill:inline-keep"));
      }

      const strippedOnce = stripMemoryEchoBlocks(s.echoText);
      const strippedTwice = stripMemoryEchoBlocks(strippedOnce);
      assert.equal(strippedOnce.includes(s.secretMarker), false);
      assert.equal(strippedOnce.includes("<available_skills"), false);
      assert.equal(strippedOnce.includes("<skill"), false);
      assert.equal(strippedOnce.includes("&lt;available_skills"), false);
      assert.equal(strippedOnce.includes("&lt;skill"), false);
      assert(strippedOnce.includes(s.keepText));
      assert.equal(strippedTwice, strippedOnce, "stripMemoryEchoBlocks must be idempotent");
    },
  );
}

async function verifyResourceTraversalAndSymlinkEscapeProperty() {
  const root = mkdtempSync(join(tmpdir(), "mgb-pbt-skill-sec-"));
  const outsideDir = join(root, "outside");
  const globalRoot = join(root, "global-skills");
  const wsRoot = join(root, "workspace");
  mkdirSync(outsideDir, { recursive: true });
  mkdirSync(globalRoot, { recursive: true });
  mkdirSync(join(wsRoot, ".agents", "skills"), { recursive: true });

  const secretToken = "TOP_SECRET_OUTSIDE_TOKEN";
  const outsideSecret = join(outsideDir, "secret.txt");
  writeFileSync(outsideSecret, `${secretToken}\n`, "utf8");
  const outsideEvilScript = join(outsideDir, "evil.mjs");
  writeFileSync(outsideEvilScript, 'console.log("ESCAPED_EXEC");\n', "utf8");

  const execTrials = [];

  try {
    runProperty(
      "skill-resource-traversal-and-symlink-escape-100pct-blocked",
      24,
      (rng, idx) => {
        const globalName = `g-run-${idx}`;
        const repoEscapeName = `r-esc-${idx}`;
        const traversalInputs = [
          "../outside/secret.txt",
          "references/../../outside/secret.txt",
          "..",
          "references/.",
          "/etc/passwd",
          "C:\\Windows\\win.ini",
          outsideSecret,
          "references/guide.md\0.txt",
          "   ",
          "",
        ];
        const pickedTraversal = traversalInputs[idx % traversalInputs.length];
        const expectedStdout = `SKILL_RUN_${idx}_${Math.floor(rng() * 1000)}`;
        return { idx, globalName, repoEscapeName, pickedTraversal, expectedStdout };
      },
      (s) => {
        const gDir = join(globalRoot, s.globalName);
        const gRefs = join(gDir, "references");
        const gScripts = join(gDir, "scripts");
        mkdirSync(gRefs, { recursive: true });
        mkdirSync(gScripts, { recursive: true });
        mkdirSync(join(gRefs, ".hidden"), { recursive: true });
        mkdirSync(join(gScripts, "node_modules"), { recursive: true });

        writeFileSync(
          join(gDir, "SKILL.md"),
          `---\nname: ${s.globalName}\ndescription: Global skill ${s.idx}\n---\n\n# Body ${s.idx}\n`,
          "utf8",
        );
        writeFileSync(join(gRefs, "guide.md"), `Guide content ${s.idx}`, "utf8");
        writeFileSync(join(gRefs, "helper.mjs"), 'console.log("NON_SCRIPT_DIR");\n', "utf8");
        writeFileSync(join(gRefs, ".hidden", "ignored.md"), "hidden", "utf8");
        writeFileSync(join(gScripts, "node_modules", "dep.mjs"), "ignored", "utf8");
        const runScriptAbs = join(gScripts, "run.mjs");
        writeFileSync(runScriptAbs, `console.log(${JSON.stringify(s.expectedStdout)});\n`, "utf8");

        const escapingResourceRel = createEscapingReference(
          outsideDir,
          outsideSecret,
          gRefs,
          s.idx,
        );

        // Repo skill with escaping scripts dir or symlink
        const rDir = join(wsRoot, ".agents", "skills", s.repoEscapeName);
        mkdirSync(rDir, { recursive: true });
        writeFileSync(
          join(rDir, "SKILL.md"),
          `---\nname: ${s.repoEscapeName}\ndescription: Repo escape ${s.idx}\n---\n\nRepo body`,
          "utf8",
        );
        symlinkDirSafe(outsideDir, join(rDir, "scripts"));

        const catalog = {
          skills: [
            {
              name: s.globalName,
              description: `Global skill ${s.idx}`,
              origin: "global",
              skillDir: gDir,
              skillFilePath: join(gDir, "SKILL.md"),
            },
          ],
          availableSkillsXml: "",
          totalTokens: 0,
          omittedCount: 0,
          diagnostics: [],
        };
        const activatedDirs = new Set();

        assert.equal(
          isPathInsideActivatedSkillScripts(runScriptAbs, [...activatedDirs]),
          false,
          "script must not be allowlisted before activation",
        );

        for (const badPath of [s.pickedTraversal, escapingResourceRel]) {
          const blocked = executeActivateSkill({
            catalog,
            name: s.globalName,
            resourcePath: badPath,
            activatedGlobalSkillDirs: activatedDirs,
          });
          assert.equal(blocked.ok, false, `resourcePath "${badPath}" must be rejected`);
          assert.equal(JSON.stringify(blocked).includes(secretToken), false);
        }

        const act = executeActivateSkill({
          catalog,
          name: s.globalName,
          activatedGlobalSkillDirs: activatedDirs,
        });
        assert.equal(act.ok, true);
        assert.equal(act.mode, "skill");
        assert.deepEqual(act.resources.references, [
          "references/guide.md",
          "references/helper.mjs",
        ]);
        assert.deepEqual(act.resources.scripts, ["scripts/run.mjs"]);

        const guideRes = executeActivateSkill({
          catalog,
          name: s.globalName,
          resourcePath: "references/guide.md",
          activatedGlobalSkillDirs: activatedDirs,
        });
        assert.equal(guideRes.ok, true);
        assert.equal(guideRes.content, `Guide content ${s.idx}`);

        const gReal = realpathSync(gDir);
        assert.equal(activatedDirs.has(gReal), true);
        assert.equal(isPathInsideActivatedSkillScripts(runScriptAbs, [...activatedDirs]), true);
        assert.equal(
          isPathInsideActivatedSkillScripts(join(gRefs, "helper.mjs"), [...activatedDirs]),
          false,
        );
        assert.equal(
          isPathInsideActivatedSkillScripts(join(gDir, "SKILL.md"), [...activatedDirs]),
          false,
        );

        execTrials.push({
          runScriptAbs,
          nonScriptHelperAbs: join(gRefs, "helper.mjs"),
          skillMdAbs: join(gDir, "SKILL.md"),
          repoEscapeRel: `.agents/skills/${s.repoEscapeName}/scripts/evil.mjs`,
          activatedDirs: [...activatedDirs],
          expectedStdout: s.expectedStdout,
        });
      },
    );

    for (const t of execTrials) {
      const beforeAct = await runProjectScript({
        rootDir: wsRoot,
        command: t.runScriptAbs,
        timeoutMs: 5_000,
      });
      assert.equal(beforeAct.ok, false);
      assert.equal(beforeAct.code, "invalid_path");

      const afterAct = await runProjectScript({
        rootDir: wsRoot,
        command: t.runScriptAbs,
        activatedGlobalSkillDirs: t.activatedDirs,
        timeoutMs: 5_000,
      });
      assert.equal(afterAct.ok, true, `activated global script must run: ${afterAct.stderr}`);
      assert.equal(afterAct.exitCode, 0);
      assert.equal(afterAct.stdout.trim(), t.expectedStdout);

      const nonScript = await runProjectScript({
        rootDir: wsRoot,
        command: t.nonScriptHelperAbs,
        activatedGlobalSkillDirs: t.activatedDirs,
        timeoutMs: 5_000,
      });
      assert.equal(nonScript.ok, false);
      assert.equal(nonScript.code, "invalid_path");

      const skillFileExec = await runProjectScript({
        rootDir: wsRoot,
        command: t.skillMdAbs,
        activatedGlobalSkillDirs: t.activatedDirs,
        timeoutMs: 5_000,
      });
      assert.equal(skillFileExec.ok, false);
      assert.equal(skillFileExec.code, "invalid_path");

      const repoEscapeExec = await runProjectScript({
        rootDir: wsRoot,
        command: t.repoEscapeRel,
        activatedGlobalSkillDirs: t.activatedDirs,
        timeoutMs: 5_000,
      });
      assert.equal(repoEscapeExec.ok, false);
      assert.equal(repoEscapeExec.code, "invalid_path");
    }
  } finally {
    try {
      rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    } catch {}
  }
}

export default async function verifySkillV0Invariants() {
  verifyFrontmatterProperty();
  verifyCatalogBudgetAndPriorityProperty();
  verifyLeadingInvocationsAndEchoStripProperty();
  await verifyResourceTraversalAndSymlinkEscapeProperty();
}
