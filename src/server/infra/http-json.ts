import { z } from "zod";
import type { ModelOverride, RunPolicy } from "../../shared/protocol.js";

// Matches NUL byte or any lone UTF-16 surrogate
const MALFORMED_UNICODE_RE =
  /\0|[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

export const optionalModelSchema = z.string().trim().min(1).max(200).nullable().optional();

export const modelOverrideSchema: z.ZodType<ModelOverride> = z
  .object({
    model: z.string().trim().min(1).max(200).optional(),
    maxTokens: z.number().int().positive().optional(),
    contextWindow: z.number().int().positive().optional(),
    reasoningEffort: z.string().trim().min(1).max(64).optional(),
  })
  .transform((raw) => {
    const out: ModelOverride = {};
    if (raw.model !== undefined) out.model = raw.model;
    if (raw.maxTokens !== undefined) out.maxTokens = raw.maxTokens;
    if (raw.contextWindow !== undefined) out.contextWindow = raw.contextWindow;
    if (raw.reasoningEffort !== undefined) out.reasoningEffort = raw.reasoningEffort;
    return out;
  });

export const runPolicySchema: z.ZodType<RunPolicy> = z
  .object({
    readOnly: z.boolean().optional(),
    network: z.boolean().optional(),
    allowDelegation: z.boolean().optional(),
    timeoutMs: z.number().finite().positive().optional(),
    allowedTools: z.array(z.string()).optional(),
    deniedTools: z.array(z.string()).optional(),
    writableGlobs: z.array(z.string()).optional(),
    maxTurns: z.number().int().positive().optional(),
    orchestrator: z.boolean().optional(),
    requireApprovalFor: z.array(z.string()).optional(),
  })
  .transform((raw) => {
    const out: RunPolicy = {};
    if (raw.readOnly !== undefined) out.readOnly = raw.readOnly;
    if (raw.network !== undefined) out.network = raw.network;
    if (raw.allowDelegation !== undefined) out.allowDelegation = raw.allowDelegation;
    if (raw.timeoutMs !== undefined) out.timeoutMs = raw.timeoutMs;
    if (raw.allowedTools !== undefined) out.allowedTools = raw.allowedTools;
    if (raw.deniedTools !== undefined) out.deniedTools = raw.deniedTools;
    if (raw.writableGlobs !== undefined) out.writableGlobs = raw.writableGlobs;
    if (raw.maxTurns !== undefined) out.maxTurns = raw.maxTurns;
    if (raw.orchestrator !== undefined) out.orchestrator = raw.orchestrator;
    if (raw.requireApprovalFor !== undefined) out.requireApprovalFor = raw.requireApprovalFor;
    return out;
  });

export async function readSafeJson(
  req: Request,
): Promise<
  { ok: true; body: Record<string, unknown> } | { ok: false; status: 400; error: string }
> {
  let raw: string;
  try {
    raw = await req.text();
  } catch {
    return { ok: false, status: 400, error: "Unreadable request body" };
  }
  if (!raw.trim()) return { ok: true, body: {} };
  if (MALFORMED_UNICODE_RE.test(raw)) {
    return {
      ok: false,
      status: 400,
      error: "Malformed JSON: NUL byte or lone surrogate forbidden",
    };
  }
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      return { ok: false, status: 400, error: "JSON body must be an object" };
    }
    const stack: unknown[] = [parsed];
    while (stack.length > 0) {
      const cur = stack.pop();
      if (typeof cur === "string") {
        if (MALFORMED_UNICODE_RE.test(cur)) {
          return {
            ok: false,
            status: 400,
            error: "Malformed JSON: NUL byte or lone surrogate forbidden",
          };
        }
      } else if (Array.isArray(cur)) {
        for (const item of cur) stack.push(item);
      } else if (cur && typeof cur === "object") {
        for (const [k, v] of Object.entries(cur)) {
          stack.push(k, v);
        }
      }
    }
    return { ok: true, body: parsed as Record<string, unknown> };
  } catch {
    return { ok: false, status: 400, error: "Invalid JSON payload" };
  }
}

export async function readValidatedJson<T>(
  req: Request,
  schema: z.ZodType<T>,
): Promise<{ ok: true; data: T } | { ok: false; status: 400; error: string }> {
  const safe = await readSafeJson(req);
  if (!safe.ok) return safe;
  const parsed = schema.safeParse(safe.body);
  if (!parsed.success) {
    const first = parsed.error.issues[0];
    const pathLabel = first?.path.length ? `${first.path.join(".")}: ` : "";
    return {
      ok: false,
      status: 400,
      error: `Invalid request payload: ${pathLabel}${first?.message ?? "validation failed"}`,
    };
  }
  return { ok: true, data: parsed.data };
}

function parsePositiveInt(raw: string | undefined, fallback: number): number {
  const n = Number.parseInt(raw ?? "", 10);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

export function readModelInfo(modelOverride?: string) {
  const model = modelOverride ?? process.env.OPENAI_MODEL ?? "gpt-4o-mini";
  const maxTokens = parsePositiveInt(process.env.OPENAI_MAX_TOKENS, 16_384);
  const contextWindow = parsePositiveInt(process.env.OPENAI_CONTEXT_WINDOW, 273_000);
  const reasoningEffort = (process.env.OPENAI_REASONING_EFFORT ?? "").trim() || null;
  const envVision = (process.env.OPENAI_SUPPORTS_VISION ?? "").trim().toLowerCase();
  const supportsVision =
    envVision === "true" || envVision === "1"
      ? true
      : envVision === "false" || envVision === "0"
        ? false
        : /gpt-4o|gpt-4\.1|gpt-5|claude-3|claude-4|gemini|grok-2-vision|vision|vl\b/i.test(model);
  return { model, contextWindow, maxTokens, reasoningEffort, supportsVision };
}
