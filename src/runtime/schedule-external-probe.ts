import { createHash } from "node:crypto";
import type {
  ScheduleExternalDigests,
  ScheduleExternalProbeInput,
  ScheduleExternalProbePort,
} from "../contracts/index.js";

const DEFAULT_PROBE_TIMEOUT_MS = 5_000;
const MIN_PROBE_TIMEOUT_MS = 50;
const MAX_PROBE_TIMEOUT_MS = 15_000;
const MAX_PROBE_URLS_PER_SCHEDULE = 8;
const MAX_CACHE_ENTRIES = 256;
const INLINE_URL_SCHEME_RE = /\b[a-zA-Z][a-zA-Z0-9+.-]*:\/\/[^\s"'<>)\]]+/g;

export interface HttpScheduleExternalProbeOptions {
  readonly urls?: readonly string[];
  readonly extractTaskPromptUrls?: boolean;
  readonly timeoutMs?: number;
  readonly fetchImpl?: typeof fetch;
}

interface CachedHeadEntry {
  readonly etag?: string;
  readonly lastModified?: string;
  readonly fingerprint: string;
}

const sha256Hex = (value: string): string => createHash("sha256").update(value).digest("hex");

function extractPromptCandidateUrls(taskPrompt: string): string[] {
  const matches = taskPrompt.match(INLINE_URL_SCHEME_RE);
  if (!matches) return [];
  return matches.map((raw) => raw.replace(/[.,;:!?]+$/g, "")).filter((u) => u.length > 0);
}

function validateSafeProbeUrl(rawUrl: string): { targetUrl: string; digestKey: string } {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    throw new Error("external_probe_invalid_url");
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error("external_probe_unsupported_protocol");
  }
  if (parsed.username.length > 0 || parsed.password.length > 0) {
    throw new Error("external_probe_credentials_forbidden");
  }
  parsed.hash = "";
  const queryDigest = parsed.search ? `?q=${sha256Hex(parsed.search).slice(0, 16)}` : "";
  return {
    targetUrl: parsed.toString(),
    digestKey: `${parsed.origin}${parsed.pathname}${queryDigest}`,
  };
}

function clampProbeTimeoutMs(raw?: number): number {
  if (typeof raw !== "number" || !Number.isFinite(raw)) return DEFAULT_PROBE_TIMEOUT_MS;
  return Math.min(MAX_PROBE_TIMEOUT_MS, Math.max(MIN_PROBE_TIMEOUT_MS, Math.trunc(raw)));
}

function setBoundedCache(
  cache: Map<string, CachedHeadEntry>,
  key: string,
  entry: CachedHeadEntry,
): void {
  if (cache.has(key)) {
    cache.delete(key);
  } else if (cache.size >= MAX_CACHE_ENTRIES) {
    const oldest = cache.keys().next().value;
    if (oldest !== undefined) cache.delete(oldest);
  }
  cache.set(key, entry);
}

async function probeSingleEndpoint(params: {
  readonly scheduleId: string;
  readonly rawUrl: string;
  readonly timeoutMs: number;
  readonly outerSignal: AbortSignal | undefined;
  readonly fetchImpl: typeof fetch;
  readonly cache: Map<string, CachedHeadEntry>;
}): Promise<readonly [digestKey: string, fingerprint: string]> {
  const { targetUrl, digestKey } = validateSafeProbeUrl(params.rawUrl);
  const cacheKey = `${params.scheduleId}:${sha256Hex(targetUrl)}`;
  const cached = params.cache.get(cacheKey);
  const headers: Record<string, string> = {
    Accept: "*/*",
    "User-Agent": "mini-grokbot-schedule-probe/0.1",
    ...(cached?.etag ? { "If-None-Match": cached.etag } : {}),
    ...(cached?.lastModified ? { "If-Modified-Since": cached.lastModified } : {}),
  };
  const timeoutSignal = AbortSignal.timeout(params.timeoutMs);
  const signal = params.outerSignal
    ? AbortSignal.any([params.outerSignal, timeoutSignal])
    : timeoutSignal;

  let response: Response;
  try {
    response = await params.fetchImpl(targetUrl, {
      method: "HEAD",
      headers,
      redirect: "error",
      credentials: "omit",
      signal,
    });
  } catch (err) {
    const timedOut =
      timeoutSignal.aborted ||
      Boolean(params.outerSignal?.aborted) ||
      (err instanceof Error && (err.name === "TimeoutError" || err.name === "AbortError"));
    throw new Error(timedOut ? "external_probe_timeout" : "external_probe_network_error");
  }

  if (response.status === 304) {
    if (cached) {
      setBoundedCache(params.cache, cacheKey, cached);
      return [digestKey, cached.fingerprint];
    }
    const fallbackFp = sha256Hex(`304:${response.headers.get("etag")?.trim() ?? ""}`);
    return [digestKey, fallbackFp];
  }
  if (!response.ok) {
    throw new Error(`external_probe_http_${response.status}`);
  }

  const etag = response.headers.get("etag")?.trim() || undefined;
  const lastModified = response.headers.get("last-modified")?.trim() || undefined;
  const contentLength = response.headers.get("content-length")?.trim() || "";
  const fingerprint = sha256Hex(
    JSON.stringify([response.status, etag ?? "", lastModified ?? "", contentLength]),
  );
  setBoundedCache(params.cache, cacheKey, {
    ...(etag ? { etag } : {}),
    ...(lastModified ? { lastModified } : {}),
    fingerprint,
  });
  return [digestKey, fingerprint];
}

export function createHttpScheduleExternalProbe(
  options: HttpScheduleExternalProbeOptions = {},
): ScheduleExternalProbePort {
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  const timeoutMs = clampProbeTimeoutMs(options.timeoutMs);
  const extractPrompt = options.extractTaskPromptUrls !== false;
  const cache = new Map<string, CachedHeadEntry>();

  return {
    async probe(input: ScheduleExternalProbeInput): Promise<ScheduleExternalDigests | undefined> {
      const configured = options.urls ?? [];
      const fromPrompt = extractPrompt ? extractPromptCandidateUrls(input.schedule.taskPrompt) : [];
      const uniqueUrls = [...new Set([...configured, ...fromPrompt])].slice(
        0,
        MAX_PROBE_URLS_PER_SCHEDULE,
      );
      if (uniqueUrls.length === 0) return undefined;

      const digests: Record<string, string> = {};
      for (const rawUrl of uniqueUrls) {
        const [digestKey, fingerprint] = await probeSingleEndpoint({
          scheduleId: input.schedule.id,
          rawUrl,
          timeoutMs,
          outerSignal: input.signal,
          fetchImpl,
          cache,
        });
        digests[digestKey] = fingerprint;
      }
      return digests;
    },
  };
}
