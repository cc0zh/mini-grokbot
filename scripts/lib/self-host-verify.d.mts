import type { ChildProcess } from "node:child_process";

export interface HygieneViolation {
  readonly rule: string;
  readonly file: string;
  readonly line: number;
  readonly message: string;
}

export interface HostManifestEntry {
  readonly sha256: string;
  readonly size: number;
  readonly mtimeMs: number;
}

export interface IsolatedWorktreeHandle {
  readonly runId: string;
  readonly repoRoot: string;
  readonly runRootDir: string;
  readonly worktreeDir: string;
  readonly stateDir: string;
  readonly dbPath: string;
  readonly branchName: string;
  readonly mountedNodeModules: boolean;
  readonly dstNodeModules: string;
}

export interface TrackedCommandResult {
  readonly ok: boolean;
  readonly command: string;
  readonly exitCode: number | null;
  readonly signal: NodeJS.Signals | null;
  readonly timedOut: boolean;
  readonly durationMs: number;
  readonly stdout: string;
  readonly stderr: string;
}

export const CORE_PROD_PLANES: readonly ["governance", "orchestration", "state"];

export interface WorktreeDiffAuditResult {
  readonly ok: boolean;
  readonly violations: string[];
  readonly changedPaths: string[];
  readonly junkFiles: string[];
  readonly prodSrcFiles: string[];
  readonly prodPlanes: string[];
  readonly coreProdFiles: string[];
  readonly coreProdPlanes: string[];
  readonly testFiles: string[];
  readonly colocatedTestFiles: string[];
  readonly coreColocatedTestFiles: string[];
  readonly testedCorePlanes: string[];
  readonly hygieneViolations: HygieneViolation[];
}

export interface SettlementVerificationSummary {
  readonly workerSessionId: string | null;
  readonly workerState: string | null;
  readonly receiptStatus: string | null;
  readonly verificationStatus: string | null;
  readonly treeVerified: boolean | null;
  readonly verifiedTreeSha256: string | null;
  readonly changedFiles: string[];
  readonly summary: string | null;
}

export interface HostReconciliationResult {
  readonly ok: boolean;
  readonly violations: string[];
  readonly hostTreeSha256: string;
  readonly postGateTreeSha256: string;
  readonly treeShaMatched: boolean;
  readonly diffAudit: WorktreeDiffAuditResult;
  readonly gateRuns: TrackedCommandResult[];
}

export function scanHostWorkspaceManifest(rootDir: string): Record<string, HostManifestEntry>;
export function computeHostWorkspaceTreeSha256(rootDir: string): string;
export function createIsolatedWorktree(options: {
  readonly repoRoot: string;
  readonly worktreeRoot?: string;
  readonly baseRef?: string;
  readonly branchPrefix?: string;
  readonly runId?: string;
}): IsolatedWorktreeHandle;
export function unlinkMountedNodeModulesSafely(dstNodeModules: string): void;
export function unlinkNestedJunctionsAndSymlinks(rootDir: string): void;
export function cleanupIsolatedWorktree(options: {
  readonly repoRoot: string;
  readonly runRootDir: string;
  readonly worktreeDir: string;
  readonly branchName: string;
  readonly dstNodeModules?: string;
}): { readonly ok: boolean; readonly errors: string[] };
export function isPidAlive(pid: number): boolean;
export function terminateRecordedPid(
  pid: number,
  options?: { readonly child?: ChildProcess | null; readonly graceMs?: number },
): Promise<{ readonly exited: boolean }>;
export function verifyTrackedPidsExited(trackedPids: Iterable<number>): {
  readonly allExited: boolean;
  readonly alivePids: number[];
};
export function resolveShellFreeCommand(
  command: string,
  args: readonly string[],
  cwd: string,
  pathEnv?: string,
): { readonly bin: string; readonly argv: string[] };
export function runTrackedCommand(options: {
  readonly command: string;
  readonly args?: readonly string[];
  readonly cwd: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly timeoutMs?: number;
  readonly trackedPids?: Set<number>;
}): Promise<TrackedCommandResult>;
export function auditTargetWorktreeChanges(options: {
  readonly worktreeDir: string;
  readonly minProdPlanes?: number;
  readonly minCorePlanes?: number;
  readonly corePlanes?: readonly string[];
}): WorktreeDiffAuditResult;
export function resolveHostVerifyCommands(
  tier?: "fast" | "full",
  platform?: NodeJS.Platform,
): Array<{
  readonly command: string;
  readonly args: string[];
  readonly timeoutMs?: number;
}>;
export function reconcileHostVerification(options: {
  readonly worktreeDir: string;
  readonly settlement: SettlementVerificationSummary | null;
  readonly baselineTreeSha256?: string | null;
  readonly minProdPlanes?: number;
  readonly minCorePlanes?: number;
  readonly corePlanes?: readonly string[];
  readonly hostVerifyTier?: "fast" | "full";
  readonly customVerifyCommands?: ReadonlyArray<{
    readonly command: string;
    readonly args?: readonly string[];
    readonly timeoutMs?: number;
  }> | null;
  readonly skipGatesOnPrecheckFailure?: boolean;
  readonly trackedPids?: Set<number>;
  readonly env?: NodeJS.ProcessEnv;
}): Promise<HostReconciliationResult>;
