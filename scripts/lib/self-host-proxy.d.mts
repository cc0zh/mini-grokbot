export const DEFAULT_MAX_REQUESTS: 45;
export const DEFAULT_MAX_EFFECTIVE_TOKENS: 250000;
export const DEFAULT_TIMEOUT_MS: 540000;
export const ENV_CONFIG_ALLOWLIST: readonly string[];

export interface ParsedUpstreamUsage {
  readonly promptTokens: number;
  readonly cachedPromptTokens: number;
  readonly cacheWriteTokens: number;
  readonly uncachedPromptTokens: number;
  readonly completionTokens: number;
  readonly effectiveTokens: number;
  readonly totalTokens: number;
}

export interface CircuitBreakerState {
  readonly tripped: boolean;
  readonly code:
    | "max_requests_exceeded"
    | "max_effective_tokens_exceeded"
    | "wall_clock_timeout_exceeded"
    | null;
  readonly message: string | null;
  readonly trippedAt: string | null;
  readonly trippedAtRequestIndex: number | null;
}

export interface ProxyMetrics extends ParsedUpstreamUsage {
  readonly startedAt: string;
  readonly elapsedMs: number;
  readonly limits: {
    readonly maxRequests: number;
    readonly maxEffectiveTokens: number;
    readonly timeoutMs: number;
  };
  readonly totalRequestsAttempted: number;
  readonly forwardedRequests: number;
  readonly blockedRequests: number;
  readonly breaker: CircuitBreakerState;
}

export interface EnvInspectionResult {
  readonly exists: boolean;
  readonly allKeys: string[];
  readonly nonEmptyAllowlistedKeys: string[];
  readonly missingRequiredKeys: string[];
  readonly aiMode?: string;
  readonly readyForLiveModel: boolean;
}

export interface LoadedAllowlistedModelEnv {
  readonly upstreamBaseUrl: string;
  readonly upstreamOrigin: string;
  readonly upstreamHostname: string;
  readonly upstreamBasePath: string;
  readonly upstreamApiKey: string;
  readonly modelId: string;
  readonly allowlistedKeysPresent: string[];
  readonly passthroughEnv: Record<string, string>;
}

export interface MeteredLlmProxyHandle {
  readonly origin: string;
  readonly port: number;
  readonly baseUrl: string;
  readonly clientApiKey: string;
  readonly tracesJsonlPath: string;
  readonly summaryJsonPath: string;
  readonly sanitizer: {
    sanitizeText(input: string): string;
    sanitizeHeaders(rawHeaders: unknown): Record<string, string>;
  };
  getMetrics(): ProxyMetrics;
  getBreakerState(): CircuitBreakerState;
  close(): Promise<void>;
}

export function isLoopbackHostname(hostname: string): boolean;
export function isPathInsideDir(parentDir: string, candidateDir: string): boolean;
export function parseDotEnvText(rawText: string): Record<string, string>;
export function inspectEnvFileKeys(options?: {
  readonly repoRoot?: string;
  readonly envFilePath?: string;
}): EnvInspectionResult;
export function loadAllowlistedModelEnv(options?: {
  readonly repoRoot?: string;
  readonly envFilePath?: string;
  readonly overrides?: Record<string, string | undefined>;
  readonly requireLoopbackUpstream?: boolean;
}): LoadedAllowlistedModelEnv;
export function verifyUpstreamModelListed(options: {
  readonly upstreamBaseUrl: string;
  readonly upstreamApiKey: string;
  readonly modelId: string;
  readonly timeoutMs?: number;
}): Promise<{
  readonly checked: boolean;
  readonly listed: boolean;
  readonly availableModels: string[];
}>;
export function parseUpstreamUsage(rawUsage: unknown): ParsedUpstreamUsage | null;
export function createTraceSanitizer(options?: {
  readonly secrets?: readonly string[];
  readonly sourceRepoRoot?: string | null;
  readonly targetWorktreeDir?: string | null;
  readonly runRootDir?: string | null;
  readonly artifactsDir?: string | null;
}): {
  sanitizeText(input: string): string;
  sanitizeHeaders(rawHeaders: unknown): Record<string, string>;
};
export function startMeteredLlmProxy(options: {
  readonly upstreamBaseUrl: string;
  readonly upstreamApiKey: string;
  readonly artifactsDir: string;
  readonly maxRequests?: number;
  readonly maxEffectiveTokens?: number;
  readonly timeoutMs?: number;
  readonly sourceRepoRoot?: string | null;
  readonly targetWorktreeDir?: string | null;
  readonly runRootDir?: string | null;
  readonly extraSecrets?: readonly string[];
  readonly requireLoopbackUpstream?: boolean;
  readonly onBreakerTrip?: (state: CircuitBreakerState) => void;
}): Promise<MeteredLlmProxyHandle>;
