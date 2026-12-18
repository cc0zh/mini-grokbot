import { z } from "zod";

export const MAX_NODE_SKILLS = 32;
const SKILL_NAME_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/;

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
