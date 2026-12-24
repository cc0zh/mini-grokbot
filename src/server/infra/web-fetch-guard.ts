import { lookup as dnsLookup } from "node:dns/promises";
import { BlockList, isIP } from "node:net";
import { forwardAbortSignals } from "./timers.js";
export async function cancelResponseBodySafe(response: Response | null | undefined): Promise<void> {
  if (!response?.body) return;
  try {
    await response.body.cancel();
  } catch {
    // Ignore cancellation errors on already-closed or locked streams.
  }
}

const MAX_WEB_FETCH_REDIRECTS = 5;
const DEFAULT_GUARD_TIMEOUT_MS = 15_000;

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const SENSITIVE_CROSS_ORIGIN_HEADERS = new Set(["authorization", "cookie", "proxy-authorization"]);
const BODY_SPECIFIC_HEADERS = new Set([
  "content-encoding",
  "content-language",
  "content-length",
  "content-location",
  "content-type",
]);
const ALWAYS_BLOCKED_EXACT_HOSTS = new Set(["internal", "ip6-localhost", "ip6-loopback", "local"]);

type WebFetchDenyCode =
  | "invalid_url"
  | "unsupported_protocol"
  | "credentials_forbidden"
  | "blocked_hostname"
  | "blocked_ip"
  | "dns_lookup_empty"
  | "redirect_location_missing"
  | "redirect_loop"
  | "too_many_redirects";

class WebFetchDeniedError extends Error {
  readonly code: WebFetchDenyCode;

  constructor(code: WebFetchDenyCode, message: string) {
    super(message);
    this.name = "WebFetchDenied";
    this.code = code;
  }
}

export function isWebFetchDenied(err: unknown): err is Error & { readonly code: WebFetchDenyCode } {
  return err instanceof WebFetchDeniedError;
}

type DnsResolvedAddress = {
  readonly address: string;
  readonly family?: number;
};

export type WebFetchDnsLookup = (hostname: string) => Promise<readonly DnsResolvedAddress[]>;
// biome-ignore lint/style/noRestrictedGlobals: type-only alias for injectable guarded fetch signature
export type WebFetchFn = typeof fetch;

interface WebFetchValidateOptions {
  readonly lookupImpl?: WebFetchDnsLookup | undefined;
  /** Only an explicitly configured search endpoint may use its own loopback origin. */
  readonly loopbackOrigin?: string | undefined;
}

export interface WebFetchGuardOptions extends WebFetchValidateOptions {
  readonly fetchImpl?: WebFetchFn | undefined;
  readonly maxRedirects?: number | undefined;
  readonly timeoutMs?: number | undefined;
  readonly signal?: AbortSignal | undefined;
  readonly method?: string | undefined;
  readonly headers?: Readonly<Record<string, string>> | undefined;
  readonly body?: RequestInit["body"] | undefined;
}

type GuardedWebFetchResult = {
  readonly response: Response;
  readonly finalUrl: string;
  readonly parsedFinalUrl: URL;
  readonly redirectCount: number;
  readonly release: () => void;
};

function createIpv4BlockList(includeLoopback: boolean): BlockList {
  const bl = new BlockList();
  bl.addSubnet("0.0.0.0", 8, "ipv4");
  bl.addSubnet("10.0.0.0", 8, "ipv4");
  bl.addSubnet("100.64.0.0", 10, "ipv4");
  if (includeLoopback) bl.addSubnet("127.0.0.0", 8, "ipv4");
  bl.addSubnet("169.254.0.0", 16, "ipv4");
  bl.addSubnet("172.16.0.0", 12, "ipv4");
  bl.addSubnet("192.0.0.0", 24, "ipv4");
  bl.addSubnet("192.168.0.0", 16, "ipv4");
  bl.addSubnet("198.18.0.0", 15, "ipv4");
  bl.addSubnet("224.0.0.0", 4, "ipv4");
  bl.addSubnet("240.0.0.0", 4, "ipv4");
  return bl;
}

function createIpv6BlockList(includeLoopback: boolean): BlockList {
  const bl = new BlockList();
  bl.addAddress("::", "ipv6");
  if (includeLoopback) bl.addAddress("::1", "ipv6");
  bl.addSubnet("100::", 64, "ipv6");
  bl.addSubnet("fc00::", 7, "ipv6");
  bl.addSubnet("fe80::", 10, "ipv6");
  bl.addSubnet("ff00::", 8, "ipv6");
  return bl;
}

const FULL_IPV4_BLOCKS = createIpv4BlockList(true);
const NON_LOOPBACK_IPV4_BLOCKS = createIpv4BlockList(false);
const FULL_IPV6_BLOCKS = createIpv6BlockList(true);
const NON_LOOPBACK_IPV6_BLOCKS = createIpv6BlockList(false);

function ipv4FromWords(hi: number, lo: number): string {
  return `${(hi >>> 8) & 0xff}.${hi & 0xff}.${(lo >>> 8) & 0xff}.${lo & 0xff}`;
}

function normalizeTrailingIpv4InIpv6(ip: string): string {
  if (!ip.includes(".")) return ip;
  const lastColon = ip.lastIndexOf(":");
  const octets = ip
    .slice(lastColon + 1)
    .split(".")
    .map((part) => Number.parseInt(part, 10));
  const hi = ((octets[0] ?? 0) << 8) | (octets[1] ?? 0);
  const lo = ((octets[2] ?? 0) << 8) | (octets[3] ?? 0);
  return `${ip.slice(0, lastColon + 1)}${hi.toString(16)}:${lo.toString(16)}`;
}

type Ipv6Words = readonly [number, number, number, number, number, number, number, number];

function parseIpv6Words(ip: string): Ipv6Words | null {
  if (isIP(ip) !== 6) return null;
  const normalized = normalizeTrailingIpv4InIpv6(ip.toLowerCase());
  let groups: string[];
  if (normalized.includes("::")) {
    const [leftRaw = "", rightRaw = ""] = normalized.split("::");
    const left = leftRaw.length > 0 ? leftRaw.split(":") : [];
    const right = rightRaw.length > 0 ? rightRaw.split(":") : [];
    const zeros = Array.from({ length: Math.max(0, 8 - left.length - right.length) }, () => "0");
    groups = [...left, ...zeros, ...right];
  } else {
    groups = normalized.split(":");
  }
  if (groups.length !== 8) return null;
  const parsed = groups.map((g) => Number.parseInt(g, 16) & 0xffff);
  return parsed as unknown as Ipv6Words;
}

function extractEmbeddedIpv4FromIpv6(w: Ipv6Words): string[] {
  const [w0, w1, w2, w3, w4, w5, w6, w7] = w;
  const leadingZeros4 = (w0 | w1 | w2 | w3) === 0;
  if (leadingZeros4 && (w4 | w5) === 0xffff && (w4 === 0 || w5 === 0)) {
    return [ipv4FromWords(w6, w7)];
  }
  if (leadingZeros4 && (w4 | w5) === 0 && (w6 !== 0 || w7 > 1)) {
    return [ipv4FromWords(w6, w7)];
  }
  if (w0 === 0x0064 && w1 === 0xff9b) {
    return [ipv4FromWords(w6, w7)];
  }
  if (w0 === 0x2002) {
    return [ipv4FromWords(w1, w2)];
  }
  if (w0 === 0x2001 && w1 === 0x0000) {
    return [ipv4FromWords(w2, w3), ipv4FromWords(w6 ^ 0xffff, w7 ^ 0xffff)];
  }
  return [];
}

function isBlockedIpAddress(rawAddress: string, allowLoopback: boolean): boolean {
  const trimmed = rawAddress.trim().toLowerCase();
  const unwrapped =
    trimmed.startsWith("[") && trimmed.endsWith("]") ? trimmed.slice(1, -1) : trimmed;
  if (!unwrapped || unwrapped.includes("%")) return true;
  const family = isIP(unwrapped);
  if (family === 4) {
    return (allowLoopback ? NON_LOOPBACK_IPV4_BLOCKS : FULL_IPV4_BLOCKS).check(unwrapped, "ipv4");
  }
  if (family !== 6) return true;
  if ((allowLoopback ? NON_LOOPBACK_IPV6_BLOCKS : FULL_IPV6_BLOCKS).check(unwrapped, "ipv6")) {
    return true;
  }
  const words = parseIpv6Words(unwrapped);
  if (!words) return true;
  const embeddedV4 = extractEmbeddedIpv4FromIpv6(words);
  const v4Blocks = allowLoopback ? NON_LOOPBACK_IPV4_BLOCKS : FULL_IPV4_BLOCKS;
  return embeddedV4.some((v4) => v4Blocks.check(v4, "ipv4"));
}

function isBlockedHostname(hostNoDot: string, allowLoopback: boolean): boolean {
  if (ALWAYS_BLOCKED_EXACT_HOSTS.has(hostNoDot)) return true;
  if (hostNoDot.endsWith(".local") || hostNoDot.endsWith(".internal")) return true;
  if (hostNoDot === "localhost" || hostNoDot.endsWith(".localhost")) return !allowLoopback;
  return false;
}

const defaultLookupAll: WebFetchDnsLookup = (hostname) =>
  dnsLookup(hostname, { all: true, verbatim: true });

function parseAndCheckUrlSyntax(rawUrl: string): {
  parsed: URL;
  unwrappedHost: string;
  hostNoDot: string;
} {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    throw new WebFetchDeniedError("invalid_url", "Invalid target URL");
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new WebFetchDeniedError("unsupported_protocol", "Only http and https are allowed");
  }
  if (parsed.username.length > 0 || parsed.password.length > 0) {
    throw new WebFetchDeniedError("credentials_forbidden", "Embedded URL credentials are denied");
  }
  const lowerHost = parsed.hostname.toLowerCase();
  if (!lowerHost) {
    throw new WebFetchDeniedError("invalid_url", "Target URL is missing a hostname");
  }
  if (lowerHost.includes("%")) {
    throw new WebFetchDeniedError("blocked_ip", "IPv6 zone identifiers are denied");
  }
  const unwrappedHost =
    lowerHost.startsWith("[") && lowerHost.endsWith("]") ? lowerHost.slice(1, -1) : lowerHost;
  const hostNoDot = unwrappedHost.replace(/\.+$/, "");
  if (!hostNoDot) {
    throw new WebFetchDeniedError("invalid_url", "Target URL hostname is empty");
  }
  return { parsed, unwrappedHost, hostNoDot };
}

export async function validateWebFetchUrl(
  rawUrl: string,
  options: WebFetchValidateOptions = {},
): Promise<URL> {
  const { parsed, unwrappedHost, hostNoDot } = parseAndCheckUrlSyntax(rawUrl);
  const allowLoopback = parsed.origin === options.loopbackOrigin;

  const literalIp =
    isIP(unwrappedHost) !== 0 ? unwrappedHost : isIP(hostNoDot) !== 0 ? hostNoDot : null;
  if (literalIp !== null) {
    if (isBlockedIpAddress(literalIp, allowLoopback)) {
      throw new WebFetchDeniedError("blocked_ip", "Target IP address is non-public");
    }
    return parsed;
  }

  if (isBlockedHostname(hostNoDot, allowLoopback)) {
    throw new WebFetchDeniedError("blocked_hostname", "Target hostname is restricted");
  }

  const lookupImpl = options.lookupImpl ?? defaultLookupAll;
  const records = await lookupImpl(hostNoDot);
  if (!Array.isArray(records) || records.length === 0) {
    throw new WebFetchDeniedError("dns_lookup_empty", "DNS lookup returned zero addresses");
  }
  for (const rec of records) {
    if (!rec?.address || isBlockedIpAddress(rec.address, allowLoopback)) {
      throw new WebFetchDeniedError(
        "blocked_ip",
        "Target hostname resolved to a non-public IP address",
      );
    }
  }
  return parsed;
}

function createHeaderStore(
  initial?: Readonly<Record<string, string>>,
): Map<string, { name: string; value: string }> {
  const map = new Map<string, { name: string; value: string }>();
  for (const [name, value] of Object.entries(initial ?? {})) {
    map.set(name.toLowerCase(), { name, value });
  }
  return map;
}

function materializeHeaders(
  store: ReadonlyMap<string, { name: string; value: string }>,
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const { name, value } of store.values()) {
    out[name] = value;
  }
  return out;
}

function applyRedirectTransition(params: {
  status: number;
  method: string;
  body: RequestInit["body"] | undefined;
  crossOrigin: boolean;
  headerStore: Map<string, { name: string; value: string }>;
}): { nextMethod: string; nextBody: RequestInit["body"] | undefined } {
  const { status, method, body, crossOrigin, headerStore } = params;
  if (crossOrigin) {
    for (const key of SENSITIVE_CROSS_ORIGIN_HEADERS) {
      headerStore.delete(key);
    }
  }
  const downgradeToGet =
    (status === 303 && method !== "HEAD") ||
    ((status === 301 || status === 302) && method === "POST");
  if (!downgradeToGet) {
    return { nextMethod: method, nextBody: body };
  }
  for (const key of BODY_SPECIFIC_HEADERS) {
    headerStore.delete(key);
  }
  return { nextMethod: "GET", nextBody: undefined };
}

function resolveNextRedirectUrl(location: string | null, current: URL): URL {
  const trimmed = location?.trim() ?? "";
  if (!trimmed) {
    throw new WebFetchDeniedError(
      "redirect_location_missing",
      "Redirect response missing Location header",
    );
  }
  try {
    return new URL(trimmed, current);
  } catch {
    throw new WebFetchDeniedError("invalid_url", "Invalid redirect Location URL");
  }
}

export async function guardedWebFetch(
  rawUrl: string,
  options: WebFetchGuardOptions = {},
): Promise<GuardedWebFetchResult> {
  // biome-ignore lint/nursery/noJsRestrictedProperties: web-fetch-guard.ts is the guarded network boundary
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  const maxRedirects = options.maxRedirects ?? MAX_WEB_FETCH_REDIRECTS;
  const timeoutMs = options.timeoutMs ?? DEFAULT_GUARD_TIMEOUT_MS;
  const headerStore = createHeaderStore(options.headers);

  let parsedCurrent = await validateWebFetchUrl(rawUrl, options);
  let currentUrl = parsedCurrent.toString();
  let currentMethod = (options.method ?? "GET").toUpperCase();
  let currentBody = options.body;
  const visited = new Set<string>([`${currentMethod} ${currentUrl}`]);

  for (let hop = 0; ; hop += 1) {
    const timeoutSignal = AbortSignal.timeout(timeoutMs);
    const forwarded = options.signal ? forwardAbortSignals(options.signal, timeoutSignal) : null;
    const releaseHop = () => forwarded?.release();
    let response: Response;
    try {
      response = await fetchImpl(currentUrl, {
        method: currentMethod,
        headers: materializeHeaders(headerStore),
        ...(currentBody !== undefined ? { body: currentBody } : {}),
        redirect: "manual",
        credentials: "omit",
        signal: forwarded?.signal ?? timeoutSignal,
      });
    } catch (err) {
      releaseHop();
      throw err;
    }

    if (!REDIRECT_STATUSES.has(response.status)) {
      if (response.url && response.url !== currentUrl) {
        try {
          parsedCurrent = await validateWebFetchUrl(response.url, options);
          currentUrl = parsedCurrent.toString();
        } catch (err) {
          await cancelResponseBodySafe(response);
          releaseHop();
          throw err;
        }
      }
      return {
        response,
        finalUrl: currentUrl,
        parsedFinalUrl: parsedCurrent,
        redirectCount: hop,
        release: releaseHop,
      };
    }

    await cancelResponseBodySafe(response);
    releaseHop();
    if (hop >= maxRedirects) {
      throw new WebFetchDeniedError(
        "too_many_redirects",
        `Exceeded maximum redirect hops (${maxRedirects})`,
      );
    }
    const candidateNext = resolveNextRedirectUrl(response.headers.get("location"), parsedCurrent);
    const transition = applyRedirectTransition({
      status: response.status,
      method: currentMethod,
      body: currentBody,
      crossOrigin: candidateNext.origin !== parsedCurrent.origin,
      headerStore,
    });
    const validatedNext = await validateWebFetchUrl(candidateNext.toString(), options);
    const nextUrl = validatedNext.toString();
    const visitKey = `${transition.nextMethod} ${nextUrl}`;
    if (visited.has(visitKey)) {
      throw new WebFetchDeniedError("redirect_loop", "Redirect loop detected");
    }
    visited.add(visitKey);
    parsedCurrent = validatedNext;
    currentUrl = nextUrl;
    currentMethod = transition.nextMethod;
    currentBody = transition.nextBody;
  }
}
