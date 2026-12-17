import { createHash } from "node:crypto";
import type { Schedule } from "../../shared/schedule-protocol.js";
import type { Topic } from "../../shared/session-protocol.js";
import {
  cancelResponseBodySafe,
  guardedWebFetch,
  isWebFetchDenied,
  type WebFetchFn,
  type WebFetchValidateOptions,
} from "../infra/web-fetch-guard.js";
import {
  computeBoundedResponseBodySha256,
  MAX_PROBE_BODY_DIGEST_BYTES,
  parseRetryAfterMs,
} from "./schedule-probe-http.js";

const DEFAULT_PROBE_TIMEOUT_MS = 5_000;
const MIN_PROBE_TIMEOUT_MS = 50;
const MAX_PROBE_TIMEOUT_MS = 15_000;
const MAX_PROBE_URLS_PER_SCHEDULE = 8;
const MAX_CACHE_ENTRIES = 256;
const INLINE_URL_SCHEME_RE = /\b[a-zA-Z][a-zA-Z0-9+.-]*:\/\/[^\s"'<>)\]]+/g;

export interface HttpScheduleExternalProbeOptions extends WebFetchValidateOptions {
  readonly urls?: readonly string[];
  readonly extractTaskPromptUrls?: boolean;
  readonly timeoutMs?: number;
  readonly maxBodyBytes?: number;
  readonly now?: () => number;
  readonly fetchImpl?: WebFetchFn;
}

interface ProbeGuardForwardOptions extends WebFetchValidateOptions {
  readonly fetchImpl?: WebFetchFn | undefined;
}

interface CachedEndpointState {
  readonly etag?: string;
  readonly lastModified?: string;
  readonly fingerprint?: string;
  readonly getOnly?: boolean;
  readonly cooldownUntilMs?: number;
}

const sha256Hex = (value: string): string => createHash("sha256").update(value).digest("hex");

function extractPromptCandidateUrls(taskPrompt: string): string[] {
  const matches = taskPrompt.match(INLINE_URL_SCHEME_RE);
  if (!matches) return [];
  return matches.map((raw) => raw.replace(/[.,;:!?]+$/g, "")).filter((u) => u.length > 0);
}

function normalizeProbeTargetKey(rawUrl: string): {
  targetUrl: string;
  digestKey: string;
} {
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

function clampMaxBodyBytes(raw?: number): number {
  if (typeof raw !== "number" || !Number.isFinite(raw) || raw < 1) {
    return MAX_PROBE_BODY_DIGEST_BYTES;
  }
  return Math.min(MAX_PROBE_BODY_DIGEST_BYTES, Math.trunc(raw));
}

function setBoundedCache(
  cache: Map<string, CachedEndpointState>,
  key: string,
  entry: CachedEndpointState,
): void {
  if (cache.has(key)) {
    cache.delete(key);
  } else if (cache.size >= MAX_CACHE_ENTRIES) {
    const oldest = cache.keys().next().value;
    if (oldest !== undefined) cache.delete(oldest);
  }
  cache.set(key, entry);
}

function buildPreservedState(
  cached: CachedEndpointState | undefined,
  getOnly: boolean,
  cooldownUntilMs?: number,
): CachedEndpointState {
  return {
    ...(cached?.etag ? { etag: cached.etag } : {}),
    ...(cached?.lastModified ? { lastModified: cached.lastModified } : {}),
    ...(cached?.fingerprint ? { fingerprint: cached.fingerprint } : {}),
    ...(getOnly ? { getOnly: true } : {}),
    ...(cooldownUntilMs !== undefined ? { cooldownUntilMs } : {}),
  };
}

async function executeSingleFetch(params: {
  readonly guardOptions: ProbeGuardForwardOptions;
  readonly targetUrl: string;
  readonly method: "HEAD" | "GET";
  readonly headers: Record<string, string>;
  readonly timeoutMs: number;
  readonly outerSignal: AbortSignal | undefined;
}): Promise<{ ok: true; response: Response } | { ok: false; denied: boolean; errorCode: string }> {
  const timeoutSignal = AbortSignal.timeout(params.timeoutMs);
  const signal = params.outerSignal
    ? AbortSignal.any([params.outerSignal, timeoutSignal])
    : timeoutSignal;
  try {
    const { response } = await guardedWebFetch(params.targetUrl, {
      ...params.guardOptions,
      maxRedirects: 0,
      timeoutMs: params.timeoutMs,
      signal,
      method: params.method,
      headers: params.headers,
    });
    return { ok: true, response };
  } catch (err) {
    if (isWebFetchDenied(err)) {
      return {
        ok: false,
        denied: true,
        errorCode: `external_probe_${err.code}`,
      };
    }
    const timedOut =
      timeoutSignal.aborted ||
      Boolean(params.outerSignal?.aborted) ||
      (err instanceof Error && (err.name === "TimeoutError" || err.name === "AbortError"));
    return {
      ok: false,
      denied: false,
      errorCode: timedOut ? "external_probe_timeout" : "external_probe_network_error",
    };
  }
}

async function handleNonOkProbeResponse(params: {
  readonly response: Response;
  readonly digestKey: string;
  readonly cacheKey: string;
  readonly cache: Map<string, CachedEndpointState>;
  readonly cached: CachedEndpointState | undefined;
  readonly getOnly: boolean;
  readonly nowMs: number;
}): Promise<readonly [string, string]> {
  const { response, digestKey, cacheKey, cache, cached, getOnly, nowMs } = params;
  if (response.status === 304) {
    await cancelResponseBodySafe(response);
    const etag = response.headers.get("etag")?.trim() || cached?.etag;
    const lastModified = response.headers.get("last-modified")?.trim() || cached?.lastModified;
    const fingerprint = cached?.fingerprint ?? sha256Hex(`304:${etag ?? ""}:${lastModified ?? ""}`);
    setBoundedCache(cache, cacheKey, {
      ...(etag ? { etag } : {}),
      ...(lastModified ? { lastModified } : {}),
      ...(getOnly ? { getOnly: true } : {}),
      fingerprint,
    });
    return [digestKey, fingerprint];
  }

  let cooldownUntilMs: number | undefined;
  if (response.status === 429 || response.status === 503) {
    const retryMs = parseRetryAfterMs(response.headers.get("retry-after"), nowMs);
    if (retryMs !== null && retryMs > 0) {
      cooldownUntilMs = nowMs + retryMs;
    }
  }
  await cancelResponseBodySafe(response);

  if (cached?.fingerprint || getOnly || cooldownUntilMs !== undefined) {
    setBoundedCache(cache, cacheKey, buildPreservedState(cached, getOnly, cooldownUntilMs));
  }
  if (cached?.fingerprint) {
    return [digestKey, cached.fingerprint];
  }
  throw new Error(`external_probe_http_${response.status}`);
}

async function handleOkProbeResponse(params: {
  readonly response: Response;
  readonly methodUsed: "HEAD" | "GET";
  readonly getOnly: boolean;
  readonly targetUrl: string;
  readonly headers: Record<string, string>;
  readonly timeoutMs: number;
  readonly maxBodyBytes: number;
  readonly outerSignal: AbortSignal | undefined;
  readonly guardOptions: ProbeGuardForwardOptions;
  readonly digestKey: string;
  readonly cacheKey: string;
  readonly cache: Map<string, CachedEndpointState>;
  readonly cached: CachedEndpointState | undefined;
}): Promise<readonly [string, string]> {
  const { response, getOnly, digestKey, cacheKey, cache, cached } = params;
  const etag = response.headers.get("etag")?.trim() || undefined;
  const lastModified = response.headers.get("last-modified")?.trim() || undefined;

  if (etag !== undefined || lastModified !== undefined) {
    await cancelResponseBodySafe(response);
    const contentLength = response.headers.get("content-length")?.trim() || "";
    const fingerprint = sha256Hex(
      JSON.stringify([response.status, etag ?? "", lastModified ?? "", contentLength]),
    );
    setBoundedCache(cache, cacheKey, {
      ...(etag ? { etag } : {}),
      ...(lastModified ? { lastModified } : {}),
      ...(getOnly ? { getOnly: true } : {}),
      fingerprint,
    });
    return [digestKey, fingerprint];
  }

  let bodyResponse = response;
  if (params.methodUsed === "HEAD") {
    await cancelResponseBodySafe(response);
    const getFetched = await executeSingleFetch({
      guardOptions: params.guardOptions,
      targetUrl: params.targetUrl,
      method: "GET",
      headers: params.headers,
      timeoutMs: params.timeoutMs,
      outerSignal: params.outerSignal,
    });
    if (!getFetched.ok) {
      if (!getFetched.denied && cached?.fingerprint) {
        setBoundedCache(cache, cacheKey, buildPreservedState(cached, getOnly));
        return [digestKey, cached.fingerprint];
      }
      throw new Error(getFetched.errorCode);
    }
    if (!getFetched.response.ok) {
      await cancelResponseBodySafe(getFetched.response);
      if (cached?.fingerprint) {
        setBoundedCache(cache, cacheKey, buildPreservedState(cached, getOnly));
        return [digestKey, cached.fingerprint];
      }
      throw new Error(`external_probe_http_${getFetched.response.status}`);
    }
    bodyResponse = getFetched.response;
  }

  const bodyDigest = await computeBoundedResponseBodySha256(bodyResponse, params.maxBodyBytes);
  if (!bodyDigest.ok) {
    if (cached?.fingerprint) {
      setBoundedCache(cache, cacheKey, buildPreservedState(cached, getOnly));
      return [digestKey, cached.fingerprint];
    }
    throw new Error(
      bodyDigest.reason === "oversize"
        ? "external_probe_body_too_large"
        : "external_probe_stream_error",
    );
  }

  const fingerprint = sha256Hex(
    JSON.stringify([bodyResponse.status, "body-sha256", bodyDigest.sha256]),
  );
  setBoundedCache(cache, cacheKey, {
    ...(getOnly ? { getOnly: true } : {}),
    fingerprint,
  });
  return [digestKey, fingerprint];
}

async function probeSingleEndpoint(params: {
  readonly scheduleId: string;
  readonly rawUrl: string;
  readonly timeoutMs: number;
  readonly maxBodyBytes: number;
  readonly now: () => number;
  readonly outerSignal: AbortSignal | undefined;
  readonly guardOptions: ProbeGuardForwardOptions;
  readonly cache: Map<string, CachedEndpointState>;
}): Promise<readonly [digestKey: string, fingerprint: string]> {
  const { targetUrl, digestKey } = normalizeProbeTargetKey(params.rawUrl);
  const cacheKey = `${params.scheduleId}:${sha256Hex(targetUrl)}`;
  const cached = params.cache.get(cacheKey);
  const nowMs = params.now();

  if (cached?.cooldownUntilMs !== undefined && nowMs < cached.cooldownUntilMs) {
    if (cached.fingerprint) return [digestKey, cached.fingerprint];
    throw new Error("external_probe_cooldown_active");
  }

  const headers: Record<string, string> = {
    Accept: "*/*",
    "User-Agent": "mini-grokbot-schedule-probe/0.1",
    ...(cached?.etag ? { "If-None-Match": cached.etag } : {}),
    ...(cached?.lastModified ? { "If-Modified-Since": cached.lastModified } : {}),
  };

  let getOnly = Boolean(cached?.getOnly);
  let methodUsed: "HEAD" | "GET" = getOnly ? "GET" : "HEAD";
  let fetched = await executeSingleFetch({
    guardOptions: params.guardOptions,
    targetUrl,
    method: methodUsed,
    headers,
    timeoutMs: params.timeoutMs,
    outerSignal: params.outerSignal,
  });

  if (
    fetched.ok &&
    methodUsed === "HEAD" &&
    (fetched.response.status === 405 || fetched.response.status === 501)
  ) {
    await cancelResponseBodySafe(fetched.response);
    getOnly = true;
    methodUsed = "GET";
    setBoundedCache(params.cache, cacheKey, buildPreservedState(cached, true));
    fetched = await executeSingleFetch({
      guardOptions: params.guardOptions,
      targetUrl,
      method: "GET",
      headers,
      timeoutMs: params.timeoutMs,
      outerSignal: params.outerSignal,
    });
  }

  if (!fetched.ok) {
    if (!fetched.denied && cached?.fingerprint) {
      setBoundedCache(params.cache, cacheKey, buildPreservedState(cached, getOnly));
      return [digestKey, cached.fingerprint];
    }
    throw new Error(fetched.errorCode);
  }

  if (!fetched.response.ok) {
    return handleNonOkProbeResponse({
      response: fetched.response,
      digestKey,
      cacheKey,
      cache: params.cache,
      cached,
      getOnly,
      nowMs,
    });
  }

  return handleOkProbeResponse({
    response: fetched.response,
    methodUsed,
    getOnly,
    targetUrl,
    headers,
    timeoutMs: params.timeoutMs,
    maxBodyBytes: params.maxBodyBytes,
    outerSignal: params.outerSignal,
    guardOptions: params.guardOptions,
    digestKey,
    cacheKey,
    cache: params.cache,
    cached,
  });
}

export function createHttpScheduleExternalProbe(
  options: HttpScheduleExternalProbeOptions = {},
): ScheduleExternalProbePort {
  const guardOptions: ProbeGuardForwardOptions = {
    lookupImpl: options.lookupImpl,
    allowLoopbackForTesting: options.allowLoopbackForTesting,
    allowedLoopbackOriginsForTesting: options.allowedLoopbackOriginsForTesting,
    fetchImpl: options.fetchImpl,
  };
  const timeoutMs = clampProbeTimeoutMs(options.timeoutMs);
  const maxBodyBytes = clampMaxBodyBytes(options.maxBodyBytes);
  const now = options.now ?? Date.now;
  const extractPrompt = options.extractTaskPromptUrls !== false;
  const cache = new Map<string, CachedEndpointState>();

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
          maxBodyBytes,
          now,
          outerSignal: input.signal,
          guardOptions,
          cache,
        });
        digests[digestKey] = fingerprint;
      }
      return digests;
    },
  };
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
