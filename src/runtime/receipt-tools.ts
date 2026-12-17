import type { SpawnSubagentInput, SpawnSubagentResult } from "../contracts/receipt-schemas.js";
import { TOOL_PARAM_SCHEMAS, type TypedToolHandlerMap } from "../contracts/tool-handler-ports.js";
import {
  canonicalizeExecArgv,
  type ExecArgvErrorCode,
  parseShellFreeArgv,
} from "../governance/exec-argv.js";

export interface ValidatedHandlerContext {
  readonly toolHandlers?: TypedToolHandlerMap | undefined;
  readonly beforeToolExecution?: ((toolName: string) => Promise<void>) | undefined;
}

export async function runAskTool(ctx: ValidatedHandlerContext, args: unknown) {
  await ctx.beforeToolExecution?.("ask");
  const p = TOOL_PARAM_SCHEMAS.ask.parse(args);
  if (p.recommended_index !== undefined) {
    const optionsCount = p.options?.length ?? 0;
    if (p.recommended_index < 0 || p.recommended_index >= optionsCount) {
      const invalid = {
        accepted: false,
        code: "invalid_recommended_index",
        reason: `recommended_index (${p.recommended_index}) is out of bounds for options (${optionsCount})`,
      };
      return {
        content: [{ type: "text" as const, text: JSON.stringify(invalid) }],
        details: invalid,
        isError: true,
      };
    }
  }
  const fn = ctx.toolHandlers?.ask;
  const result = (
    fn
      ? await fn({
          question: p.question,
          ...(p.options ? { options: p.options } : {}),
          ...(p.recommended_index !== undefined ? { recommendedIndex: p.recommended_index } : {}),
          ...(p.receipt_ids ? { receiptIds: p.receipt_ids } : {}),
          ...(p.must_ask_human !== undefined ? { mustAskHuman: p.must_ask_human } : {}),
        })
      : { accepted: false, code: "unavailable" }
  ) as { accepted?: boolean };
  return {
    content: [{ type: "text" as const, text: JSON.stringify(result) }],
    details: result,
    isError: !result.accepted,
  };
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

export async function runSpawnSubagentTool(ctx: ValidatedHandlerContext, args: unknown) {
  await ctx.beforeToolExecution?.("spawn_subagent");
  const parsed = TOOL_PARAM_SCHEMAS.spawn_subagent.parse(args);
  const rawAgentType = parsed.agentType ?? (parsed.mode === "subworker" ? "worker" : "scout");
  const isReadOnlyRole = rawAgentType === "scout" || rawAgentType === "reviewer";
  const resolvedAgentType = rawAgentType === "general" ? "worker" : rawAgentType;
  const resolvedMode = parsed.mode ?? (isReadOnlyRole ? "scout" : "subworker");
  const resolvedWait = parsed.wait ?? isReadOnlyRole;

  if (parsed.verifyCommand !== undefined) {
    if (resolvedMode === "scout" || isReadOnlyRole) {
      return formatSpawnResult({
        accepted: false,
        code: "invalid_command",
        reason: "scout/reviewer mode is read-only and does not support verifyCommand.",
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
    mode: resolvedMode,
    agentType: resolvedAgentType,
    brief: parsed.brief,
    prompt: parsed.prompt,
    ...(parsed.packs !== undefined ? { packs: parsed.packs } : {}),
    ...(parsed.verifyCommand !== undefined ? { verifyCommand: parsed.verifyCommand } : {}),
    ...(parsed.writeScope !== undefined ? { writeScope: parsed.writeScope } : {}),
    wait: resolvedWait,
  };

  const fn = ctx.toolHandlers?.spawn_subagent;
  if (!fn) {
    return formatSpawnResult({ accepted: false, code: "unavailable" });
  }
  const rawResult = (await fn(input)) as SpawnSubagentResult;
  return formatSpawnResult(rawResult);
}
