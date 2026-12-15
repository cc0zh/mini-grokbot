import { createHash } from "node:crypto";

export const MAX_PROBE_BODY_DIGEST_BYTES = 1024 * 1024;
export const MAX_RETRY_AFTER_COOLDOWN_MS = 24 * 60 * 60 * 1_000;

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
  const clampedSec = Math.min(59, second);
  const epochMs = Date.UTC(year, monthIdx, day, hour, minute, clampedSec);
  const check = new Date(epochMs);
  if (
    check.getUTCFullYear() !== year ||
    check.getUTCMonth() !== monthIdx ||
    check.getUTCDate() !== day
  ) {
    return null;
  }
  return epochMs;
}

function resolveRfc850TwoDigitYear(twoDigitYear: number, nowMs: number): number {
  const currentYear = new Date(nowMs).getUTCFullYear();
  const centuryBase = Math.floor(currentYear / 100) * 100;
  const candidate = centuryBase + twoDigitYear;
  if (candidate - currentYear > 50) return candidate - 100;
  if (currentYear - candidate >= 50) return candidate + 100;
  return candidate;
}

function strGroup(match: RegExpExecArray, index: number): string {
  return (match[index] ?? "").trim();
}

function intGroup(match: RegExpExecArray, index: number): number {
  return Number.parseInt(strGroup(match, index) || "0", 10);
}

export function parseHttpDateUtcMs(rawDate: string, nowMs = Date.now()): number | null {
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
    const year = resolveRfc850TwoDigitYear(intGroup(rfc850, 3), nowMs);
    return buildValidatedUtcMs(
      year,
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

export function parseRetryAfterMs(
  headerValue: string | null | undefined,
  nowMs = Date.now(),
): number | null {
  const trimmed = headerValue?.trim() ?? "";
  if (!trimmed) return null;
  if (/^\d+$/.test(trimmed)) {
    const seconds = Number.parseInt(trimmed, 10);
    if (!Number.isFinite(seconds)) return null;
    return Math.min(MAX_RETRY_AFTER_COOLDOWN_MS, seconds * 1_000);
  }
  const targetMs = parseHttpDateUtcMs(trimmed, nowMs);
  if (targetMs === null) return null;
  const delta = targetMs - nowMs;
  return delta <= 0 ? 0 : Math.min(MAX_RETRY_AFTER_COOLDOWN_MS, delta);
}

export async function cancelResponseBodySafe(response: Response | null | undefined): Promise<void> {
  if (!response?.body) return;
  try {
    await response.body.cancel();
  } catch {
    // Ignore cancellation errors on already-closed or locked streams.
  }
}

export type BoundedBodyDigestResult =
  | { readonly ok: true; readonly sha256: string; readonly byteLength: number }
  | { readonly ok: false; readonly reason: "oversize" | "stream_error" };

export async function computeBoundedResponseBodySha256(
  response: Response,
  maxBytes = MAX_PROBE_BODY_DIGEST_BYTES,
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
    return {
      ok: true,
      sha256: createHash("sha256").update("").digest("hex"),
      byteLength: 0,
    };
  }
  const reader = response.body.getReader();
  const hash = createHash("sha256");
  let totalBytes = 0;
  try {
    while (true) {
      const step = await reader.read();
      if (step.done) break;
      const chunk = step.value;
      totalBytes += chunk.byteLength;
      if (totalBytes > maxBytes) {
        await reader.cancel("external_probe_body_too_large").catch(() => {});
        return { ok: false, reason: "oversize" };
      }
      hash.update(chunk);
    }
    return { ok: true, sha256: hash.digest("hex"), byteLength: totalBytes };
  } catch {
    await reader.cancel("external_probe_stream_error").catch(() => {});
    return { ok: false, reason: "stream_error" };
  }
}
