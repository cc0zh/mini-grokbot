import { z } from "zod";

export const DEFAULT_SKILL_CATALOG_BUDGET_TOKENS = 1_500;
export const MAX_SKILL_DESCRIPTION_CHARS = 240;
export const MAX_SKILL_BODY_CHARS = 32_000;
export const MAX_NODE_SKILLS = 32;
export const SKILL_NAME_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/;

export const skillOriginSchema = z.enum(["repo", "global", "builtin"]);
export type SkillOrigin = z.infer<typeof skillOriginSchema>;

export const skillNameSchema = z
  .string()
  .trim()
  .min(1)
  .max(64)
  .regex(SKILL_NAME_RE)
  .refine((s) => !s.includes(".."), "skill name cannot contain '..'");

export const skillNameListSchema = z
  .array(skillNameSchema)
  .max(MAX_NODE_SKILLS)
  .transform((names) => {
    const seen = new Set<string>();
    const deduped: string[] = [];
    for (const name of names) {
      if (!seen.has(name)) {
        seen.add(name);
        deduped.push(name);
      }
    }
    return deduped;
  });

export const discoveredSkillMetaSchema = z.strictObject({
  name: skillNameSchema,
  description: z.string().trim().min(1),
  origin: skillOriginSchema,
  manualOnly: z.boolean().optional(),
  skillDir: z.string().min(1),
  skillFilePath: z.string().min(1),
});
export type DiscoveredSkillMeta = z.infer<typeof discoveredSkillMetaSchema>;

export const publicSkillMetaSchema = z.strictObject({
  name: skillNameSchema,
  description: z.string().trim().min(1),
  origin: skillOriginSchema,
  manualOnly: z.boolean(),
});
export type PublicSkillMeta = z.infer<typeof publicSkillMetaSchema>;

export const activateSkillInputSchema = z.strictObject({
  name: skillNameSchema,
  resourcePath: z.string().trim().min(1).max(512).optional(),
});
export type ActivateSkillInput = z.infer<typeof activateSkillInputSchema>;

export interface SkillDiscoveryDiagnostic {
  readonly origin: SkillOrigin;
  readonly skillDir: string;
  readonly skillFilePath: string;
  readonly code:
    | "missing_frontmatter"
    | "malformed_frontmatter"
    | "missing_description"
    | "invalid_name"
    | "read_error";
  readonly message: string;
}

export interface FrozenSkillCatalog {
  readonly skills: readonly DiscoveredSkillMeta[];
  readonly availableSkillsXml: string;
  readonly totalTokens: number;
  readonly omittedCount: number;
  readonly diagnostics: readonly SkillDiscoveryDiagnostic[];
}

export type ActivateSkillResult =
  | {
      readonly ok: true;
      readonly name: string;
      readonly origin: SkillOrigin;
      readonly skillDir: string;
      readonly mode: "skill";
      readonly content: string;
      readonly truncated: boolean;
      readonly resources: {
        readonly references: readonly string[];
        readonly scripts: readonly string[];
      };
    }
  | {
      readonly ok: true;
      readonly name: string;
      readonly origin: SkillOrigin;
      readonly mode: "resource";
      readonly resourcePath: string;
      readonly content: string;
      readonly truncated: boolean;
    }
  | {
      readonly ok: false;
      readonly code:
        | "skill_not_found"
        | "invalid_resource_path"
        | "resource_not_found"
        | "resource_outside_skill"
        | "read_failed";
      readonly message: string;
    };
