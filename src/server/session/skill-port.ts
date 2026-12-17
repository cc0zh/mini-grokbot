import type {
  ActivateSkillResult,
  FrozenSkillCatalog,
  PublicSkillMeta,
} from "../../shared/skill-schemas.js";

export interface SkillRuntimePort {
  resolveControlPlaneCatalog(input: {
    workspaceRoots: readonly string[];
    budgetTokens?: number;
  }): FrozenSkillCatalog;
  resolveDataPlaneCatalog(input: {
    workspaceRoot: string | null;
    assignedSkills?: readonly string[];
    budgetTokens?: number;
  }): FrozenSkillCatalog;
  activateSkill(input: {
    catalog: FrozenSkillCatalog;
    name: string;
    resourcePath?: string;
    activatedGlobalSkillDirs: Set<string>;
  }): ActivateSkillResult;
  listSessionSkills?(input: {
    plane: "control" | "data";
    workspaceRoot: string | null;
  }): readonly PublicSkillMeta[];
}
