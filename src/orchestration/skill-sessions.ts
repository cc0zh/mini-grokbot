import type {
  DiscoveredSkillMeta,
  FrozenSkillCatalog,
  SkillRuntimePort,
  Topic,
} from "../contracts/index.js";
import { SkillPolicy } from "../governance/skill-policy.js";

export const EMPTY_SKILL_CATALOG: FrozenSkillCatalog = Object.freeze({
  skills: Object.freeze([]),
  availableSkillsXml: "",
  totalTokens: 0,
  omittedCount: 0,
  diagnostics: Object.freeze([]),
});

/**
 * Holds per-thread skill assignments, frozen Position-2 skill catalogs,
 * and activated global skill directory grants across turns in memory.
 */
export class SkillSessionManager {
  private readonly assignedSkillsByThread = new Map<string, readonly string[]>();
  private readonly frozenCatalogByThread = new Map<string, FrozenSkillCatalog>();
  private readonly activeDataCatalogByThread = new Map<
    string,
    { readonly key: string; readonly catalog: FrozenSkillCatalog }
  >();
  private readonly activatedGlobalDirsByThread = new Map<string, Set<string>>();

  assignSkills(threadId: string, skills: readonly string[] | undefined): readonly string[] {
    const existing = this.assignedSkillsByThread.get(threadId);
    if (!skills || skills.length === 0) {
      return existing ?? [];
    }
    const merged = SkillPolicy.mergeSkillNames(existing, skills);
    if (merged.length > 0) {
      this.assignedSkillsByThread.set(threadId, merged);
    }
    return merged;
  }

  getAssignedSkills(threadId: string): readonly string[] {
    return this.assignedSkillsByThread.get(threadId) ?? [];
  }

  getOrFreezeControlCatalog(
    threadId: string,
    workspaceRoots: readonly string[],
    skillRuntime: SkillRuntimePort | undefined,
  ): FrozenSkillCatalog {
    const fresh = skillRuntime
      ? skillRuntime.resolveControlPlaneCatalog({ workspaceRoots })
      : EMPTY_SKILL_CATALOG;
    const existing = this.frozenCatalogByThread.get(threadId);
    if (!existing) {
      this.frozenCatalogByThread.set(threadId, fresh);
      return fresh;
    }
    return Object.freeze({
      ...fresh,
      availableSkillsXml: existing.availableSkillsXml,
      totalTokens: existing.totalTokens,
      omittedCount: existing.omittedCount,
    });
  }

  resolveDataCatalogs(
    threadId: string,
    workspaceRoot: string | null,
    explicitSkills: readonly string[] | undefined,
    skillRuntime: SkillRuntimePort | undefined,
  ): {
    readonly frozenAvailableSkillsXml: string;
    readonly activeCatalog: FrozenSkillCatalog;
  } {
    const assignedSkills = SkillPolicy.mergeSkillNames(
      explicitSkills,
      this.assignedSkillsByThread.get(threadId),
    );
    const cacheKey = `${workspaceRoot ?? ""}\0${assignedSkills.join(",")}`;
    const activeCatalog = skillRuntime
      ? skillRuntime.resolveDataPlaneCatalog({
          workspaceRoot,
          ...(assignedSkills.length > 0 ? { assignedSkills } : {}),
        })
      : EMPTY_SKILL_CATALOG;
    this.activeDataCatalogByThread.set(threadId, {
      key: cacheKey,
      catalog: activeCatalog,
    });
    let frozen = this.frozenCatalogByThread.get(threadId);
    if (!frozen) {
      frozen = activeCatalog;
      this.frozenCatalogByThread.set(threadId, frozen);
    }
    return {
      frozenAvailableSkillsXml: frozen.availableSkillsXml,
      activeCatalog,
    };
  }

  getOrFreezeDataCatalog(
    threadId: string,
    workspaceRoot: string | null,
    explicitSkills: readonly string[] | undefined,
    skillRuntime: SkillRuntimePort | undefined,
  ): FrozenSkillCatalog {
    return this.resolveDataCatalogs(threadId, workspaceRoot, explicitSkills, skillRuntime)
      .activeCatalog;
  }

  getActivatedGlobalSkillDirs(threadId: string): Set<string> {
    let dirs = this.activatedGlobalDirsByThread.get(threadId);
    if (!dirs) {
      dirs = new Set<string>();
      this.activatedGlobalDirsByThread.set(threadId, dirs);
    }
    return dirs;
  }

  clearThread(threadId: string): void {
    this.assignedSkillsByThread.delete(threadId);
    this.frozenCatalogByThread.delete(threadId);
    this.activeDataCatalogByThread.delete(threadId);
    this.activatedGlobalDirsByThread.delete(threadId);
  }

  hasThreadState(threadId: string): boolean {
    return (
      this.assignedSkillsByThread.has(threadId) ||
      this.frozenCatalogByThread.has(threadId) ||
      this.activeDataCatalogByThread.has(threadId) ||
      this.activatedGlobalDirsByThread.has(threadId)
    );
  }
}

export function collectControlWorkspaceRoots(
  topics: readonly Topic[],
  preferredTopicId: string | null,
): string[] {
  const active = topics.filter((t) => !t.archivedAt && Boolean(t.workspacePath));
  const preferred = preferredTopicId ? active.find((t) => t.id === preferredTopicId) : undefined;
  const rest = active
    .filter((t) => t.id !== preferred?.id)
    .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  const ordered = preferred ? [preferred, ...rest] : rest;
  const seen = new Set<string>();
  const roots: string[] = [];
  for (const topic of ordered) {
    if (topic.workspacePath && !seen.has(topic.workspacePath)) {
      seen.add(topic.workspacePath);
      roots.push(topic.workspacePath);
    }
  }
  return roots;
}

export function prepareControlTurnSkills(
  skillSessions: SkillSessionManager | undefined,
  input: {
    readonly threadId: string;
    readonly workspaceRoots: readonly string[];
    readonly skillRuntime: SkillRuntimePort | undefined;
  },
): {
  readonly availableSkillsXml?: string;
  readonly loadedSkills?: readonly DiscoveredSkillMeta[];
} {
  if (!skillSessions) return {};
  const catalog = skillSessions.getOrFreezeControlCatalog(
    input.threadId,
    input.workspaceRoots,
    input.skillRuntime,
  );
  return {
    availableSkillsXml: catalog.availableSkillsXml,
    loadedSkills: catalog.skills,
  };
}

export function prepareDataTurnSkills(
  skillSessions: SkillSessionManager | undefined,
  input: {
    readonly threadId: string;
    readonly executionRootDir: string | null;
    readonly topicWorkspacePath: string | null;
    readonly explicitSkills: readonly string[] | null;
    readonly skillRuntime: SkillRuntimePort | undefined;
  },
): {
  readonly skillCatalog: FrozenSkillCatalog | undefined;
  readonly activatedGlobalSkillDirs: Set<string>;
  readonly promptFields: {
    readonly availableSkillsXml?: string;
    readonly loadedSkills?: readonly DiscoveredSkillMeta[];
    readonly activatedGlobalSkillDirs: Set<string>;
  };
} {
  if (!skillSessions) {
    const activatedGlobalSkillDirs = new Set<string>();
    return {
      skillCatalog: undefined,
      activatedGlobalSkillDirs,
      promptFields: { activatedGlobalSkillDirs },
    };
  }
  const effectiveWsRoot = input.executionRootDir ?? input.topicWorkspacePath;
  const { frozenAvailableSkillsXml, activeCatalog } = skillSessions.resolveDataCatalogs(
    input.threadId,
    effectiveWsRoot,
    input.explicitSkills ?? undefined,
    input.skillRuntime,
  );
  const activatedGlobalSkillDirs = skillSessions.getActivatedGlobalSkillDirs(input.threadId);
  return {
    skillCatalog: activeCatalog,
    activatedGlobalSkillDirs,
    promptFields: {
      availableSkillsXml: frozenAvailableSkillsXml,
      loadedSkills: activeCatalog.skills,
      activatedGlobalSkillDirs,
    },
  };
}
