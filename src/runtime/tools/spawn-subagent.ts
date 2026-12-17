import { z } from "zod";
import { agentTypeSchema, capabilityPackIdSchema } from "../../contracts/agent-primitives.js";
import type { SpawnSubagentInput, SpawnSubagentResult } from "../../contracts/receipt-schemas.js";
import {
  canonicalizeExecArgv,
  type ExecArgvErrorCode,
  parseShellFreeArgv,
} from "../../governance/exec-argv.js";
import { defineTool, formatJsonToolResult } from "./define-tool.js";

function validateVerifyCommand(
  rawCommand: string,
): { ok: true } | { ok: false; code: ExecArgvErrorCode; reason: string } {
  const parsed = parseShellFreeArgv(rawCommand);
  if (!parsed.ok) {
    return {
      ok: false,
      code: parsed.code,
      reason: "verifyCommand rejects shell metacharacters or malformed quotes.",
    };
  }
  const canonical = canonicalizeExecArgv(rawCommand);
  return canonical.ok
    ? { ok: true }
    : { ok: false, code: canonical.code, reason: canonical.message };
}

const noNul = (max: number, label: string) =>
  z
    .string()
    .trim()
    .min(1)
    .max(max)
    .refine((t) => !t.includes("\0"), `${label} cannot contain NUL`);

export const spawnSubagentTool = defineTool({
  descriptor: {
    id: "spawn_subagent",
    label: "派生子代理",
    risk: "control",
    executionMode: "sequential",
    progressPhrase: "正在派生子代理",
    detailField: "brief",
    workerBuiltIn: true,
    delegatedPolicy: "allow",
    maxCallerDepth: 1,
    allowedAgentTypes: ["general", "worker"],
    forbidInWorkflowNode: true,
  },
  description:
    "由驻场同事（depth=1，非工作流节点）按需派生一次性受控短工 Subagent：支持 agentType='scout'|'reviewer'（只读共享视图，默认 wait=true 同步等待并返回完整调研报告与已校验读集）、'tester'（限定测试目录写白名单）或 'worker'（隔离 CoW 沙箱，默认 wait=false 后台异步运行，也可显式传 wait=true 等待，支持可选无 Shell 校验命令 verifyCommand，通过后按读写集无冲突合入父空间）。",
  schema: z.strictObject({
    mode: z.enum(["scout", "subworker"]).optional(),
    agentType: agentTypeSchema.optional(),
    brief: noNul(200, "brief"),
    prompt: noNul(4000, "prompt"),
    packs: z
      .array(capabilityPackIdSchema)
      .max(4)
      .refine((ids) => new Set(ids).size === ids.length, "packs must not contain duplicates")
      .optional(),
    verifyCommand: noNul(500, "verifyCommand").optional(),
    writeScope: z.array(z.string().trim().min(1).max(200)).max(32).optional(),
    wait: z.boolean().optional(),
  }),
  async execute(context, parsed) {
    const rawAgentType = parsed.agentType ?? (parsed.mode === "subworker" ? "worker" : "scout");
    const isReadOnlyRole = rawAgentType === "scout" || rawAgentType === "reviewer";
    const resolvedAgentType = rawAgentType === "general" ? "worker" : rawAgentType;
    const resolvedMode = parsed.mode ?? (isReadOnlyRole ? "scout" : "subworker");
    const resolvedWait = parsed.wait ?? isReadOnlyRole;

    if (parsed.verifyCommand !== undefined) {
      if (resolvedMode === "scout" || isReadOnlyRole) {
        return formatJsonToolResult({
          accepted: false,
          code: "invalid_command",
          reason: "scout/reviewer mode is read-only and does not support verifyCommand.",
        });
      }
      const checked = validateVerifyCommand(parsed.verifyCommand);
      if (!checked.ok) {
        return formatJsonToolResult({
          accepted: false,
          code: checked.code,
          reason: checked.reason,
        });
      }
    }

    const input: SpawnSubagentInput = {
      mode: resolvedMode,
      agentType: resolvedAgentType,
      brief: parsed.brief,
      prompt: parsed.prompt,
      ...(parsed.packs !== undefined ? { packs: parsed.packs } : {}),
      ...(parsed.verifyCommand !== undefined ? { verifyCommand: parsed.verifyCommand } : {}),
      ...(parsed.writeScope !== undefined ? { writeScope: parsed.writeScope } : {}),
      wait: resolvedWait,
    };
    const fn = context.toolHandlers?.spawn_subagent;
    return formatJsonToolResult(
      fn ? ((await fn(input)) as SpawnSubagentResult) : { accepted: false, code: "unavailable" },
    );
  },
});
