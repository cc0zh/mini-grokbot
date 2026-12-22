import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { parse as parseYaml } from "yaml";
import { z } from "zod";
import type { DecisionOption } from "../../shared/decisions.js";
import type { WorkflowStep, WorkflowStepOnFail, WorkflowTemplate } from "../../shared/workflow.js";
import { resolveExecArgv } from "../infra/exec-argv.js";
import { runPolicySchema } from "../infra/http-json.js";
import { DEFAULT_WORKFLOW_VERIFIER } from "./verify-runner.js";

export const WORKFLOWS_REL_DIR = ".desk/workflows";
const MAX_WORKFLOW_TEMPLATE_BYTES = 256 * 1024;
const MAX_STEP_RETRIES = 20;

const decisionOptionSchema: z.ZodType<DecisionOption> = z
  .object({
    id: z.string().trim().min(1),
    label: z.string().trim().min(1),
    description: z.string().optional(),
    tone: z.enum(["default", "primary", "danger"]).optional(),
  })
  .transform((raw) => {
    const out: DecisionOption = { id: raw.id, label: raw.label };
    if (raw.description !== undefined) out.description = raw.description;
    if (raw.tone !== undefined) out.tone = raw.tone;
    return out;
  });

const onFailSchema: z.ZodType<WorkflowStepOnFail> = z
  .object({
    goto: z.string().trim().min(1),
    maxRetries: z.number().int().min(0).max(MAX_STEP_RETRIES).optional(),
  })
  .transform((raw) => {
    const out: WorkflowStepOnFail = { goto: raw.goto };
    if (raw.maxRetries !== undefined) out.maxRetries = raw.maxRetries;
    return out;
  });

const workflowStepSchema: z.ZodType<WorkflowStep> = z
  .object({
    id: z.string().trim().min(1),
    title: z.string().trim().min(1),
    kind: z.enum(["agent", "verify", "decision"]),
    prompt: z.string().optional(),
    policy: runPolicySchema.optional(),
    verifier: z.string().trim().min(1).optional(),
    verifierConfig: z.record(z.string(), z.unknown()).optional(),
    command: z.array(z.string().min(1)).min(1).optional(),
    onFail: onFailSchema.optional(),
    options: z.array(decisionOptionSchema).min(1).optional(),
  })
  .transform((raw) => {
    const out: WorkflowStep = {
      id: raw.id,
      title: raw.title,
      kind: raw.kind,
    };
    if (raw.prompt !== undefined) out.prompt = raw.prompt;
    if (raw.policy !== undefined) out.policy = raw.policy;
    if (raw.verifier !== undefined) out.verifier = raw.verifier;
    if (raw.verifierConfig !== undefined) out.verifierConfig = raw.verifierConfig;
    if (raw.command !== undefined) out.command = raw.command;
    if (raw.onFail !== undefined) out.onFail = raw.onFail;
    if (raw.options !== undefined) out.options = raw.options;
    return out;
  });

const workflowTemplateSchema = z
  .object({
    name: z.string().trim().min(1),
    description: z.string().optional(),
    steps: z.array(workflowStepSchema).min(1),
  })
  .superRefine((data, ctx) => {
    const seenIds = new Set<string>();
    for (let i = 0; i < data.steps.length; i += 1) {
      const step = data.steps[i];
      if (!step) continue;
      if (seenIds.has(step.id)) {
        ctx.addIssue({
          code: "custom",
          path: ["steps", i, "id"],
          message: `Duplicate workflow step id "${step.id}"`,
        });
      }
      seenIds.add(step.id);

      if (step.kind === "agent" && !(step.prompt ?? "").trim()) {
        ctx.addIssue({
          code: "custom",
          path: ["steps", i, "prompt"],
          message: `Agent step "${step.id}" requires a non-empty prompt`,
        });
      }

      if (step.kind === "verify") {
        const verifierName = step.verifier ?? DEFAULT_WORKFLOW_VERIFIER;
        if (
          verifierName === DEFAULT_WORKFLOW_VERIFIER &&
          (!step.command || step.command.length === 0)
        ) {
          ctx.addIssue({
            code: "custom",
            path: ["steps", i, "command"],
            message: `Verify step "${step.id}" requires a non-empty command argv array`,
          });
        } else if (step.command && step.command.length > 0) {
          const [rawBin, ...explicitArgs] = step.command;
          const argvCheck = resolveExecArgv(rawBin ?? "", explicitArgs);
          if (!argvCheck.ok) {
            ctx.addIssue({
              code: "custom",
              path: ["steps", i, "command"],
              message: `Verify step "${step.id}" command rejected: ${argvCheck.message}`,
            });
          }
        }
      }
    }

    for (let i = 0; i < data.steps.length; i += 1) {
      const step = data.steps[i];
      if (step?.onFail && !seenIds.has(step.onFail.goto)) {
        ctx.addIssue({
          code: "custom",
          path: ["steps", i, "onFail", "goto"],
          message: `Step "${step.id}" onFail.goto references unknown step "${step.onFail.goto}"`,
        });
      }
    }
  });

export type ParseWorkflowTemplateResult =
  | { readonly ok: true; readonly template: WorkflowTemplate }
  | { readonly ok: false; readonly error: string };

/**
 * Validates a plain object (programmatic or already parsed from YAML) into a WorkflowTemplate.
 */
export function validateWorkflowTemplate(
  raw: unknown,
  sourcePath?: string | null,
): ParseWorkflowTemplateResult {
  const parsed = workflowTemplateSchema.safeParse(raw);
  if (!parsed.success) {
    const first = parsed.error.issues[0];
    const loc = first?.path.length ? `${first.path.join(".")}: ` : "";
    return {
      ok: false,
      error: `Invalid workflow template: ${loc}${first?.message ?? "validation failed"}`,
    };
  }
  const template: WorkflowTemplate = {
    name: parsed.data.name,
    ...(parsed.data.description !== undefined ? { description: parsed.data.description } : {}),
    ...(sourcePath !== undefined ? { sourcePath } : {}),
    steps: parsed.data.steps,
  };
  return { ok: true, template };
}

/**
 * Parses and validates a YAML workflow definition string.
 */
export function parseWorkflowTemplateYaml(
  yamlText: string,
  sourcePath?: string | null,
): ParseWorkflowTemplateResult {
  if (Buffer.byteLength(yamlText, "utf8") > MAX_WORKFLOW_TEMPLATE_BYTES) {
    return {
      ok: false,
      error: `Workflow YAML exceeds maximum size (${MAX_WORKFLOW_TEMPLATE_BYTES} bytes).`,
    };
  }
  let parsed: unknown;
  try {
    parsed = parseYaml(yamlText);
  } catch (err) {
    return {
      ok: false,
      error: `Failed to parse workflow YAML: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
  return validateWorkflowTemplate(parsed, sourcePath);
}

export interface LoadedWorkflowTemplates {
  readonly templates: WorkflowTemplate[];
  readonly errors: Array<{ readonly file: string; readonly error: string }>;
}

/**
 * Loads all valid `*.yaml` / `*.yml` workflow templates from `<workspacePath>/.desk/workflows/`.
 */
export function loadWorkflowTemplates(workspacePath: string): LoadedWorkflowTemplates {
  const dir = path.join(path.resolve(workspacePath), WORKFLOWS_REL_DIR);
  if (!existsSync(dir)) {
    return { templates: [], errors: [] };
  }
  let entries: string[];
  try {
    entries = readdirSync(dir)
      .filter((name) => /\.(?:yaml|yml)$/i.test(name))
      .sort((a, b) => a.localeCompare(b));
  } catch (err) {
    return {
      templates: [],
      errors: [
        { file: WORKFLOWS_REL_DIR, error: err instanceof Error ? err.message : String(err) },
      ],
    };
  }

  const templates: WorkflowTemplate[] = [];
  const errors: Array<{ readonly file: string; readonly error: string }> = [];
  const seenNames = new Set<string>();

  for (const name of entries) {
    const abs = path.join(dir, name);
    const relPath = `${WORKFLOWS_REL_DIR}/${name}`;
    try {
      const st = statSync(abs);
      if (!st.isFile()) continue;
      const content = readFileSync(abs, "utf8");
      const result = parseWorkflowTemplateYaml(content, relPath);
      if (!result.ok) {
        errors.push({ file: relPath, error: result.error });
        continue;
      }
      if (seenNames.has(result.template.name)) {
        errors.push({
          file: relPath,
          error: `Duplicate workflow template name "${result.template.name}"`,
        });
        continue;
      }
      seenNames.add(result.template.name);
      templates.push(result.template);
    } catch (err) {
      errors.push({ file: relPath, error: err instanceof Error ? err.message : String(err) });
    }
  }

  return { templates, errors };
}

/**
 * Finds a workflow template by name from `<workspacePath>/.desk/workflows/`.
 */
export function findWorkflowTemplate(
  workspacePath: string,
  templateName: string,
): WorkflowTemplate | null {
  const trimmed = templateName.trim();
  if (!trimmed) return null;
  const loaded = loadWorkflowTemplates(workspacePath);
  return loaded.templates.find((tpl) => tpl.name === trimmed) ?? null;
}
