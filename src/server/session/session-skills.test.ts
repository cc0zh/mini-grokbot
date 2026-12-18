import { createHash, randomUUID } from "node:crypto";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { CAPABILITY_PACK_IDS } from "../../shared/agent-primitives.js";
import { estimateTextTokens } from "../../shared/text-tokens.js";
import { createAgentTurnDriver } from "../http/agent-turn-driver.js";
import { tokenizeMemoryText } from "../infra/text-tokenizer.js";
import { dispatchWorkerTool } from "../tools/control-tools.js";
import { runProjectScript } from "../tools/project-exec.js";
import { createTopicCapabilityRegistry, defineToolSet } from "../tools/tool-core.js";
import {
  activateSkillTool,
  spawnSubagentTool,
  todoWriteTool,
} from "../tools/worker-session-tools.js";
import {
  computeManifestTreeSha256,
  editWorkspaceFile,
  isBoundWorkspaceDir,
  listWorkspaceTree,
  readWorkspaceFileRange,
  scanWorkspaceManifest,
  writeWorkspaceFile,
} from "../workspace/workspace-fs.js";
import type { WorkspaceToolHooks } from "../workspace/workspace-port.js";
import { findWorkspaceFiles, grepWorkspaceFiles } from "../workspace/workspace-query.js";
import { createNarrowRuntimeContextFixture } from "./narrow-runtime-fixture.js";
import {
  type DiscoveredSkillMeta,
  expandLeadingSkillsForPrompt,
  isPathInsideActivatedSkillScripts,
  SkillPolicy,
  SkillSessionManager,
} from "./session-skills.js";
import { createSessionTurnEngine } from "./session-turn-engine.js";
import { settleSubagentTurnOp } from "./subagent-operations.js";

const { tools, policyView } = defineToolSet([
  dispatchWorkerTool,
  spawnSubagentTool,
  activateSkillTool,
  todoWriteTool,
]);

interface WireMsg {
  readonly role?: string;
  readonly content?: unknown;
  readonly tool_calls?: readonly unknown[];
}

interface WireReq {
  readonly tools?: ReadonlyArray<{ type?: string; name?: string; function?: { name?: string } }>;
  readonly messages?: readonly WireMsg[];
}

const sha256Hex = (value: string) => createHash("sha256").update(value, "utf8").digest("hex");

function makeRng(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 0x100000000;
  };
}

function readMsgText(msg: WireMsg | undefined): string {
  if (!msg) return "";
  if (typeof msg.content === "string") return msg.content;
  if (Array.isArray(msg.content)) {
    return msg.content
      .map((p) =>
        typeof p === "object" && p && "text" in p
          ? String((p as { text?: unknown }).text ?? "")
          : "",
      )
      .join("");
  }
  return String(msg.content ?? "");
}

function extractLastUserRaw(messages: readonly WireMsg[]): string {
  const idx = messages.findLastIndex(
    (m) => m.role === "user" && !readMsgText(m).includes("<steer>"),
  );
  return idx >= 0 ? readMsgText(messages[idx]) : "";
}

function extractLastUserDecoded(messages: readonly WireMsg[]): string {
  const raw = extractLastUserRaw(messages);
  const histIdx = raw.lastIndexOf("</history>");
  const tail = histIdx >= 0 ? raw.slice(histIdx + "</history>".length) : raw;
  return tail
    .trim()
    .replaceAll("&quot;", '"')
    .replaceAll("&lt;", "<")
    .replaceAll("&gt;", ">")
    .replaceAll("&amp;", "&");
}

function getCurrentTurnToolMessages(messages: readonly WireMsg[]): WireMsg[] {
  const idx = messages.findLastIndex(
    (m) => m.role === "user" && !readMsgText(m).includes("<steer>"),
  );
  return (idx >= 0 ? messages.slice(idx + 1) : messages).filter((m) => m.role === "tool");
}

function getToolNames(req: WireReq): string[] {
  return (req.tools ?? [])
    .map((t) => (t.type === "function" ? t.function?.name : t.name) ?? "")
    .filter(Boolean);
}

function sseResponse(
  chunks: ReadonlyArray<{ delta: Record<string, unknown>; finishReason: string | null }>,
): Response {
  const id = `chatcmpl-${randomUUID().slice(0, 8)}`;
  const body = chunks
    .map(
      (c) =>
        `data: ${JSON.stringify({
          id,
          object: "chat.completion.chunk",
          created: 1,
          model: "skill-sessions-model",
          choices: [{ index: 0, delta: c.delta, finish_reason: c.finishReason }],
        })}\n\n`,
    )
    .join("");
  return new Response(`${body}data: [DONE]\n\n`, {
    status: 200,
    headers: { "Content-Type": "text/event-stream" },
  });
}

const sseText = (text: string) =>
  sseResponse([
    { delta: { role: "assistant" }, finishReason: null },
    { delta: { content: text }, finishReason: null },
    { delta: {}, finishReason: "stop" },
  ]);

const sseTools = (
  calls: ReadonlyArray<{ readonly name: string; readonly args: Record<string, unknown> }>,
) =>
  sseResponse([
    {
      delta: {
        role: "assistant",
        tool_calls: calls.map((c, index) => ({
          index,
          id: `call_${index}_${randomUUID().slice(0, 6)}`,
          type: "function",
          function: { name: c.name, arguments: JSON.stringify(c.args) },
        })),
      },
      finishReason: null,
    },
    { delta: {}, finishReason: "tool_calls" },
  ]);

function writeSkillFile(
  rootDir: string,
  name: string,
  description: string,
  body = "Body instruction",
  extraFrontmatter = "",
): string {
  const dir = path.join(rootDir, name);
  mkdirSync(dir, { recursive: true });
  const lines = [
    "---",
    `name: ${name}`,
    `description: ${description}`,
    ...(extraFrontmatter ? [extraFrontmatter] : []),
    "---",
    body,
    "",
  ];
  writeFileSync(path.join(dir, "SKILL.md"), lines.join("\n"), "utf8");
  return dir;
}

describe("session-skills subsystem (frontmatter, catalog budget, path isolation & session lifecycle)", () => {
  const origFetch = globalThis.fetch;
  const tempDirs: string[] = [];
  const fixtures: Array<ReturnType<typeof createNarrowRuntimeContextFixture>> = [];

  const makeTempDir = (prefix: string): string => {
    const dir = mkdtempSync(path.join(os.tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
  };

  afterEach(() => {
    globalThis.fetch = origFetch;
    while (fixtures.length > 0) fixtures.pop()?.close();
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop();
      if (dir) rmSync(dir, { recursive: true, force: true });
    }
  });

  it("loads all built-in skills cleanly (<= 60 lines each), parses YAML frontmatter variants, and enforces leading /skill: & MAX_NODE_SKILLS", () => {
    const builtinMgr = new SkillSessionManager({ globalSkillsDir: null });
    const builtinLoaded =
      builtinMgr.prepareControlTurn({ threadId: "builtin-check", workspaceRoots: [] })
        .loadedSkills ?? [];
    expect(builtinLoaded.length).toBeGreaterThanOrEqual(6);
    for (const skill of builtinLoaded) {
      expect(readFileSync(skill.skillFilePath, "utf8").split(/\r?\n/).length).toBeLessThanOrEqual(
        60,
      );
    }

    const styles = [
      "---\nname: deploy-check\ndescription: Step 1: check: ok\n---\n# Steps",
      '\uFEFF---\r\nname: "deploy-check"\r\ndescription: "Double quoted: ok"\r\ndisable-model-invocation: true\r\nmetadata:\r\n  tier: core\r\n---\r\nBody',
      "---\nname: 'deploy-check'\ndescription: 'Single ''quoted'' description'\n...\nBody",
      "---\nname: deploy-check\ndescription: |\n  Literal line 1\n  Literal line 2\n---\nBody",
      "---\nname: deploy-check\ndescription: >-\n  Folded line 1\n  folded line 2\n---\nBody",
      "---\ndescription:\n  Multi-line plain\n  continuation text\n---\nBody",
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

    for (const bad of [
      { raw: "# Missing delimiter", code: "missing_frontmatter" },
      { raw: "---\nname: unclosed\ndescription: oops", code: "malformed_frontmatter" },
      { raw: '---\nname: "unclosed\ndescription: ok\n---', code: "malformed_frontmatter" },
      { raw: "---\n  bad_indent: 1\ndescription: ok\n---", code: "malformed_frontmatter" },
      { raw: "---\nname: Invalid Uppercase\ndescription: ok\n---", code: "invalid_name" },
      { raw: "---\nname: valid-name\n---", code: "missing_description" },
    ]) {
      const res = SkillPolicy.parseSkillFrontmatter(bad.raw, "fallback");
      expect(res).toMatchObject({ ok: false, code: bad.code });
    }

    const parsedInv = SkillPolicy.parseLeadingSkillInvocations(
      "  /skill:sharpen /skill:daily-brief /skill:sharpen 请整理今日重点",
    );
    expect(parsedInv).toEqual({
      skillNames: ["sharpen", "daily-brief"],
      remainder: "请整理今日重点",
    });
    expect(
      SkillPolicy.parseLeadingSkillInvocations("看看 /skill:sharpen 中间出现的不触发").skillNames,
    ).toEqual([]);
    const many = Array.from({ length: 40 }, (_, i) => `s${i + 1}`);
    expect(SkillPolicy.mergeSkillNames(["s1", "s2", "INVALID NAME"], many)).toHaveLength(
      SkillPolicy.MAX_NODE_SKILLS,
    );
  });

  it("enforces repo > global > builtin override, permutation invariance, symlink discovery, host isolation, and <= 1500-token budget cap", () => {
    const sameName: DiscoveredSkillMeta[] = (["builtin", "global", "repo"] as const).map(
      (origin) => ({
        name: "shared-skill",
        description: `${origin} version`,
        origin,
        manualOnly: false,
        skillDir: `/tmp/${origin}/shared-skill`,
        skillFilePath: `/tmp/${origin}/shared-skill/SKILL.md`,
      }),
    );
    const rng = makeRng(0x5b111001);
    for (let trial = 0; trial < 16; trial += 1) {
      const perm = [...sameName].sort(() => rng() - 0.5);
      const merged = SkillPolicy.buildSkillCatalog(perm);
      expect(merged.skills).toHaveLength(1);
      expect(merged.skills[0]).toMatchObject({ origin: "repo", description: "repo version" });
    }

    const builtinDir = makeTempDir("mgb-skill-builtin-");
    const globalDir = makeTempDir("mgb-skill-global-");
    const wsRoot = makeTempDir("mgb-skill-ws-");
    const externalLinkedRoot = makeTempDir("mgb-skill-linked-");
    const repoSkillsRoot = path.join(wsRoot, ".agents", "skills");

    writeSkillFile(builtinDir, "collide-skill", "Builtin collide desc");
    writeSkillFile(
      builtinDir,
      "manual-secret",
      "Manual only skill",
      "Body",
      "disable-model-invocation: true",
    );
    writeSkillFile(globalDir, "collide-skill", "Global collide desc");
    writeSkillFile(globalDir, "unassigned-global", "Hidden from worker unless assigned");
    const assignedGlobalDir = writeSkillFile(globalDir, "assigned-global", "Assigned global skill");
    mkdirSync(path.join(assignedGlobalDir, "scripts"), { recursive: true });
    const globalScript = path.join(assignedGlobalDir, "scripts", "check.mjs");
    writeFileSync(globalScript, 'console.log("ok");\n', "utf8");
    writeSkillFile(repoSkillsRoot, "collide-skill", "Repo collide desc");
    // Malformed entry on disk must be skipped without throwing
    mkdirSync(path.join(repoSkillsRoot, "bad-no-desc"), { recursive: true });
    writeFileSync(path.join(repoSkillsRoot, "bad-no-desc", "SKILL.md"), "---\nname: bad\n---\n");

    const linkedTargetDir = writeSkillFile(
      externalLinkedRoot,
      "linked-target",
      "Symlinked repo skill description",
    );
    symlinkSync(
      linkedTargetDir,
      path.join(repoSkillsRoot, "linked-target"),
      process.platform === "win32" ? "junction" : "dir",
    );

    const mgr = new SkillSessionManager({
      globalSkillsDir: globalDir,
      builtinSkillsDir: builtinDir,
    });
    const cp = mgr.prepareControlTurn({ threadId: "cp-1", workspaceRoots: [wsRoot] });
    const cpSkills = cp.loadedSkills ?? [];
    expect(cpSkills.filter((s) => s.name === "collide-skill")).toMatchObject([
      { origin: "repo", description: "Repo collide desc" },
    ]);
    expect(cpSkills.find((s) => s.name === "linked-target")?.origin).toBe("repo");
    expect(cpSkills.some((s) => s.name === "unassigned-global")).toBe(true);
    expect(cp.availableSkillsXml).not.toContain('name="manual-secret"');
    expect(cpSkills.some((s) => s.name === "manual-secret" && s.manualOnly)).toBe(true);

    const allowedPrefixes = [builtinDir, globalDir, wsRoot].map((d) => path.resolve(d));
    for (const s of cpSkills) {
      expect(allowedPrefixes.some((p) => path.resolve(s.skillDir).startsWith(p))).toBe(true);
    }

    const dp = mgr.prepareDataTurn({
      threadId: "dp-1",
      executionRootDir: wsRoot,
      topicWorkspacePath: wsRoot,
      explicitSkills: ["assigned-global", "collide-skill"],
    });
    const dpSkills = dp.promptFields.loadedSkills ?? [];
    expect(dpSkills.some((s) => s.name === "unassigned-global")).toBe(false);
    expect(dpSkills.some((s) => s.name === "assigned-global")).toBe(true);
    expect(dpSkills.find((s) => s.name === "collide-skill")?.origin).toBe("repo");

    const activated = new Set<string>();
    const expanded = expandLeadingSkillsForPrompt({
      text: "/skill:assigned-global Run verification",
      loadedSkills: dpSkills,
      activatedGlobalSkillDirs: activated,
    });
    expect(expanded.skillBlocks).toHaveLength(1);
    expect(expanded.displayText).toBe("Run verification");
    expect(isPathInsideActivatedSkillScripts(globalScript, [...activated])).toBe(true);

    // 1500-token budget cap prioritizes repo-00..repo-09 ahead of global-00..global-29
    const budgetGlobalDir = makeTempDir("mgb-budget-global-");
    const budgetWsRoot = makeTempDir("mgb-budget-ws-");
    const budgetRepoSkills = path.join(budgetWsRoot, ".agents", "skills");
    for (let i = 0; i < 10; i += 1) {
      const id = `repo-${String(i).padStart(2, "0")}`;
      writeSkillFile(
        budgetRepoSkills,
        id,
        `Repo skill ${id} deterministic governance policy and workflow verification checklist ${"alpha ".repeat(16).trim()}`,
      );
    }
    for (let i = 0; i < 30; i += 1) {
      const id = `global-${String(i).padStart(2, "0")}`;
      writeSkillFile(
        budgetGlobalDir,
        id,
        `Global skill ${id} extended diagnostic playbook and operational audit procedure ${"beta ".repeat(17).trim()}`,
      );
    }
    const capped = new SkillSessionManager({
      globalSkillsDir: budgetGlobalDir,
      builtinSkillsDir: null,
    }).prepareControlTurn({ threadId: "budget-cp", workspaceRoots: [budgetWsRoot] });
    const cappedXml = capped.availableSkillsXml ?? "";
    expect(estimateTextTokens(cappedXml)).toBeLessThanOrEqual(
      SkillPolicy.DEFAULT_SKILL_CATALOG_BUDGET_TOKENS,
    );
    expect(tokenizeMemoryText(cappedXml).length).toBeLessThanOrEqual(
      SkillPolicy.DEFAULT_SKILL_CATALOG_BUDGET_TOKENS,
    );
    const xmlNames = [...cappedXml.matchAll(/<skill name="([^"]+)"/g)].map((m) => m[1] ?? "");
    expect(xmlNames.length).toBeGreaterThanOrEqual(11);
    expect(xmlNames.length).toBeLessThan(40);
    expect(xmlNames.slice(0, 10)).toEqual(
      Array.from({ length: 10 }, (_, idx) => `repo-${String(idx).padStart(2, "0")}`),
    );
    expect(xmlNames[10]).toBe("global-00");
    expect(xmlNames).not.toContain("global-29");
  });

  it("strips frontmatter, truncates oversized bodies, blocks path/symlink escapes, and gates global scripts/ in runProjectScript", async () => {
    const globalDir = makeTempDir("mgb-skill-act-");
    const wsRoot = makeTempDir("mgb-skill-exec-ws-");
    const outsideDir = makeTempDir("mgb-skill-out-");
    const secretToken = "ULTRA_SECRET_OUTSIDE_TOKEN_99";
    const outsideSecret = path.join(outsideDir, "secret.txt");
    writeFileSync(outsideSecret, secretToken, "utf8");
    writeFileSync(path.join(outsideDir, "evil.mjs"), 'console.log("EVIL_EXECUTED");\n', "utf8");

    const skillDir = writeSkillFile(
      globalDir,
      "global-runner",
      "Global script runner pack",
      `Follow references/guide.md\n${"X".repeat(SkillPolicy.MAX_SKILL_BODY_CHARS + 600)}`,
    );
    mkdirSync(path.join(skillDir, "references", "node_modules", "pkg"), { recursive: true });
    mkdirSync(path.join(skillDir, "scripts"), { recursive: true });
    writeFileSync(path.join(skillDir, "references", "guide.md"), "# Guide Content V1", "utf8");
    writeFileSync(path.join(skillDir, "references", ".hidden.md"), "hidden", "utf8");
    writeFileSync(path.join(skillDir, "references", "node_modules", "pkg", "index.js"), "ignored");
    const refHelperScript = path.join(skillDir, "references", "helper.mjs");
    writeFileSync(refHelperScript, 'console.log("REF_HELPER");\n', "utf8");
    const globalRunScript = path.join(skillDir, "scripts", "run.mjs");
    writeFileSync(globalRunScript, 'console.log("GLOBAL_RUNNER_SCRIPT_OK");\n', "utf8");
    symlinkSync(
      outsideDir,
      path.join(skillDir, "references", "escape-dir"),
      process.platform === "win32" ? "junction" : "dir",
    );

    const repoEscapeDir = writeSkillFile(
      path.join(wsRoot, ".agents", "skills"),
      "repo-escape",
      "Escaping repo skill",
    );
    symlinkSync(
      outsideDir,
      path.join(repoEscapeDir, "scripts"),
      process.platform === "win32" ? "junction" : "dir",
    );

    const mgr = new SkillSessionManager({ globalSkillsDir: globalDir, builtinSkillsDir: null });
    const turnState = mgr.prepareDataTurn({
      threadId: "runner-w",
      executionRootDir: wsRoot,
      topicWorkspacePath: wsRoot,
      explicitSkills: ["global-runner"],
    });
    const { skillCatalog: catalog, activatedGlobalSkillDirs: activated } = turnState;

    const beforeActExec = await runProjectScript({
      rootDir: wsRoot,
      command: "node",
      args: [globalRunScript],
      activatedGlobalSkillDirs: [...activated],
    });
    expect(beforeActExec).toMatchObject({ ok: false, code: "invalid_path" });

    const mainAct = mgr.activateSkill({
      catalog,
      name: "global-runner",
      activatedGlobalSkillDirs: activated,
    });
    expect(mainAct.ok).toBe(true);
    if (mainAct.ok && mainAct.mode === "skill") {
      expect(mainAct.content.includes("description:")).toBe(false);
      expect([...mainAct.content].length).toBeLessThanOrEqual(SkillPolicy.MAX_SKILL_BODY_CHARS);
      expect(mainAct.truncated).toBe(true);
      expect(mainAct.resources.references).toEqual([
        "references/guide.md",
        "references/helper.mjs",
      ]);
      expect(mainAct.resources.scripts).toEqual(["scripts/run.mjs"]);
    }

    const resOk = mgr.activateSkill({
      catalog,
      name: "global-runner",
      resourcePath: "references/guide.md",
      activatedGlobalSkillDirs: activated,
    });
    expect(resOk).toMatchObject({ ok: true, mode: "resource", content: "# Guide Content V1" });

    for (const [badPath, expectedCode] of [
      ["../outside/secret.txt", "invalid_resource_path"],
      [outsideSecret, "invalid_resource_path"],
      ["references/escape-dir/secret.txt", "resource_outside_skill"],
    ] as const) {
      const blocked = mgr.activateSkill({
        catalog,
        name: "global-runner",
        resourcePath: badPath,
        activatedGlobalSkillDirs: activated,
      });
      expect(blocked).toMatchObject({ ok: false, code: expectedCode });
      expect(JSON.stringify(blocked)).not.toContain(secretToken);
    }

    const afterActExec = await runProjectScript({
      rootDir: wsRoot,
      command: "node",
      args: [globalRunScript],
      activatedGlobalSkillDirs: [...activated],
    });
    expect(afterActExec.ok).toBe(true);
    expect(afterActExec.stdout).toContain("GLOBAL_RUNNER_SCRIPT_OK");

    for (const forbiddenScript of [
      refHelperScript,
      path.join(skillDir, "SKILL.md"),
      path.join(repoEscapeDir, "scripts", "evil.mjs"),
    ]) {
      const blocked = await runProjectScript({
        rootDir: wsRoot,
        command: "node",
        args: [forbiddenScript],
        activatedGlobalSkillDirs: [...activated],
      });
      expect(blocked).toMatchObject({ ok: false, code: "invalid_path" });
    }
  });

  it("enforces Secretary/Coworker/Subagent skill exposure, Position-2 freeze with hot slash & incremental tail mounting, subagent anti-escalation, and todo_write lifecycle", async () => {
    const root = makeTempDir("mgb-skill-sessions-");
    const globalSkillsDir = path.join(root, "global-skills");
    const wsMain = path.join(root, "ws-main");
    const repoSkillsDir = path.join(wsMain, ".agents", "skills");
    mkdirSync(globalSkillsDir, { recursive: true });
    mkdirSync(repoSkillsDir, { recursive: true });

    writeSkillFile(
      globalSkillsDir,
      "global-only",
      "Global orchestration skill",
      "GLOBAL_ONLY_BODY",
    );
    writeSkillFile(
      globalSkillsDir,
      "global-extra",
      "Global extra review skill",
      "GLOBAL_EXTRA_BODY",
    );
    writeSkillFile(globalSkillsDir, "global-dag-a", "Global DAG node A skill", "GLOBAL_DAG_A_BODY");
    writeSkillFile(
      globalSkillsDir,
      "global-noise",
      "Unassigned noisy global skill",
      "GLOBAL_NOISE_BODY",
    );

    writeSkillFile(repoSkillsDir, "repo-only", "Repo baseline skill v1", "REPO_ONLY_BODY_V1");
    writeSkillFile(repoSkillsDir, "skill-a", "First chained repo skill", "SKILL_A_SECRET_BODY");
    writeSkillFile(repoSkillsDir, "skill-b", "Second chained repo skill", "SKILL_B_SECRET_BODY");

    const skillSessions = new SkillSessionManager({ globalSkillsDir });

    expect(policyView.secretaryToolIds.includes("activate_skill")).toBe(false);
    expect(policyView.secretaryToolIds.includes("todo_write")).toBe(false);

    const controlPublicSkills = skillSessions.listSessionSkills({
      plane: "control",
      workspaceRoot: null,
    });
    expect(controlPublicSkills.some((s) => s.name === "global-only" && s.origin === "global")).toBe(
      true,
    );
    expect(
      controlPublicSkills.some(
        (s) => s.name === "in-your-own-words" && s.origin === "builtin" && s.manualOnly === true,
      ),
    ).toBe(true);
    expect(
      controlPublicSkills.some(
        (s) => s.name === "daily-brief" && s.origin === "builtin" && s.manualOnly === false,
      ),
    ).toBe(true);
    expect(controlPublicSkills.some((s) => s.name === "repo-only")).toBe(false);
    const controlJson = JSON.stringify(controlPublicSkills);
    expect(controlJson).not.toContain("skillDir");
    expect(controlJson).not.toContain("skillFilePath");
    expect(controlJson).not.toContain(globalSkillsDir);

    const dataPublicSkills = skillSessions.listSessionSkills({
      plane: "data",
      workspaceRoot: wsMain,
    });
    expect(dataPublicSkills.some((s) => s.name === "repo-only" && s.origin === "repo")).toBe(true);
    expect(dataPublicSkills.some((s) => s.name === "global-only" && s.origin === "global")).toBe(
      true,
    );
    expect(
      dataPublicSkills.some(
        (s) => s.name === "skill-creator" && s.origin === "builtin" && s.manualOnly === true,
      ),
    ).toBe(true);
    expect(JSON.stringify(dataPublicSkills)).not.toContain("skillFilePath");

    let secretaryWireTools: string[] = [];
    let secretarySlashTail = "";
    let coworkerWireTools: string[] = [];
    let subagentWireTools: string[] = [];
    const freezePos2Hashes: string[] = [];
    let hotSlashTurnTail = "";
    let chainedTurnPos2 = "";
    let chainedTurnTail = "";
    let postChainedAllWireText = "";
    let dispatchedGlobalPos2 = "";
    const reusePos2Hashes: string[] = [];
    let reuseTurn2Tail = "";
    let reuseTurn2ActivateRes: Record<string, unknown> | null = null;
    let reuseTurn3Tail = "";
    let subInheritGoodRes: Record<string, unknown> | null = null;
    let subInheritNoiseRes: Record<string, unknown> | null = null;
    let subForgedNoiseWireText = "";
    let subForgedNoiseActivateRes: Record<string, unknown> | null = null;
    const duplicateTodoResults: string[] = [];
    let todosObservedAtTurnCStart: unknown = null;

    let mainTopicId = "";
    let scopingTopicId = "";
    let reusedWorkerId = "";
    let todoWorkerId = "";

    const host = "skill-sessions-openai.local";
    const env: NodeJS.ProcessEnv = {
      AI_MODE: "live",
      OPENAI_BASE_URL: `http://${host}/v1`,
      OPENAI_API_KEY: "skill-key",
      OPENAI_MODEL: "skill-sessions-model",
      DESK_SANDBOX_ROOT: path.join(root, "sandboxes"),
      DESK_LLM_STREAM_MAX_RETRIES: "0",
      DESK_LLM_RETRY_BASE_MS: "0",
    };

    const workspaceHooks: WorkspaceToolHooks = {
      listProjectFiles: (_tid, wp) =>
        isBoundWorkspaceDir(wp)
          ? { ok: true, entries: listWorkspaceTree(wp) }
          : { ok: false, code: "workspace_not_bound" },
      readProjectFile: (_tid, wp, relPath, options) =>
        isBoundWorkspaceDir(wp)
          ? readWorkspaceFileRange(wp, relPath, options)
          : { ok: false, code: "workspace_not_bound" },
      writeProjectFile: (_tid, wp, relPath, content) =>
        isBoundWorkspaceDir(wp)
          ? writeWorkspaceFile(wp, relPath, content)
          : { ok: false, code: "workspace_not_bound" },
      editProjectFile: (_tid, wp, input) =>
        isBoundWorkspaceDir(wp)
          ? editWorkspaceFile(wp, input.path, input)
          : { ok: false, code: "workspace_not_bound" },
      grepProjectFiles: (_tid, wp, input) =>
        isBoundWorkspaceDir(wp)
          ? grepWorkspaceFiles(wp, input)
          : { ok: false, code: "workspace_not_bound" },
      findProjectFiles: (_tid, wp, input) =>
        isBoundWorkspaceDir(wp)
          ? findWorkspaceFiles(wp, input)
          : { ok: false, code: "workspace_not_bound" },
      runProjectScript: async (wp, input) => {
        const rootDir = input.executionRootDir ?? wp;
        if (!isBoundWorkspaceDir(rootDir)) return { ok: false, code: "workspace_not_bound" };
        const res = await runProjectScript({
          rootDir,
          command: input.command,
          ...(input.args ? { args: input.args } : {}),
          ...(input.cwd ? { cwd: input.cwd } : {}),
          ...(input.timeoutMs !== undefined ? { timeoutMs: input.timeoutMs } : {}),
          ...(input.signal ? { signal: input.signal } : {}),
          ...(input.readonlyMounts ? { readonlyMounts: input.readonlyMounts } : {}),
          ...(input.activatedGlobalSkillDirs
            ? { activatedGlobalSkillDirs: input.activatedGlobalSkillDirs }
            : {}),
          env,
        });
        return {
          ...res,
          postExecTreeSha256: computeManifestTreeSha256(scanWorkspaceManifest(rootDir)),
        };
      },
    };

    let fx!: ReturnType<typeof createNarrowRuntimeContextFixture>;
    let engine!: ReturnType<typeof createSessionTurnEngine>;

    globalThis.fetch = async (input: string | URL | Request, init?: RequestInit) => {
      const rawUrl =
        typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (new URL(rawUrl).hostname !== host) return origFetch(input, init);

      const headers = new Headers(init?.headers ?? (input instanceof Request ? input.headers : {}));
      const sessionHdr = headers.get("x-magpie-session") ?? "";
      const bodyStr =
        typeof init?.body === "string"
          ? init.body
          : init?.body instanceof Uint8Array
            ? new TextDecoder().decode(init.body)
            : input instanceof Request
              ? await input.clone().text()
              : "";
      const req = (bodyStr ? JSON.parse(bodyStr) : {}) as WireReq;
      const msgs = req.messages ?? [];
      const fullWireText = msgs.map(readMsgText).join("\n");
      const toolMsgs = getCurrentTurnToolMessages(msgs);
      const lastRaw = extractLastUserRaw(msgs);
      const lastDecoded = extractLastUserDecoded(msgs);
      const pos2Xml = readMsgText(msgs[1]);

      if (sessionHdr === "desk:secretary") {
        secretaryWireTools = getToolNames(req);
        if (lastDecoded.includes("SEC_DISPATCH_WITH_SKILLS")) {
          secretarySlashTail = lastRaw;
          return toolMsgs.length === 0
            ? sseTools([
                {
                  name: "dispatch_worker",
                  args: {
                    topicId: scopingTopicId,
                    brief: "带技能派发专员",
                    prompt: "WORKER_DISPATCHED_GLOBAL_SCOPING",
                    skills: ["global-extra"],
                  },
                },
              ])
            : sseText("已派发带技能组合的驻场同事。");
        }
        if (lastDecoded.includes("SEC_REUSE_WORKER_ADD_GLOBAL")) {
          return toolMsgs.length === 0
            ? sseTools([
                {
                  name: "dispatch_worker",
                  args: {
                    topicId: mainTopicId,
                    workerSessionId: reusedWorkerId,
                    brief: "复用同事增量挂载技能",
                    prompt: "REUSED_TURN_2_ACTIVATE_DAG_A",
                    skills: ["global-dag-a"],
                  },
                },
              ])
            : sseText("已向原驻场同事增量授权 global-dag-a。");
        }
        return sseText("秘书收到回传动态。");
      }

      if (lastDecoded.includes("FREEZE_TURN_1")) {
        coworkerWireTools = getToolNames(req);
        freezePos2Hashes.push(sha256Hex(pos2Xml));
        return sseText("首轮前缀已冻结。");
      }
      if (lastDecoded.includes("执行热加载核查")) {
        freezePos2Hashes.push(sha256Hex(pos2Xml));
        hotSlashTurnTail = lastRaw;
        return sseText("热新增技能已在尾部展开。");
      }
      if (lastDecoded.includes("请完成双技能核查")) {
        chainedTurnPos2 = pos2Xml;
        chainedTurnTail = lastRaw;
        return sseText("双技能瞬态展开完毕。");
      }
      if (lastDecoded.includes("FOLLOWUP_AFTER_CHAINED")) {
        postChainedAllWireText = fullWireText;
        return sseText("次轮不重放瞬态技能正文。");
      }
      if (lastDecoded.includes("WORKER_DISPATCHED_GLOBAL_SCOPING")) {
        dispatchedGlobalPos2 = pos2Xml;
        return sseText("已核对派发技能目录范围。");
      }
      if (lastDecoded.includes("REUSED_TURN_1_BASE")) {
        reusePos2Hashes.push(sha256Hex(pos2Xml));
        return sseText("复用会话第 1 轮完成。");
      }
      if (lastDecoded.includes("REUSED_TURN_2_ACTIVATE_DAG_A")) {
        if (toolMsgs.length === 0) {
          reusePos2Hashes.push(sha256Hex(pos2Xml));
          reuseTurn2Tail = lastRaw;
          return sseTools([{ name: "activate_skill", args: { name: "global-dag-a" } }]);
        }
        reuseTurn2ActivateRes = JSON.parse(readMsgText(toolMsgs[0])) as Record<string, unknown>;
        return sseText("复用会话第 2 轮已激活增量技能。");
      }
      if (lastDecoded.includes("REUSED_TURN_3_DIRECT_SLASH")) {
        reusePos2Hashes.push(sha256Hex(pos2Xml));
        reuseTurn3Tail = lastRaw;
        return sseText("复用会话第 3 轮尾部斜杠挂载完成。");
      }
      if (lastDecoded.includes("REUSED_TURN_4_SPAWN_INHERIT")) {
        return toolMsgs.length === 0
          ? sseTools([
              {
                name: "spawn_subagent",
                args: {
                  agentType: "scout",
                  brief: "核查子代理继承技能",
                  prompt: "SUBAGENT_INHERIT_PROBE",
                },
              },
            ])
          : sseText("子代理继承核查完成。");
      }
      if (lastDecoded.includes("SUBAGENT_INHERIT_PROBE")) {
        subagentWireTools = getToolNames(req);
        if (toolMsgs.length === 0) {
          return sseTools([
            { name: "activate_skill", args: { name: "global-dag-a" } },
            { name: "activate_skill", args: { name: "global-noise" } },
          ]);
        }
        subInheritGoodRes = JSON.parse(readMsgText(toolMsgs[0])) as Record<string, unknown>;
        subInheritNoiseRes = JSON.parse(readMsgText(toolMsgs[1])) as Record<string, unknown>;
        return sseText("子代理完成授权与未授权技能对比。");
      }
      if (lastDecoded.includes("REUSED_TURN_5_SPAWN_FORGED")) {
        return toolMsgs.length === 0
          ? sseTools([
              {
                name: "spawn_subagent",
                args: {
                  agentType: "scout",
                  brief: "防伪造越权探测",
                  prompt: "/skill:global-noise SUBAGENT_FORGED_PROBE",
                },
              },
            ])
          : sseText("防伪造越权核查完成。");
      }
      if (lastDecoded.includes("SUBAGENT_FORGED_PROBE")) {
        if (toolMsgs.length === 0) {
          subForgedNoiseWireText = fullWireText;
          return sseTools([{ name: "activate_skill", args: { name: "global-noise" } }]);
        }
        subForgedNoiseActivateRes = JSON.parse(readMsgText(toolMsgs[0])) as Record<string, unknown>;
        return sseText("未授权斜杠技能未展开且激活被拒。");
      }

      if (lastDecoded.includes("TODO_TURN_A_IDEMPOTENT")) {
        const payload = {
          todos: [
            { id: "t1", text: "步骤一：读取规范", status: "done" },
            { id: "t2", text: "步骤二：编写实现", status: "in_progress" },
          ],
        };
        if (toolMsgs.length === 0) return sseTools([{ name: "todo_write", args: payload }]);
        if (toolMsgs.length === 1) {
          duplicateTodoResults.push(readMsgText(toolMsgs[0]));
          return sseTools([{ name: "todo_write", args: payload }]);
        }
        duplicateTodoResults.push(readMsgText(toolMsgs[1]));
        return sseText("首轮残留进行中待办已保存。");
      }
      if (lastDecoded.includes("TODO_TURN_B_ALL_DONE")) {
        return toolMsgs.length === 0
          ? sseTools([
              {
                name: "todo_write",
                args: {
                  todos: [
                    { id: "t1", text: "步骤一：读取规范", status: "done" },
                    { id: "t2", text: "步骤二：编写实现", status: "completed" },
                  ],
                },
              },
            ])
          : sseText("全部待办已完成。");
      }
      if (lastDecoded.includes("TODO_TURN_C_SEED_STALE")) {
        if (toolMsgs.length === 0) {
          todosObservedAtTurnCStart = fx.store.tasks.get(todoWorkerId)?.todos ?? [];
          return sseTools([
            {
              name: "todo_write",
              args: { todos: [{ id: "t1", text: "旧任务残留进行中", status: "in_progress" }] },
            },
          ]);
        }
        return sseText("写下待清理残留待办。");
      }
      if (lastDecoded.includes("TODO_TURN_D_NO_TODO_CALL")) {
        return sseText("本轮未调用 todo_write 正常完结。");
      }
      return sseText("ok");
    };

    const driver = createAgentTurnDriver({
      env,
      capabilityRegistry: createTopicCapabilityRegistry(
        (tid) => fx.store.getTopicCapabilityPackIds(tid),
        policyView,
      ),
      tools,
      workspaceHooks,
    });
    fx = createNarrowRuntimeContextFixture({
      driver,
      env,
      workspaceHooks,
      skillSessions,
      onDrainMailbox: (target) => engine.drainMailbox(target),
      onSpawnDelegatedTurn: (wid, task, owner, opts) =>
        engine.spawnDelegatedTurn(wid, task, owner, opts),
      onTurnSettled: async (threadId, status) => {
        await settleSubagentTurnOp(fx.ctx, threadId, status);
      },
    });
    fixtures.push(fx);
    engine = createSessionTurnEngine(fx.ctx);

    const waitForPredicate = async (predicate: () => boolean): Promise<void> => {
      if (predicate()) return;
      const ac = new AbortController();
      const cursor = fx.events.cursor();
      try {
        for await (const _evt of fx.events.follow(cursor, ac.signal)) {
          if (predicate()) {
            ac.abort();
            return;
          }
        }
      } finally {
        ac.abort();
      }
    };
    const waitThreadIdle = (threadId: string) =>
      waitForPredicate(() =>
        fx.store.transaction(() => fx.store.getActiveRunId(threadId) === null, "BEGIN"),
      );

    const mainTopic = fx.ctx.createTopic({
      title: "Skills & Todo Topic",
      workspacePath: wsMain,
      autoDispatch: true,
      capabilityPackIds: [...CAPABILITY_PACK_IDS],
    });
    mainTopicId = mainTopic.id;

    // Position-2 freeze vs hot disk addition
    const freezeWorker = fx.store.createWorkerSession({
      topicId: mainTopic.id,
      name: "FreezeWorker",
    });
    await engine.sendMessage(freezeWorker.id, {
      submissionId: randomUUID(),
      text: "FREEZE_TURN_1",
    });
    await waitThreadIdle(freezeWorker.id);
    expect(coworkerWireTools).toContain("activate_skill");
    expect(coworkerWireTools).toContain("todo_write");
    expect(freezePos2Hashes).toHaveLength(1);

    writeSkillFile(repoSkillsDir, "repo-only", "Repo baseline skill MUTATED_V2", "REPO_ONLY_V2");
    const future = new Date(Date.now() + 5_000);
    utimesSync(path.join(repoSkillsDir, "repo-only", "SKILL.md"), future, future);
    writeSkillFile(repoSkillsDir, "aaa-new-skill", "Alphabetically first hot skill", "AAA_BODY");
    writeSkillFile(repoSkillsDir, "hot-added-skill", "Hot added repo skill", "HOT_ADDED_MARKER");
    utimesSync(repoSkillsDir, future, future);

    expect(
      skillSessions
        .listSessionSkills({ plane: "data", workspaceRoot: wsMain })
        .some((s) => s.name === "hot-added-skill"),
    ).toBe(true);

    await engine.sendMessage(freezeWorker.id, {
      submissionId: randomUUID(),
      text: "/skill:hot-added-skill 执行热加载核查",
    });
    await waitThreadIdle(freezeWorker.id);
    expect(freezePos2Hashes).toHaveLength(2);
    expect(freezePos2Hashes[1]).toBe(freezePos2Hashes[0]);
    expect(hotSlashTurnTail).toContain('<skill name="hot-added-skill" origin="repo">');
    expect(hotSlashTurnTail).toContain("HOT_ADDED_MARKER");

    // Chained /skill:skill-a /skill:skill-b transient expansion
    const chainWorker = fx.store.createWorkerSession({
      topicId: mainTopic.id,
      name: "ChainWorker",
    });
    const rawChainInput = "/skill:skill-a /skill:skill-b 请完成双技能核查";
    await engine.sendMessage(chainWorker.id, { submissionId: randomUUID(), text: rawChainInput });
    await waitThreadIdle(chainWorker.id);

    expect(chainedTurnPos2).toContain("<available_skills>");
    expect(chainedTurnPos2).not.toContain('name="in-your-own-words"');
    expect(chainedTurnPos2).not.toContain('name="skill-creator"');
    expect(chainedTurnPos2).not.toContain("SKILL_A_SECRET_BODY");
    expect(chainedTurnPos2).not.toContain("SKILL_B_SECRET_BODY");

    const idxSkillA = chainedTurnTail.indexOf('<skill name="skill-a" origin="repo">');
    const idxSkillB = chainedTurnTail.indexOf('<skill name="skill-b" origin="repo">');
    const idxTask = chainedTurnTail.indexOf("<task>请完成双技能核查</task>");
    expect(idxSkillA).toBeGreaterThanOrEqual(0);
    expect(idxSkillB).toBeGreaterThan(idxSkillA);
    expect(idxTask).toBeGreaterThan(idxSkillB);
    expect(chainedTurnTail).toContain("SKILL_A_SECRET_BODY");
    expect(chainedTurnTail).toContain("SKILL_B_SECRET_BODY");
    expect(fx.store.listMessages(chainWorker.id).find((m) => m.author === "user")?.text).toBe(
      rawChainInput,
    );

    await engine.sendMessage(chainWorker.id, {
      submissionId: randomUUID(),
      text: "FOLLOWUP_AFTER_CHAINED",
    });
    await waitThreadIdle(chainWorker.id);
    expect(postChainedAllWireText).not.toContain("SKILL_A_SECRET_BODY");
    expect(postChainedAllWireText).not.toContain("SKILL_B_SECRET_BODY");

    // Secretary /skill:global-only + dispatch_worker(skills: ["global-extra"]) scoping
    const scopingTopic = fx.ctx.createTopic({
      title: "Dispatched Global Skill Scoping Topic",
      workspacePath: wsMain,
      autoDispatch: true,
      capabilityPackIds: [...CAPABILITY_PACK_IDS],
    });
    scopingTopicId = scopingTopic.id;
    await engine.sendMessage("secretary", {
      submissionId: randomUUID(),
      topicId: scopingTopic.id,
      text: "/skill:global-only SEC_DISPATCH_WITH_SKILLS",
    });
    await waitForPredicate(
      () =>
        dispatchedGlobalPos2.length > 0 &&
        fx.store.getActiveRunId("secretary") === null &&
        !fx.store.hasRunningWorkerOrExecOnTopic(scopingTopic.id),
    );
    expect(secretaryWireTools).not.toContain("activate_skill");
    expect(secretaryWireTools).not.toContain("todo_write");
    expect(secretarySlashTail).toContain('<skill name="global-only" origin="global">');
    expect(secretarySlashTail).toContain("GLOBAL_ONLY_BODY");
    expect(dispatchedGlobalPos2).toContain('name="repo-only"');
    expect(dispatchedGlobalPos2).toContain('name="global-only"');
    expect(dispatchedGlobalPos2).toContain('name="global-extra"');
    expect(dispatchedGlobalPos2).not.toContain('name="global-noise"');
    expect(dispatchedGlobalPos2).not.toContain('name="global-dag-a"');

    // Reused coworker incremental tail mounting + subagent inheritance & anti-escalation
    const reusedWorker = fx.store.createWorkerSession({
      topicId: mainTopic.id,
      name: "ReusedCoworker",
    });
    reusedWorkerId = reusedWorker.id;
    await engine.sendMessage(reusedWorker.id, {
      submissionId: randomUUID(),
      text: "REUSED_TURN_1_BASE",
    });
    await waitThreadIdle(reusedWorker.id);
    expect(reusePos2Hashes).toHaveLength(1);

    await engine.sendMessage("secretary", {
      submissionId: randomUUID(),
      topicId: mainTopic.id,
      text: "SEC_REUSE_WORKER_ADD_GLOBAL",
    });
    await waitForPredicate(
      () =>
        reuseTurn2ActivateRes !== null &&
        fx.store.getActiveRunId("secretary") === null &&
        fx.store.getActiveRunId(reusedWorker.id) === null,
    );
    expect(reusePos2Hashes).toHaveLength(2);
    expect(reusePos2Hashes[1]).toBe(reusePos2Hashes[0]);
    expect(reuseTurn2Tail).toContain('name="global-dag-a"');
    expect((reuseTurn2ActivateRes as Record<string, unknown> | null)?.ok).toBe(true);

    await engine.sendMessage(reusedWorker.id, {
      submissionId: randomUUID(),
      text: "/skill:global-extra REUSED_TURN_3_DIRECT_SLASH",
    });
    await waitThreadIdle(reusedWorker.id);
    expect(reusePos2Hashes).toHaveLength(3);
    expect(reusePos2Hashes[2]).toBe(reusePos2Hashes[0]);
    expect(reuseTurn3Tail).toContain('<skill name="global-extra" origin="global">');
    expect(reuseTurn3Tail).toContain("GLOBAL_EXTRA_BODY");

    await engine.sendMessage(reusedWorker.id, {
      submissionId: randomUUID(),
      text: "REUSED_TURN_4_SPAWN_INHERIT",
    });
    await waitThreadIdle(reusedWorker.id);
    expect(subagentWireTools).toContain("activate_skill");
    expect(subagentWireTools).not.toContain("todo_write");
    expect((subInheritGoodRes as Record<string, unknown> | null)?.ok).toBe(true);
    expect(subInheritNoiseRes as Record<string, unknown> | null).toMatchObject({
      ok: false,
      code: "skill_not_found",
    });

    await engine.sendMessage(reusedWorker.id, {
      submissionId: randomUUID(),
      text: "REUSED_TURN_5_SPAWN_FORGED",
    });
    await waitThreadIdle(reusedWorker.id);
    expect(subForgedNoiseWireText).not.toContain("GLOBAL_NOISE_BODY");
    expect(subForgedNoiseWireText).not.toContain('<skill name="global-noise"');
    expect(subForgedNoiseActivateRes as Record<string, unknown> | null).toMatchObject({
      ok: false,
      code: "skill_not_found",
    });

    // Cross-turn todo_write lifecycle
    const todoWorker = fx.store.createWorkerSession({
      topicId: mainTopic.id,
      name: "TodoLifecycleWorker",
    });
    todoWorkerId = todoWorker.id;
    await engine.sendMessage(todoWorker.id, {
      submissionId: randomUUID(),
      text: "TODO_TURN_A_IDEMPOTENT",
    });
    await waitThreadIdle(todoWorker.id);
    expect(duplicateTodoResults).toHaveLength(2);
    expect(duplicateTodoResults[0]).toContain("Updated todos (1/2 done, active: t2)");
    expect(duplicateTodoResults[1]).toContain("Updated todos (1/2 done, active: t2)");
    expect(fx.store.tasks.get(todoWorker.id)?.todos?.map((t) => t.status)).toEqual([
      "done",
      "in_progress",
    ]);

    await engine.sendMessage(todoWorker.id, {
      submissionId: randomUUID(),
      text: "TODO_TURN_B_ALL_DONE",
    });
    await waitThreadIdle(todoWorker.id);
    expect(fx.store.tasks.get(todoWorker.id)?.todos?.every((t) => t.status === "done")).toBe(true);

    await engine.sendMessage(todoWorker.id, {
      submissionId: randomUUID(),
      text: "TODO_TURN_C_SEED_STALE",
    });
    await waitThreadIdle(todoWorker.id);
    expect(todosObservedAtTurnCStart).toEqual([]);
    expect(fx.store.tasks.get(todoWorker.id)?.todos).toHaveLength(1);

    await engine.sendMessage(todoWorker.id, {
      submissionId: randomUUID(),
      text: "TODO_TURN_D_NO_TODO_CALL",
    });
    await waitThreadIdle(todoWorker.id);
    expect(fx.store.tasks.get(todoWorker.id)?.todos).toEqual([]);
  });
});
