import type { ProxyMetrics } from "./lib/self-host-proxy.mjs";
import type {
  HostReconciliationResult,
  SettlementVerificationSummary,
} from "./lib/self-host-verify.mjs";

export * from "./lib/self-host-proxy.mjs";
export * from "./lib/self-host-verify.mjs";

export interface ParsedSelfHostCliArgs {
  readonly help: boolean;
  readonly checkEnvOnly?: boolean;
  readonly prompt?: string;
  readonly repoRoot?: string;
  readonly baseRef?: string;
  readonly worktreeRoot?: string;
  readonly artifactsDir?: string;
  readonly keepArtifacts?: boolean;
  readonly envFilePath?: string;
  readonly dryRunLoopback?: boolean;
  readonly modelOverrides?: Record<string, string>;
  readonly maxRequests?: number;
  readonly maxEffectiveTokens?: number;
  readonly timeoutMs?: number;
  readonly hostVerifyTier?: "fast" | "full";
  readonly minProdPlanes?: number;
  readonly minCorePlanes?: number;
  readonly topicTitle?: string;
  readonly keepWorktree?: boolean;
  readonly keepOnFailure?: boolean;
}

export interface SelfHostWorktreeRunOptions {
  readonly prompt: string;
  readonly repoRoot?: string;
  readonly baseRef?: string;
  readonly worktreeRoot?: string;
  readonly artifactsDir?: string;
  readonly keepArtifacts?: boolean;
  readonly envFilePath?: string;
  readonly modelOverrides?: Record<string, string>;
  readonly dryRunLoopback?: boolean;
  readonly maxRequests?: number;
  readonly maxEffectiveTokens?: number;
  readonly timeoutMs?: number;
  readonly hostVerifyTier?: "fast" | "full";
  readonly customVerifyCommands?: ReadonlyArray<{
    readonly command: string;
    readonly args?: readonly string[];
    readonly timeoutMs?: number;
  }> | null;
  readonly minProdPlanes?: number;
  readonly minCorePlanes?: number;
  readonly topicTitle?: string;
  readonly keepWorktree?: boolean;
  readonly keepOnFailure?: boolean;
  readonly serverEntryPath?: string;
  readonly autoApproveDispatch?: boolean;
}

export interface SelfHostWorktreeRunResult {
  readonly ok: boolean;
  readonly exitCode: number;
  readonly runId: string;
  readonly agentExecutionMs: number;
  readonly durationMs: number;
  readonly failureStage: string | null;
  readonly error: string | null;
  readonly artifactsDir: string | null;
  readonly worktreeDir: string | null;
  readonly branchName: string | null;
  readonly worktreeRetained: boolean;
  readonly settlement: SettlementVerificationSummary | null;
  readonly proxyMetrics: ProxyMetrics | null;
  readonly hostVerification: HostReconciliationResult | null;
  readonly cleanupReport: { readonly ok: boolean; readonly errors: string[] };
  readonly pidVerification: {
    readonly allExited: boolean;
    readonly alivePids: number[];
  };
}

export function buildCleanOsEnv(baseEnv?: NodeJS.ProcessEnv): Record<string, string>;
export function formatSelfHostCliHelp(): string;
export function parseSelfHostCliArgs(rawArgv?: readonly string[]): ParsedSelfHostCliArgs;
export function runSelfHostWorktree(
  options: SelfHostWorktreeRunOptions,
): Promise<SelfHostWorktreeRunResult>;
