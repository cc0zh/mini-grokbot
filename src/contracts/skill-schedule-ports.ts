import type { Schedule, Topic } from "./domain.js";
import type { ActivateSkillResult, FrozenSkillCatalog, PublicSkillMeta } from "./skill-schemas.js";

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

export type ScheduleExternalDigests = Readonly<Record<string, string | null | undefined>>;

export interface ScheduleExternalProbeInput {
  readonly schedule: Schedule;
  readonly topic: Topic | null;
  readonly signal?: AbortSignal;
}

export interface ScheduleExternalProbePort {
  probe(
    input: ScheduleExternalProbeInput,
  ):
    | Promise<ScheduleExternalDigests | null | undefined>
    | ScheduleExternalDigests
    | null
    | undefined;
}
