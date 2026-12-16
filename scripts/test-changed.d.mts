export interface RepoImportGraph {
  readonly rootDir: string;
  readonly knownCodeSet: ReadonlySet<string>;
  readonly reverseDeps: ReadonlyMap<string, ReadonlySet<string>>;
  readonly allVitest: readonly string[];
  readonly allFormal: readonly string[];
  readonly allPbt: readonly string[];
  readonly allDesk: readonly string[];
}

export interface GateScriptCheck {
  readonly label: string;
  readonly script: string;
  readonly args: readonly string[];
}

export interface AffectedVerificationPlan {
  readonly normalizedChanged: readonly string[];
  readonly fullSuiteReason: string | null;
  readonly runAllVitest: boolean;
  readonly buildMode: "none" | "server" | "full";
  readonly gateChecks: readonly GateScriptCheck[];
  readonly vitestFiles: readonly string[];
  readonly formalSuites: readonly string[];
  readonly pbtSuites: readonly string[];
  readonly deskCases: readonly string[];
}

export function normalizeRepoRelPath(rawPath: string): string;

export function resolveRelativeModule(
  fromRel: string,
  spec: string,
  knownCodeSet: ReadonlySet<string>,
): string | null;

export function buildRepoImportGraph(options?: {
  readonly rootDir?: string;
  readonly useCache?: boolean;
}): RepoImportGraph;

export function planAffectedVerification(
  rawChangedFiles: readonly string[],
  options?: {
    readonly rootDir?: string;
    readonly graph?: RepoImportGraph;
    readonly checkDeletedCodeFiles?: boolean;
    readonly webUiBuilt?: boolean;
  },
): AffectedVerificationPlan;
