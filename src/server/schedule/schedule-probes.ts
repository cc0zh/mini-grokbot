import { createHash } from "node:crypto";
import type { Schedule, ScheduleKind, ScheduleStatus } from "../../shared/schedule-protocol.js";
import type { Topic, WorkerState } from "../../shared/session-protocol.js";
import { parsePositiveIntEnv } from "../infra/sql-primitives.js";
import {
  cancelResponseBodySafe,
  guardedWebFetch,
  isWebFetchDenied,
  type WebFetchFn,
  type WebFetchValidateOptions,
} from "../infra/web-fetch-guard.js";

export type ScheduleExternalDigests = Readonly<Record<string, string | null | undefined>>;

type ScheduleExternalProbeInput = {
  readonly schedule: Schedule;
  readonly topic: Topic | null;
  readonly signal?: AbortSignal;
};

export type ScheduleProbeFn = (
  input: ScheduleExternalProbeInput,
) =>
  | Promise<ScheduleExternalDigests | null | undefined>
  | ScheduleExternalDigests
  | null
  | undefined;

export interface HttpScheduleProbeOptions extends WebFetchValidateOptions {
  readonly urls?: readonly string[];
  readonly extractTaskPromptUrls?: boolean;
  readonly timeoutMs?: number;
  readonly maxBodyBytes?: number;
  readonly now?: () => number;
  readonly fetchImpl?: WebFetchFn;
}

/* -------------------------------------------------------------------------- */
/* Private HTTP-Date, Retry-After & Bounded Stream SHA-256 Primitives         */
/* -------------------------------------------------------------------------- */

const MAX_PROBE_BODY_DIGEST_BYTES = 1024 * 1024;
const MAX_RETRY_AFTER_COOLDOWN_MS = 24 * 60 * 60 * 1_000;
const DEFAULT_PROBE_TIMEOUT_MS = 5_000;
const MIN_PROBE_TIMEOUT_MS = 50;
const MAX_PROBE_TIMEOUT_MS = 15_000;
const MAX_PROBE_URLS_PER_SCHEDULE = 8;
const MAX_CACHE_ENTRIES = 256;
const INLINE_URL_SCHEME_RE = /\b[a-zA-Z][a-zA-Z0-9+.-]*:\/\/[^\s"'<>)\]]+/g;

const MONTH_INDEX_BY_ABBR: Readonly<Record<string, number>> = Object.freeze({
  Jan: 0,
  Feb: 1,
  Mar: 2,
  Apr: 3,
  May: 4,
  Jun: 5,
  Jul: 6,
  Aug: 7,
  Sep: 8,
  Oct: 9,
  Nov: 10,
  Dec: 11,
});

const IMF_FIXDATE_RE =
  /^(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun), (\d{2}) ([A-Z][a-z]{2}) (\d{4}) (\d{2}):(\d{2}):(\d{2}) GMT$/;
const RFC850_DATE_RE =
  /^(?:Monday|Tuesday|Wednesday|Thursday|Friday|Saturday|Sunday), (\d{2})-([A-Z][a-z]{2})-(\d{2}) (\d{2}):(\d{2}):(\d{2}) GMT$/;
const ASCTIME_DATE_RE =
  /^(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun) ([A-Z][a-z]{2}) ( \d|\d{2}) (\d{2}):(\d{2}):(\d{2}) (\d{4})$/;

const sha256Hex = (value: string): string => createHash("sha256").update(value).digest("hex");
const strGroup = (match: RegExpExecArray, index: number): string => (match[index] ?? "").trim();
const intGroup = (match: RegExpExecArray, index: number): number =>
  Number.parseInt(strGroup(match, index) || "0", 10);

function buildValidatedUtcMs(
  year: number,
  monthAbbr: string,
  day: number,
  hour: number,
  minute: number,
  second: number,
): number | null {
  const monthIdx = MONTH_INDEX_BY_ABBR[monthAbbr];
  if (monthIdx === undefined) return null;
  if (day < 1 || day > 31 || hour > 23 || minute > 59 || second > 60) return null;
  const epochMs = Date.UTC(year, monthIdx, day, hour, minute, Math.min(59, second));
  const check = new Date(epochMs);
  return check.getUTCFullYear() === year &&
    check.getUTCMonth() === monthIdx &&
    check.getUTCDate() === day
    ? epochMs
    : null;
}

function resolveRfc850TwoDigitYear(twoDigitYear: number, nowMs: number): number {
  const currentYear = new Date(nowMs).getUTCFullYear();
  const candidate = Math.floor(currentYear / 100) * 100 + twoDigitYear;
  if (candidate - currentYear > 50) return candidate - 100;
  if (currentYear - candidate >= 50) return candidate + 100;
  return candidate;
}

function parseHttpDateUtcMs(rawDate: string, nowMs: number): number | null {
  const imf = IMF_FIXDATE_RE.exec(rawDate);
  if (imf) {
    return buildValidatedUtcMs(
      intGroup(imf, 3),
      strGroup(imf, 2),
      intGroup(imf, 1),
      intGroup(imf, 4),
      intGroup(imf, 5),
      intGroup(imf, 6),
    );
  }
  const rfc850 = RFC850_DATE_RE.exec(rawDate);
  if (rfc850) {
    return buildValidatedUtcMs(
      resolveRfc850TwoDigitYear(intGroup(rfc850, 3), nowMs),
      strGroup(rfc850, 2),
      intGroup(rfc850, 1),
      intGroup(rfc850, 4),
      intGroup(rfc850, 5),
      intGroup(rfc850, 6),
    );
  }
  const asc = ASCTIME_DATE_RE.exec(rawDate);
  if (asc) {
    return buildValidatedUtcMs(
      intGroup(asc, 6),
      strGroup(asc, 1),
      intGroup(asc, 2),
      intGroup(asc, 3),
      intGroup(asc, 4),
      intGroup(asc, 5),
    );
  }
  return null;
}

function parseRetryAfterMs(headerValue: string | null | undefined, nowMs: number): number | null {
  const trimmed = headerValue?.trim() ?? "";
  if (!trimmed) return null;
  if (/^\d+$/.test(trimmed)) {
    const seconds = Number.parseInt(trimmed, 10);
    return Number.isFinite(seconds) ? Math.min(MAX_RETRY_AFTER_COOLDOWN_MS, seconds * 1_000) : null;
  }
  const targetMs = parseHttpDateUtcMs(trimmed, nowMs);
  if (targetMs === null) return null;
  const delta = targetMs - nowMs;
  return delta <= 0 ? 0 : Math.min(MAX_RETRY_AFTER_COOLDOWN_MS, delta);
}

type BoundedBodyDigestResult =
  | { readonly ok: true; readonly sha256: string; readonly byteLength: number }
  | { readonly ok: false; readonly reason: "oversize" | "stream_error" };

async function computeBoundedResponseBodySha256(
  response: Response,
  maxBytes: number,
): Promise<BoundedBodyDigestResult> {
  const rawCl = response.headers.get("content-length")?.trim();
  if (rawCl && /^\d+$/.test(rawCl)) {
    const declaredLen = Number.parseInt(rawCl, 10);
    if (Number.isFinite(declaredLen) && declaredLen > maxBytes) {
      await cancelResponseBodySafe(response);
      return { ok: false, reason: "oversize" };
    }
  }
  if (!response.body) {
    return { ok: true, sha256: sha256Hex(""), byteLength: 0 };
  }
  const reader = response.body.getReader();
  const hash = createHash("sha256");
  let totalBytes = 0;
  try {
    while (true) {
      const step = await reader.read();
      if (step.done) break;
      totalBytes += step.value.byteLength;
      if (totalBytes > maxBytes) {
        await reader.cancel("external_probe_body_too_large").catch(() => {});
        return { ok: false, reason: "oversize" };
      }
      hash.update(step.value);
    }
    return { ok: true, sha256: hash.digest("hex"), byteLength: totalBytes };
  } catch {
    await reader.cancel("external_probe_stream_error").catch(() => {});
    return { ok: false, reason: "stream_error" };
  }
}

/* -------------------------------------------------------------------------- */
/* Outbound SSRF-Guarded External HTTP Signal Probe                           */
/* -------------------------------------------------------------------------- */

interface CachedEndpointState {
  readonly etag?: string;
  readonly lastModified?: string;
  readonly fingerprint?: string;
  readonly getOnly?: boolean;
  readonly cooldownUntilMs?: number;
}

function extractPromptCandidateUrls(taskPrompt: string): string[] {
  const matches = taskPrompt.match(INLINE_URL_SCHEME_RE);
  return matches
    ? matches.map((raw) => raw.replace(/[.,;:!?]+$/g, "")).filter((u) => u.length > 0)
    : [];
}

function normalizeProbeTargetKey(rawUrl: string): { targetUrl: string; digestKey: string } {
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

function createHttpScheduleProbe(options: HttpScheduleProbeOptions = {}): ScheduleProbeFn {
  const guardOptions = {
    lookupImpl: options.lookupImpl,
    allowLoopbackForTesting: options.allowLoopbackForTesting,
    allowedLoopbackOriginsForTesting: options.allowedLoopbackOriginsForTesting,
    fetchImpl: options.fetchImpl,
  };
  const timeoutMs =
    typeof options.timeoutMs === "number" && Number.isFinite(options.timeoutMs)
      ? Math.min(
          MAX_PROBE_TIMEOUT_MS,
          Math.max(MIN_PROBE_TIMEOUT_MS, Math.trunc(options.timeoutMs)),
        )
      : DEFAULT_PROBE_TIMEOUT_MS;
  const maxBodyBytes =
    typeof options.maxBodyBytes === "number" &&
    Number.isFinite(options.maxBodyBytes) &&
    options.maxBodyBytes >= 1
      ? Math.min(MAX_PROBE_BODY_DIGEST_BYTES, Math.trunc(options.maxBodyBytes))
      : MAX_PROBE_BODY_DIGEST_BYTES;
  const now = options.now ?? Date.now;
  const extractPrompt = options.extractTaskPromptUrls !== false;
  const cache = new Map<string, CachedEndpointState>();

  const executeSingleFetch = async (
    targetUrl: string,
    method: "HEAD" | "GET",
    headers: Record<string, string>,
    outerSignal: AbortSignal | undefined,
  ): Promise<
    { ok: true; response: Response } | { ok: false; denied: boolean; errorCode: string }
  > => {
    const timeoutSignal = AbortSignal.timeout(timeoutMs);
    const signal = outerSignal ? AbortSignal.any([outerSignal, timeoutSignal]) : timeoutSignal;
    try {
      const { response } = await guardedWebFetch(targetUrl, {
        ...guardOptions,
        maxRedirects: 0,
        timeoutMs,
        signal,
        method,
        headers,
      });
      return { ok: true, response };
    } catch (err) {
      if (isWebFetchDenied(err)) {
        return { ok: false, denied: true, errorCode: `external_probe_${err.code}` };
      }
      const timedOut =
        timeoutSignal.aborted ||
        Boolean(outerSignal?.aborted) ||
        (err instanceof Error && (err.name === "TimeoutError" || err.name === "AbortError"));
      return {
        ok: false,
        denied: false,
        errorCode: timedOut ? "external_probe_timeout" : "external_probe_network_error",
      };
    }
  };

  const probeEndpoint = async (
    scheduleId: string,
    rawUrl: string,
    outerSignal: AbortSignal | undefined,
  ): Promise<readonly [string, string]> => {
    const { targetUrl, digestKey } = normalizeProbeTargetKey(rawUrl);
    const cacheKey = `${scheduleId}:${sha256Hex(targetUrl)}`;
    const cached = cache.get(cacheKey);
    const nowMs = now();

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
    let fetched = await executeSingleFetch(targetUrl, methodUsed, headers, outerSignal);

    if (
      fetched.ok &&
      methodUsed === "HEAD" &&
      (fetched.response.status === 405 || fetched.response.status === 501)
    ) {
      await cancelResponseBodySafe(fetched.response);
      getOnly = true;
      methodUsed = "GET";
      setBoundedCache(cache, cacheKey, buildPreservedState(cached, true));
      fetched = await executeSingleFetch(targetUrl, "GET", headers, outerSignal);
    }

    if (!fetched.ok) {
      if (!fetched.denied && cached?.fingerprint) {
        setBoundedCache(cache, cacheKey, buildPreservedState(cached, getOnly));
        return [digestKey, cached.fingerprint];
      }
      throw new Error(fetched.errorCode);
    }

    const { response } = fetched;
    if (!response.ok) {
      if (response.status === 304) {
        await cancelResponseBodySafe(response);
        const etag = response.headers.get("etag")?.trim() || cached?.etag;
        const lastModified = response.headers.get("last-modified")?.trim() || cached?.lastModified;
        const fingerprint =
          cached?.fingerprint ?? sha256Hex(`304:${etag ?? ""}:${lastModified ?? ""}`);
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
        if (retryMs !== null && retryMs > 0) cooldownUntilMs = nowMs + retryMs;
      }
      await cancelResponseBodySafe(response);
      if (cached?.fingerprint || getOnly || cooldownUntilMs !== undefined) {
        setBoundedCache(cache, cacheKey, buildPreservedState(cached, getOnly, cooldownUntilMs));
      }
      if (cached?.fingerprint) return [digestKey, cached.fingerprint];
      throw new Error(`external_probe_http_${response.status}`);
    }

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
    if (methodUsed === "HEAD") {
      await cancelResponseBodySafe(response);
      const getFetched = await executeSingleFetch(targetUrl, "GET", headers, outerSignal);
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

    const bodyDigest = await computeBoundedResponseBodySha256(bodyResponse, maxBodyBytes);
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
    setBoundedCache(cache, cacheKey, { ...(getOnly ? { getOnly: true } : {}), fingerprint });
    return [digestKey, fingerprint];
  };

  return async (
    input: ScheduleExternalProbeInput,
  ): Promise<ScheduleExternalDigests | undefined> => {
    const configured = options.urls ?? [];
    const fromPrompt = extractPrompt ? extractPromptCandidateUrls(input.schedule.taskPrompt) : [];
    const uniqueUrls = [...new Set([...configured, ...fromPrompt])].slice(
      0,
      MAX_PROBE_URLS_PER_SCHEDULE,
    );
    if (uniqueUrls.length === 0) return undefined;

    const digests: Record<string, string> = {};
    for (const rawUrl of uniqueUrls) {
      const [digestKey, fingerprint] = await probeEndpoint(input.schedule.id, rawUrl, input.signal);
      digests[digestKey] = fingerprint;
    }
    return digests;
  };
}

export function resolveConfiguredScheduleProbe(
  env: NodeJS.ProcessEnv,
  externalProbe?: ScheduleProbeFn,
  externalProbeOptions?: HttpScheduleProbeOptions,
): ScheduleProbeFn | undefined {
  if (externalProbe) return externalProbe;
  if (externalProbeOptions) return createHttpScheduleProbe(externalProbeOptions);
  const rawUrls = env.DESK_SCHEDULE_PROBE_URLS?.trim() ?? "";
  if (!rawUrls && env.DESK_ENABLE_HTTP_EXTERNAL_PROBE?.trim() !== "1") return undefined;
  const urls = rawUrls ? rawUrls.split(/[\s,]+/).filter(Boolean) : undefined;
  const timeoutMs = parsePositiveIntEnv(env.DESK_SCHEDULE_PROBE_TIMEOUT_MS);
  return createHttpScheduleProbe({
    ...(urls?.length ? { urls } : {}),
    ...(timeoutMs ? { timeoutMs } : {}),
  });
}

/* -------------------------------------------------------------------------- */
/* Pure Schedule Digest Deduplication & Cadence Policy                        */
/* -------------------------------------------------------------------------- */

interface ScheduleDigestPolicyInput {
  readonly schedule: {
    readonly topicId: string;
    readonly workerSessionId: string | null;
    readonly taskPrompt: string;
    readonly workflowPresetId?: string | null | undefined;
    readonly workflowArgs?: Record<string, unknown> | null | undefined;
    readonly nextRunAt?: string | null | undefined;
    readonly updatedAt: string;
  };
  readonly topicTitle: string;
  readonly rules: ReadonlyArray<{ readonly source: string; readonly summary: string }>;
  readonly experiences: ReadonlyArray<{ readonly source: string; readonly summary: string }>;
  readonly workers: ReadonlyArray<{
    readonly id: string;
    readonly workerState: WorkerState;
    readonly lastReceipt: { readonly summary: string } | null;
  }>;
  readonly workspaceDigest?: string | null | undefined;
  readonly externalDigests?: ScheduleExternalDigests | null | undefined;
}

const compareUtf16CodeUnits = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

function normalizeExternalDigests(
  raw: ScheduleExternalDigests | null | undefined,
): ReadonlyArray<readonly [string, string]> | undefined {
  if (!raw) return undefined;
  const validRawEntries: Array<readonly [string, string, string]> = [];
  for (const [rawKey, rawVal] of Object.entries(raw)) {
    if (typeof rawVal !== "string") continue;
    const trimmedKey = rawKey.trim();
    const trimmedVal = rawVal.trim();
    if (trimmedKey.length > 0 && trimmedVal.length > 0) {
      validRawEntries.push([rawKey, trimmedKey, trimmedVal]);
    }
  }
  if (validRawEntries.length === 0) return undefined;
  validRawEntries.sort((a, b) => compareUtf16CodeUnits(a[0], b[0]));
  const converged = new Map<string, string>();
  for (const [, trimmedKey, trimmedVal] of validRawEntries) {
    converged.set(trimmedKey, trimmedVal);
  }
  return [...converged.entries()].sort((a, b) => compareUtf16CodeUnits(a[0], b[0]));
}

function serializeScheduleDigestInput(input: ScheduleDigestPolicyInput): string {
  const externalDigests = normalizeExternalDigests(input.externalDigests);
  return JSON.stringify({
    topicId: input.schedule.topicId,
    topicTitle: input.topicTitle,
    memoryRuleSummaries: input.rules.filter((r) => r.source === "owner").map((r) => r.summary),
    memoryExperienceSummaries: input.experiences
      .filter((item) => item.source === "owner")
      .map((item) => item.summary),
    taskPrompt: input.schedule.taskPrompt,
    ...(input.workspaceDigest ? { workspaceDigest: input.workspaceDigest } : {}),
    ...(externalDigests ? { externalDigests } : {}),
    ...(input.schedule.workflowPresetId
      ? {
          workflowPresetId: input.schedule.workflowPresetId,
          workflowArgs: input.schedule.workflowArgs,
          scheduledSlot: input.schedule.nextRunAt ?? input.schedule.updatedAt,
        }
      : {}),
    workerReceipts: input.workers
      .filter((w) => w.lastReceipt !== null && w.id !== input.schedule.workerSessionId)
      .map((w) => ({
        id: w.id,
        state: w.workerState,
        receipt: w.lastReceipt?.summary ?? null,
      })),
  });
}

const EVERY_PATTERN = /^every:(\d+)(s|m|h)$/i;
const DAILY_PATTERN = /^daily:(\d{1,2}):(\d{2})$/i;
const CRON_DAILY_PATTERN = /^(\d{1,2})\s+(\d{1,2})\s+\*\s+\*\s+\*$/;

type ScheduleCadence =
  | { type: "interval"; intervalMs: number }
  | { type: "daily"; hour: number; minute: number };

const INTERVAL_UNIT_LIMITS: Readonly<Record<string, { ms: number; max: number }>> = {
  s: { ms: 1_000, max: 86_400 },
  m: { ms: 60_000, max: 1_440 },
  h: { ms: 3_600_000, max: 168 },
};

function parseDailyHourMinute(
  hourRaw: string | undefined,
  minRaw: string | undefined,
): ScheduleCadence | null {
  const hour = Number.parseInt(hourRaw ?? "-1", 10);
  const minute = Number.parseInt(minRaw ?? "-1", 10);
  return hour >= 0 && hour <= 23 && minute >= 0 && minute <= 59
    ? { type: "daily", hour, minute }
    : null;
}

function parseCadence(cronExpr: string): ScheduleCadence | null {
  const trimmed = cronExpr.trim();
  const everyMatch = EVERY_PATTERN.exec(trimmed);
  if (everyMatch) {
    const count = Number.parseInt(everyMatch[1] ?? "0", 10);
    const spec = INTERVAL_UNIT_LIMITS[(everyMatch[2] ?? "").toLowerCase()];
    return spec && Number.isFinite(count) && count >= 1 && count <= spec.max
      ? { type: "interval", intervalMs: count * spec.ms }
      : null;
  }
  const dailyMatch = DAILY_PATTERN.exec(trimmed);
  if (dailyMatch) return parseDailyHourMinute(dailyMatch[1], dailyMatch[2]);
  const cronMatch = CRON_DAILY_PATTERN.exec(trimmed);
  return cronMatch ? parseDailyHourMinute(cronMatch[2], cronMatch[1]) : null;
}

function computeNextRunAt(
  input: {
    kind: ScheduleKind;
    cronExpr?: string | null | undefined;
    runAt?: string | null | undefined;
  },
  fromMs = Date.now(),
): string | null {
  if (input.kind === "once") {
    if (!input.runAt) return null;
    const ms = Date.parse(input.runAt);
    return Number.isNaN(ms) ? null : new Date(ms).toISOString();
  }
  if (!input.cronExpr) return null;
  const parsed = parseCadence(input.cronExpr);
  if (!parsed) return null;
  if (parsed.type === "interval") {
    return new Date(fromMs + parsed.intervalMs).toISOString();
  }
  const candidate = new Date(fromMs);
  candidate.setSeconds(0, 0);
  candidate.setHours(parsed.hour, parsed.minute, 0, 0);
  if (candidate.getTime() <= fromMs) candidate.setDate(candidate.getDate() + 1);
  return candidate.toISOString();
}

type ScheduleDecision =
  | { action: "skip"; reason: "schedule_not_active" | "worker_human_busy" | "focus_lease_active" }
  | { action: "noop"; digestHash: string; markCompleted: boolean; nextRunAt: string | null }
  | {
      action: "fire";
      digestHash: string;
      markCompleted: boolean;
      nextRunAt: string | null;
      targetWorkerBusy: boolean;
    };

function evaluateScheduleTick(input: {
  schedule: {
    id: string;
    topicId: string;
    workerSessionId: string | null;
    kind: ScheduleKind;
    cronExpr?: string | null | undefined;
    runAt?: string | null | undefined;
    status: ScheduleStatus;
    lastDigestHash: string | null;
  };
  topic: { id: string; autoDispatch: boolean } | null;
  topicWorkers: readonly { id: string; workerState: WorkerState }[];
  digestHash: string;
  nowMs?: number;
  focusLeaseExpiresAtMs?: number | null | undefined;
  activeHumanTurnWorkerIds?: ReadonlySet<string> | undefined;
  activeRunThreadIds?: ReadonlySet<string> | undefined;
}): ScheduleDecision {
  const nowMs = input.nowMs ?? Date.now();
  const { schedule } = input;
  if (schedule.status !== "active") return { action: "skip", reason: "schedule_not_active" };
  if (input.focusLeaseExpiresAtMs != null && nowMs < input.focusLeaseExpiresAtMs) {
    return { action: "skip", reason: "focus_lease_active" };
  }
  const relevantWorkers = schedule.workerSessionId
    ? input.topicWorkers.filter((w) => w.id === schedule.workerSessionId)
    : input.topicWorkers;
  if (relevantWorkers.some((w) => input.activeHumanTurnWorkerIds?.has(w.id))) {
    return { action: "skip", reason: "worker_human_busy" };
  }

  const nextRunAt = computeNextRunAt(schedule, nowMs);
  const markCompleted = schedule.kind === "once";
  if (schedule.lastDigestHash === input.digestHash) {
    return { action: "noop", digestHash: input.digestHash, markCompleted, nextRunAt };
  }

  const targetWorkerBusy = schedule.workerSessionId
    ? Boolean(input.activeRunThreadIds?.has(schedule.workerSessionId)) ||
      relevantWorkers.some((w) => w.workerState === "running")
    : false;
  return {
    action: "fire",
    digestHash: input.digestHash,
    markCompleted,
    nextRunAt,
    targetWorkerBusy,
  };
}

export const SchedulePolicy = Object.freeze({
  parseCadence,
  computeNextRunAt,
  evaluateTick: evaluateScheduleTick,
  serializeDigestInput: serializeScheduleDigestInput,
});
