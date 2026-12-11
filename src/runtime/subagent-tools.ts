import { z } from "zod";
import {
  capabilityPackIdSchema,
  type SpawnSubagentInput,
  type SpawnSubagentResult,
  type ToolHandlerMap,
} from "../contracts/index.js";
import {
  canonicalizeExecArgv,
  type ExecArgvErrorCode,
  parseShellFreeArgv,
} from "../governance/exec-argv.js";

const spawnSubagentArgs = z.strictObject({
  mode: z.enum(["scout", "subworker"]).default("scout"),
  brief: z
    .string()
    .trim()
    .min(1)
    .max(200)
    .refine((text) => !text.includes("\0"), "brief cannot contain NUL"),
  prompt: z
    .string()
    .trim()
    .min(1)
    .max(4000)
    .refine((text) => !text.includes("\0"), "prompt cannot contain NUL"),
  packs: z
    .array(capabilityPackIdSchema)
    .max(4)
    .refine((ids) => new Set(ids).size === ids.length, "packs must not contain duplicates")
    .optional(),
  verifyCommand: z
    .string()
    .trim()
    .min(1)
    .max(500)
    .refine((text) => !text.includes("\0"), "verifyCommand cannot contain NUL")
    .optional(),
});

export const SUBAGENT_TOOL_SCHEMAS = Object.freeze({
  spawnSubagent: z.toJSONSchema(spawnSubagentArgs, { io: "input" }),
});

export const SUBAGENT_TOOL_PARSERS = Object.freeze({
  spawnSubagent: (args: unknown) => spawnSubagentArgs.parse(args),
});

export interface SubagentToolRuntimeContext {
  toolHandlers?: ToolHandlerMap;
  beforeToolExecution?: (toolName: string) => Promise<void>;
  spawnSubagent?(input: SpawnSubagentInput): Promise<SpawnSubagentResult> | SpawnSubagentResult;
}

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
  if (!canonical.ok) {
    return {
      ok: false,
      code: canonical.code,
      reason: canonical.message,
    };
  }
  return { ok: true };
}

function formatSpawnResult(result: SpawnSubagentResult) {
  return {
    content: [{ type: "text" as const, text: JSON.stringify(result) }],
    details: result,
    isError: !result.accepted,
  };
}

export async function runSpawnSubagentTool(ctx: SubagentToolRuntimeContext, args: unknown) {
  await ctx.beforeToolExecution?.("spawn_subagent");
  const parsed = spawnSubagentArgs.parse(args);

  if (parsed.verifyCommand !== undefined) {
    if (parsed.mode === "scout") {
      return formatSpawnResult({
        accepted: false,
        code: "invalid_command",
        reason: "scout mode is read-only and does not support verifyCommand.",
      });
    }
    const checked = validateVerifyCommand(parsed.verifyCommand);
    if (!checked.ok) {
      return formatSpawnResult({
        accepted: false,
        code: checked.code,
        reason: checked.reason,
      });
    }
  }

  const input: SpawnSubagentInput = {
    mode: parsed.mode,
    brief: parsed.brief,
    prompt: parsed.prompt,
    ...(parsed.packs !== undefined ? { packs: parsed.packs } : {}),
    ...(parsed.verifyCommand !== undefined ? { verifyCommand: parsed.verifyCommand } : {}),
  };

  const fn = ctx.toolHandlers?.spawn_subagent ?? ctx.spawnSubagent;
  if (!fn) {
    return formatSpawnResult({ accepted: false, code: "unavailable" });
  }
  const rawResult = (await fn(input)) as SpawnSubagentResult;
  return formatSpawnResult(rawResult);
}
