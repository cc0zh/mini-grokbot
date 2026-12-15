import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  CAPABILITY_PACK_IDS,
  DEFAULT_SKILL_CATALOG_BUDGET_TOKENS,
  estimateTextTokens,
} from "../../../dist/contracts/index.js";
import { createTopicCapabilityRegistry } from "../../../dist/governance/capabilities.js";
import { SkillPolicy } from "../../../dist/governance/skill-policy.js";
import { TodoPolicy } from "../../../dist/governance/todo-policy.js";
import { createToolGate } from "../../../dist/governance/tool-gate.js";
import { buildContextWindowTelemetry } from "../../../dist/runtime/context-telemetry.js";
import { projectDockedTodoTracker } from "../../../dist/web/state/docked-todo-projection.js";
import { formatBlockedToolAttempts } from "../../../dist/web/state/message-formatters.js";
import {
  applySlashSkillCompletion,
  filterSlashSkillCandidates,
  matchLeadingSlashSkill,
} from "../../../dist/web/state/slash-skill-completion.js";
import { runProperty } from "../pbt-harness.mjs";

const rootDir = fileURLToPath(new URL("../../../", import.meta.url));

function verifyTodoNormalizationProperty() {
  const rawStatuses = ["pending", "in_progress", "done", "completed"];

  runProperty(
    "todo-policy-deterministic-normalization",
    64,
    (rng, idx) => {
      const count = idx === 0 ? 0 : Math.floor(rng() * 18);
      const items = [];
      for (let i = 0; i < count; i += 1) {
        const blank = rng() < 0.2;
        const longText = rng() < 0.25 ? "步骤".repeat(80) : `Step ${idx}-${i}`;
        const dupId = rng() < 0.35 ? "t1" : rng() < 0.3 ? undefined : `custom-${i}`;
        const status = rawStatuses[Math.floor(rng() * rawStatuses.length)];
        items.push({
          id: dupId,
          text: blank ? "   \t\n  " : `  ${longText}  `,
          status,
        });
      }
      return { items };
    },
    ({ items }) => {
      const normalized = TodoPolicy.normalizeTodoWriteInput(items);
      assert(Array.isArray(normalized));
      assert(normalized.length <= 10, `expected <= 10 todos, got ${normalized.length}`);

      const seenIds = new Set();
      let inProgressCount = 0;
      for (const item of normalized) {
        assert(item.id.length > 0 && !seenIds.has(item.id), `duplicate or empty id: ${item.id}`);
        seenIds.add(item.id);
        assert(
          item.text.length > 0 && item.text.length <= 120,
          `invalid text len: ${item.text.length}`,
        );
        assert(
          item.status === "pending" || item.status === "in_progress" || item.status === "done",
          `unexpected normalized status: ${item.status}`,
        );
        if (item.status === "in_progress") inProgressCount += 1;
      }
      assert(inProgressCount <= 1, `expected at most 1 in_progress, got ${inProgressCount}`);

      // Verify first in_progress is preserved when any non-blank item had in_progress within cap
      const nonBlankCapped = items
        .map((it) => ({ ...it, text: it.text.trim() }))
        .filter((it) => it.text.length > 0)
        .slice(0, 10);
      const firstInProgressIdx = nonBlankCapped.findIndex((it) => it.status === "in_progress");
      if (firstInProgressIdx >= 0) {
        assert.equal(normalized[firstInProgressIdx]?.status, "in_progress");
        for (let i = firstInProgressIdx + 1; i < normalized.length; i += 1) {
          assert.notEqual(normalized[i]?.status, "in_progress");
        }
      }

      // Summary formatting never throws
      const summary = TodoPolicy.formatTodoWriteSummary(normalized);
      assert(typeof summary === "string" && summary.length > 0);
      if (normalized.length === 0) {
        assert.equal(TodoPolicy.isTodoListAllDone(normalized), false);
      } else {
        const expectedAllDone = normalized.every((t) => t.status === "done");
        assert.equal(TodoPolicy.isTodoListAllDone(normalized), expectedAllDone);
      }
    },
  );
}

function verifyDockedTodoHonestProjectionProperty() {
  const workerStates = ["running", "idle", "done", "error", "stalled", "paused"];
  const todoStatuses = ["pending", "in_progress", "done"];

  runProperty(
    "docked-todo-honest-terminal-projection",
    48,
    (rng) => {
      const workerState = workerStates[Math.floor(rng() * workerStates.length)];
      const count = 1 + Math.floor(rng() * 5);
      const todos = [];
      for (let i = 0; i < count; i += 1) {
        todos.push({
          id: `t${i + 1}`,
          text: `Task ${i + 1}`,
          status: todoStatuses[Math.floor(rng() * todoStatuses.length)],
        });
      }
      const hasActiveWorkflow = rng() < 0.2;
      return { workerState, todos, hasActiveWorkflow };
    },
    ({ workerState, todos, hasActiveWorkflow }) => {
      const workflows = hasActiveWorkflow
        ? [{ id: "wf-1", status: "running", title: "wf", nodes: [], edges: [] }]
        : [];
      const proj = projectDockedTodoTracker({
        workflows,
        taskMeta: { todos },
        workerState,
        subagents: [],
      });

      if (hasActiveWorkflow) {
        assert.equal(proj.visible, false);
        assert.equal(proj.mode, "none");
        return;
      }

      assert.equal(proj.visible, true);
      const allDone = todos.every((t) => t.status === "done");
      const doneCount = todos.filter((t) => t.status === "done").length;

      if (allDone) {
        assert.equal(proj.mode, "completed");
        assert.equal(proj.statusSummary, `✓ 已完成 ${doneCount}/${todos.length}`);
      } else if (workerState === "running") {
        assert.equal(proj.mode, "running");
        assert.equal(proj.workerRunning, true);
        for (let i = 0; i < todos.length; i += 1) {
          if (todos[i].status === "in_progress") {
            assert.equal(proj.steps[i].status, "active");
          }
        }
      } else {
        assert.equal(proj.mode, "unfinished");
        assert.equal(proj.workerRunning, false);
        assert.equal(proj.statusSummary, `已完成 ${doneCount}/${todos.length} · 未完结`);
        // Never project active spinner when workerState !== "running"
        for (const step of proj.steps) {
          assert.notEqual(step.status, "active");
        }
        for (let i = 0; i < todos.length; i += 1) {
          if (todos[i].status === "in_progress") {
            assert.equal(proj.steps[i].status, "unfinished");
          }
        }
      }
    },
  );
}

function verifySlashSkillCompletionProperty() {
  const skills = [
    { name: "deploy-check", description: "Repo deploy", origin: "repo", manualOnly: false },
    { name: "skill-creator", description: "Create skill", origin: "builtin", manualOnly: true },
    { name: "daily-brief", description: "Daily brief", origin: "builtin", manualOnly: false },
    { name: "global-helper", description: "Global helper", origin: "global", manualOnly: false },
  ];

  // Deterministic negative counterexamples (paths, URLs, division, mid-sentence slash)
  const negativeInputs = [
    "/src/web/foo.ts",
    "/a/b",
    "https://example.com/skill:foo",
    "a / b",
    "请看 /skill:daily-brief",
    "hello /",
    "/skill:daily-brief ",
    "/skill:daily-brief extra",
  ];
  for (const input of negativeInputs) {
    assert.equal(
      matchLeadingSlashSkill(input),
      null,
      `expected null slash match for negative input: ${JSON.stringify(input)}`,
    );
  }

  // Positive cases & completion invariants
  runProperty(
    "slash-skill-leading-match-and-completion",
    40,
    (rng) => {
      const ws = rng() < 0.4 ? "  " : "";
      const withPrefix = rng() < 0.5;
      const picked = skills[Math.floor(rng() * skills.length)];
      const queryLen = Math.floor(rng() * (picked.name.length + 1));
      const query = picked.name.slice(0, queryLen);
      const trailing = rng() < 0.4 ? "后续说明" : "";
      const before = `${ws}/${withPrefix ? "skill:" : ""}${query}`;
      return { before, trailing, picked, query, ws };
    },
    ({ before, trailing, picked, query, ws }) => {
      const match = matchLeadingSlashSkill(before);
      assert(match !== null, `expected match for ${JSON.stringify(before)}`);
      assert.equal(match.query, query);

      const candidates = filterSlashSkillCandidates(skills, match.query);
      assert(
        candidates.some((s) => s.name === picked.name),
        `expected ${picked.name} in filtered candidates for query=${query}`,
      );

      const draft = `${before}${trailing}`;
      const { nextDraft, nextCursorPos } = applySlashSkillCompletion(
        draft,
        before.length,
        picked.name,
      );
      assert.equal(nextDraft, `${ws}/skill:${picked.name} ${trailing}`);
      assert.equal(nextCursorPos, `${ws}/skill:${picked.name} `.length);
      // After completion (with trailing space), leading slash match must close
      assert.equal(matchLeadingSlashSkill(nextDraft.slice(0, nextCursorPos)), null);
    },
  );
}

function verifyThreeTierSkillPrecedenceAndBudget() {
  // 1. Override precedence: repo > global > builtin
  const sameName = [
    {
      name: "shared-skill",
      description: "builtin version",
      origin: "builtin",
      manualOnly: false,
      skillDir: "/tmp/builtin/shared-skill",
      skillFilePath: "/tmp/builtin/shared-skill/SKILL.md",
    },
    {
      name: "shared-skill",
      description: "global version",
      origin: "global",
      manualOnly: false,
      skillDir: "/tmp/global/shared-skill",
      skillFilePath: "/tmp/global/shared-skill/SKILL.md",
    },
    {
      name: "shared-skill",
      description: "repo version",
      origin: "repo",
      manualOnly: false,
      skillDir: "/tmp/repo/shared-skill",
      skillFilePath: "/tmp/repo/shared-skill/SKILL.md",
    },
  ];
  const merged = SkillPolicy.buildSkillCatalog(sameName, {
    budgetTokens: DEFAULT_SKILL_CATALOG_BUDGET_TOKENS,
  });
  assert.equal(merged.skills.length, 1);
  assert.equal(merged.skills[0].origin, "repo");
  assert.equal(merged.skills[0].description, "repo version");

  const globalOverBuiltin = SkillPolicy.buildSkillCatalog([sameName[0], sameName[1]], {
    budgetTokens: DEFAULT_SKILL_CATALOG_BUDGET_TOKENS,
  });
  assert.equal(globalOverBuiltin.skills.length, 1);
  assert.equal(globalOverBuiltin.skills[0].origin, "global");

  // 2. Budget allocation order: repo -> builtin -> global, and manualOnly takes 0 XML tokens
  const manyGlobalSkills = Array.from({ length: 40 }, (_, i) => ({
    name: `global-flood-${String(i).padStart(2, "0")}`,
    description: `Flood global skill description number ${i} ${"x".repeat(160)}`,
    origin: "global",
    manualOnly: false,
    skillDir: `/tmp/global/flood-${i}`,
    skillFilePath: `/tmp/global/flood-${i}/SKILL.md`,
  }));
  const coreSkills = [
    {
      name: "repo-core",
      description: "Repo core skill",
      origin: "repo",
      manualOnly: false,
      skillDir: "/tmp/repo/repo-core",
      skillFilePath: "/tmp/repo/repo-core/SKILL.md",
    },
    {
      name: "builtin-core",
      description: "Builtin core skill",
      origin: "builtin",
      manualOnly: false,
      skillDir: "/tmp/builtin/builtin-core",
      skillFilePath: "/tmp/builtin/builtin-core/SKILL.md",
    },
    {
      name: "manual-secret",
      description: "Manual only skill must not consume XML tokens",
      origin: "builtin",
      manualOnly: true,
      skillDir: "/tmp/builtin/manual-secret",
      skillFilePath: "/tmp/builtin/manual-secret/SKILL.md",
    },
  ];
  const catalog = SkillPolicy.buildSkillCatalog([...manyGlobalSkills, ...coreSkills], {
    budgetTokens: DEFAULT_SKILL_CATALOG_BUDGET_TOKENS,
  });
  assert(
    catalog.availableSkillsXml.includes('name="repo-core"'),
    "repo-core must survive global flood",
  );
  assert(
    catalog.availableSkillsXml.includes('name="builtin-core"'),
    "builtin-core must survive global flood",
  );
  assert(
    !catalog.availableSkillsXml.includes('name="manual-secret"'),
    "manualOnly skill must take 0 tokens in XML",
  );
  assert(
    catalog.skills.some((s) => s.name === "manual-secret" && s.manualOnly === true),
    "manualOnly skill must remain in catalog.skills for explicit /skill: invocation",
  );
  assert(
    estimateTextTokens(catalog.availableSkillsXml) <= DEFAULT_SKILL_CATALOG_BUDGET_TOKENS + 64,
    "catalog XML must respect token budget",
  );

  // Sanitized public list must never expose skillDir or skillFilePath
  const publicList = SkillPolicy.toPublicSkillList(catalog.skills);
  for (const item of publicList) {
    assert.deepEqual(Object.keys(item).sort(), ["description", "manualOnly", "name", "origin"]);
  }

  // 3. Verify all 6 repo built-in skills exist, are <= 60 lines, and parse cleanly
  const expectedBuiltins = [
    { name: "skill-creator", manualOnly: true },
    { name: "automation", manualOnly: true },
    { name: "in-your-own-words", manualOnly: true },
    { name: "sharpen", manualOnly: true },
    { name: "daily-brief", manualOnly: false },
    { name: "session-triage", manualOnly: false },
  ];
  for (const spec of expectedBuiltins) {
    const filePath = join(rootDir, "skills", spec.name, "SKILL.md");
    const raw = readFileSync(filePath, "utf8");
    const lineCount = raw.split(/\r?\n/).length;
    assert(lineCount <= 60, `skills/${spec.name}/SKILL.md has ${lineCount} lines (max 60)`);
    const parsed = SkillPolicy.parseSkillFrontmatter(raw, spec.name);
    assert(
      parsed.ok,
      `skills/${spec.name}/SKILL.md failed parse: ${parsed.ok ? "" : parsed.reason}`,
    );
    assert.equal(parsed.name, spec.name);
    assert.equal(parsed.manualOnly, spec.manualOnly, `manualOnly mismatch for ${spec.name}`);
  }
}

function verifyTodoWriteRoleIsolation() {
  const coworkerGate = createToolGate({
    runId: "run-coworker",
    threadId: "thread-coworker",
    sessionKind: "coworker",
    agentType: "general",
    boundTopicId: "topic-alpha",
    capabilityPackIds: [...CAPABILITY_PACK_IDS],
    callerDepth: 1,
    initiation: "human",
  }).evaluate("todo_write", "control", { todos: [] });
  assert.equal(coworkerGate.allowed, true);

  const subagentGate = createToolGate({
    runId: "run-sub",
    threadId: "thread-sub",
    sessionKind: "subagent",
    agentType: "general",
    boundTopicId: "topic-alpha",
    capabilityPackIds: [...CAPABILITY_PACK_IDS],
    callerDepth: 2,
    initiation: "delegated",
  }).evaluate("todo_write", "control", { todos: [] });
  assert.equal(subagentGate.allowed, false);
  assert.equal(subagentGate.code, "coworker_only_tool_forbidden");

  const scoutGate = createToolGate({
    runId: "run-scout",
    threadId: "thread-scout",
    sessionKind: "coworker",
    agentType: "scout",
    boundTopicId: "topic-alpha",
    capabilityPackIds: [...CAPABILITY_PACK_IDS],
    callerDepth: 1,
    initiation: "human",
  }).evaluate("todo_write", "control", { todos: [] });
  assert.equal(scoutGate.allowed, false);
  assert.equal(scoutGate.code, "agent_type_tool_forbidden");

  const secretaryGate = createToolGate({
    runId: "run-sec",
    threadId: "thread-sec",
    sessionKind: "secretary",
    capabilityPackIds: [...CAPABILITY_PACK_IDS],
    callerDepth: 0,
    initiation: "human",
  }).evaluate("todo_write", "control", { todos: [] });
  assert.equal(secretaryGate.allowed, false);
  assert.equal(secretaryGate.code, "secretary_tool_forbidden");

  // Repeated identical todo_write & memory_rule_write in the same delegated run must NEVER hit duplicate_mutation_blocked or consume mutation budget
  const fullReg = createTopicCapabilityRegistry(() => [...CAPABILITY_PACK_IDS]);
  const delegatedGate = createToolGate({
    runId: "run-idempotent",
    threadId: "thread-coworker",
    trustLevel: "delegated",
    sessionKind: "coworker",
    agentType: "general",
    actorTopicId: "topic-alpha",
    capabilityRegistry: fullReg,
    callerDepth: 1,
    maxDelegatedMutations: 1,
  });
  const sameTodoArgs = {
    todos: [
      { id: "t1", text: "Step 1", status: "done" },
      { id: "t2", text: "Step 2", status: "in_progress" },
    ],
  };
  for (let i = 0; i < 4; i += 1) {
    const dec = delegatedGate.evaluate("todo_write", "control", sameTodoArgs);
    assert.equal(dec.allowed, true, `todo_write repeat #${i} must be allowed`);
    delegatedGate.recordSuccess("todo_write", "control", dec.idempotencyKey);
  }
  assert.equal(
    delegatedGate.getRecordedMutationCount(),
    0,
    "idempotentSessionState tools must not consume delegated mutation budget",
  );

  // Contrast: non-idempotent control tool (ask) still blocks identical duplicate and counts toward budget
  const askDec1 = delegatedGate.evaluate("ask", "control", { question: "Need decision?" });
  assert.equal(askDec1.allowed, true);
  delegatedGate.recordSuccess("ask", "control", askDec1.idempotencyKey);
  assert.equal(delegatedGate.getRecordedMutationCount(), 1);
  const askDup = delegatedGate.evaluate("ask", "control", { question: "Need decision?" });
  assert.equal(askDup.allowed, false);
  assert.equal(askDup.code, "duplicate_mutation_blocked");

  // Blocked tool formatter translates all new denial codes to Chinese labels
  const formattedBlocked = formatBlockedToolAttempts([
    { toolName: "todo_write", code: "coworker_only_tool_forbidden" },
    { toolName: "ask", code: "duplicate_mutation_blocked" },
    { toolName: "write_project_file", code: "mutation_budget_exceeded" },
  ]);
  assert(formattedBlocked.text.includes("仅限驻场同事调用"));
  assert(formattedBlocked.text.includes("同一回合重复变更已拦截"));
  assert(formattedBlocked.text.includes("超出单轮受托变更次数上限"));
  assert.equal(formattedBlocked.text.includes("duplicate_mutation_blocked"), false);

  // Context telemetry forwards sessionKind/agentType/callerDepth so subagent/scout tool breakdown excludes todo_write & memory_rule_write
  const dummyTopic = {
    id: "topic-alpha",
    title: "Alpha",
    capabilityPackIds: [...CAPABILITY_PACK_IDS],
    autoDispatch: false,
    workspacePath: null,
    memoryDoc: "",
    stages: [],
    createdAt: "2026-12-15T00:00:00.000Z",
    updatedAt: "2026-12-15T00:00:00.000Z",
    archivedAt: null,
  };
  const subTelemetry = buildContextWindowTelemetry({
    collected: {
      current: {
        kind: "worker",
        threadId: "sub-1",
        name: "Scout",
        sessionKind: "subagent",
        agentType: "scout",
        topic: dummyTopic,
        worker: {
          id: "sub-1",
          topicId: "topic-alpha",
          name: "Scout",
          sessionKind: "subagent",
          agentType: "scout",
          depth: 2,
          parentThreadId: "w-1",
          activeSnapshotId: null,
          allowedPacks: [...CAPABILITY_PACK_IDS],
          workflowRunId: null,
          workflowNodeId: null,
          workerState: "running",
          lastReceipt: null,
          createdAt: "2026-12-15T00:00:00.000Z",
          updatedAt: "2026-12-15T00:00:00.000Z",
          dismissedAt: null,
        },
        history: [],
        hardRules: { global: [], topic: [] },
        memoryIndex: [],
        recentCheckpoints: [],
        hasActiveRun: true,
        isHumanTurn: false,
      },
      peers: [],
    },
    env: {},
    capabilityRegistry: fullReg,
  });
  const subToolLabels = subTelemetry.segments.flatMap((seg) => seg.details).map((d) => d.id);
  assert.equal(subToolLabels.includes("todo_write"), false);
  assert.equal(subToolLabels.includes("memory_rule_write"), false);
}

export default async function verifyTodoAndSlashSkillsInvariants() {
  verifyTodoWriteRoleIsolation();
  verifyTodoNormalizationProperty();
  verifyDockedTodoHonestProjectionProperty();
  verifySlashSkillCompletionProperty();
  verifyThreeTierSkillPrecedenceAndBudget();
}
