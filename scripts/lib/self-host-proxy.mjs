import { randomUUID } from "node:crypto";
import { once } from "node:events";
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:http";
import os from "node:os";
import path from "node:path";

export const DEFAULT_MAX_REQUESTS = 45;
export const DEFAULT_MAX_EFFECTIVE_TOKENS = 250_000;
export const DEFAULT_TIMEOUT_MS = 540_000;

export const ENV_CONFIG_ALLOWLIST = Object.freeze([
  "AI_MODE",
  "OPENAI_BASE_URL",
  "OPENAI_API_KEY",
  "OPENAI_MODEL",
  "OPENAI_BACKGROUND_MODEL",
  "OPENAI_CONTEXT_WINDOW",
  "OPENAI_MAX_TOKENS",
  "OPENAI_SUPPORTS_VISION",
  "WEB_SEARCH_ENDPOINT",
]);

const ALLOWLIST_SET = new Set(ENV_CONFIG_ALLOWLIST);

const SENSITIVE_HEADER_RE =
  /^(?:authorization|proxy-authorization|x-api-key|api-key|cf-aig-authorization|cookie|set-cookie)$/i;

const HOP_BY_HOP_REQ_HEADER_RE =
  /^(?:host|connection|keep-alive|transfer-encoding|content-length|upgrade|proxy-connection)$/i;

const HOP_BY_HOP_RES_HEADER_RE =
  /^(?:connection|keep-alive|transfer-encoding|content-length|content-encoding)$/i;

function nonNegInt(val) {
  return typeof val === "number" && Number.isFinite(val) && val >= 0 ? Math.trunc(val) : 0;
}

export function isLoopbackHostname(hostname) {
  const clean = String(hostname ?? "")
    .trim()
    .toLowerCase()
    .replace(/^\[|\]$/g, "");
  return clean === "127.0.0.1" || clean === "localhost" || clean === "::1";
}

export function isPathInsideDir(parentDir, candidateDir) {
  const parentReal = existsSync(parentDir)
    ? realpathSync.native(parentDir)
    : path.resolve(parentDir);
  const candAbs = existsSync(candidateDir)
    ? realpathSync.native(candidateDir)
    : path.resolve(candidateDir);
  const normParent = process.platform === "win32" ? parentReal.toLowerCase() : parentReal;
  const normCand = process.platform === "win32" ? candAbs.toLowerCase() : candAbs;
  const rel = path.relative(normParent, normCand);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

export function parseDotEnvText(rawText) {
  if (rawText.startsWith("\uFEFF")) {
    throw new Error("UTF-8 BOM detected in .env; save .env as UTF-8 without BOM.");
  }
  const parsed = {};
  for (const rawLine of rawText.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const body = line.startsWith("export ") ? line.slice(7).trim() : line;
    const eqIdx = body.indexOf("=");
    if (eqIdx <= 0) continue;
    const key = body.slice(0, eqIdx).trim();
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) continue;
    let val = body.slice(eqIdx + 1).trim();
    if (
      (val.startsWith('"') && val.endsWith('"') && val.length >= 2) ||
      (val.startsWith("'") && val.endsWith("'") && val.length >= 2)
    ) {
      val = val.slice(1, -1);
    }
    parsed[key] = val;
  }
  return parsed;
}

export function inspectEnvFileKeys({ repoRoot, envFilePath } = {}) {
  const targetPath = envFilePath
    ? path.resolve(envFilePath)
    : repoRoot
      ? path.join(path.resolve(repoRoot), ".env")
      : path.resolve(".env");
  if (!existsSync(targetPath)) {
    return {
      exists: false,
      allKeys: [],
      nonEmptyAllowlistedKeys: [],
      missingRequiredKeys: ["OPENAI_BASE_URL", "OPENAI_API_KEY", "OPENAI_MODEL"],
      readyForLiveModel: false,
    };
  }
  const parsed = parseDotEnvText(readFileSync(targetPath, "utf8"));
  const allKeys = Object.keys(parsed);
  const nonEmptyAllowlistedKeys = ENV_CONFIG_ALLOWLIST.filter(
    (k) => typeof parsed[k] === "string" && parsed[k].trim().length > 0,
  );
  const required = ["OPENAI_BASE_URL", "OPENAI_API_KEY", "OPENAI_MODEL"];
  const missingRequiredKeys = required.filter(
    (k) => typeof parsed[k] !== "string" || parsed[k].trim().length === 0,
  );
  const aiMode = (parsed.AI_MODE ?? "live").trim();
  return {
    exists: true,
    allKeys,
    nonEmptyAllowlistedKeys,
    missingRequiredKeys,
    aiMode,
    readyForLiveModel: missingRequiredKeys.length === 0 && aiMode === "live",
  };
}

export function loadAllowlistedModelEnv({
  repoRoot,
  envFilePath,
  overrides = {},
  requireLoopbackUpstream = false,
} = {}) {
  const resolvedEnvPath = envFilePath
    ? path.resolve(envFilePath)
    : repoRoot
      ? path.join(path.resolve(repoRoot), ".env")
      : null;

  const fileEntries =
    resolvedEnvPath && existsSync(resolvedEnvPath)
      ? parseDotEnvText(readFileSync(resolvedEnvPath, "utf8"))
      : {};

  const allowlisted = {};
  for (const [key, value] of Object.entries(fileEntries)) {
    if (ALLOWLIST_SET.has(key) && typeof value === "string" && value.trim().length > 0) {
      allowlisted[key] = value.trim();
    }
  }
  for (const [key, value] of Object.entries(overrides)) {
    if (ALLOWLIST_SET.has(key) && typeof value === "string" && value.trim().length > 0) {
      allowlisted[key] = value.trim();
    }
  }

  const aiMode = allowlisted.AI_MODE ?? "live";
  if (aiMode !== "live") {
    throw new Error(`AI_MODE must be "live" (got "${aiMode}")`);
  }

  const upstreamBaseUrl = allowlisted.OPENAI_BASE_URL ?? "";
  const upstreamApiKey = allowlisted.OPENAI_API_KEY ?? "";
  const modelId = allowlisted.OPENAI_MODEL ?? "";
  if (!upstreamBaseUrl) throw new Error("Missing required model config: OPENAI_BASE_URL");
  if (!upstreamApiKey) throw new Error("Missing required model config: OPENAI_API_KEY");
  if (!modelId) throw new Error("Missing required model config: OPENAI_MODEL");

  const parsedUrl = URL.parse(upstreamBaseUrl);
  if (
    !parsedUrl ||
    !/^https?:\/\/[^/@]+(?:\/|$)/i.test(upstreamBaseUrl) ||
    /[?#\\\s]/.test(upstreamBaseUrl) ||
    /\/chat\/completions\/*$/i.test(parsedUrl.pathname)
  ) {
    throw new Error(
      "OPENAI_BASE_URL must be an HTTP(S) API root without credentials, query, fragment, or /chat/completions suffix",
    );
  }

  if (requireLoopbackUpstream && !isLoopbackHostname(parsedUrl.hostname)) {
    throw new Error(
      `Dry-run loopback guard blocked non-loopback upstream host "${parsedUrl.hostname}". External LLM endpoints are forbidden in dry-run mode.`,
    );
  }

  const passthroughEnv = {
    AI_MODE: "live",
    OPENAI_MODEL: modelId,
  };
  for (const optKey of [
    "OPENAI_BACKGROUND_MODEL",
    "OPENAI_CONTEXT_WINDOW",
    "OPENAI_MAX_TOKENS",
    "OPENAI_SUPPORTS_VISION",
    "WEB_SEARCH_ENDPOINT",
  ]) {
    if (allowlisted[optKey]) {
      passthroughEnv[optKey] = allowlisted[optKey];
    }
  }

  return {
    upstreamBaseUrl: parsedUrl.href.replace(/\/+$/, ""),
    upstreamOrigin: parsedUrl.origin,
    upstreamHostname: parsedUrl.hostname,
    upstreamBasePath: parsedUrl.pathname.replace(/\/+$/, ""),
    upstreamApiKey,
    modelId,
    allowlistedKeysPresent: Object.keys(allowlisted).sort(),
    passthroughEnv,
  };
}

export async function verifyUpstreamModelListed({
  upstreamBaseUrl,
  upstreamApiKey,
  modelId,
  timeoutMs = 5_000,
}) {
  const cleanBase = String(upstreamBaseUrl ?? "").replace(/\/+$/, "");
  if (!cleanBase || !modelId) {
    return { checked: false, listed: true, availableModels: [] };
  }
  let res;
  try {
    res = await fetch(`${cleanBase}/models`, {
      method: "GET",
      headers: {
        Accept: "application/json",
        ...(upstreamApiKey ? { Authorization: `Bearer ${upstreamApiKey}` } : {}),
      },
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch {
    // Upstream /models probe is optional metadata discovery; network/timeout defers to live run.
    return { checked: false, listed: true, availableModels: [] };
  }

  if (res.status !== 200) {
    return { checked: false, listed: true, availableModels: [] };
  }

  let body;
  try {
    body = await res.json();
  } catch {
    return { checked: false, listed: true, availableModels: [] };
  }

  if (!body || typeof body !== "object" || !Array.isArray(body.data)) {
    return { checked: false, listed: true, availableModels: [] };
  }

  const availableModels = body.data
    .map((entry) => (entry && typeof entry === "object" ? entry.id : null))
    .filter((id) => typeof id === "string" && id.trim().length > 0);

  if (availableModels.length === 0) {
    return { checked: false, listed: true, availableModels: [] };
  }

  const listed = availableModels.includes(modelId);
  return { checked: true, listed, availableModels };
}

export function parseUpstreamUsage(rawUsage) {
  if (!rawUsage || typeof rawUsage !== "object") return null;
  const u = rawUsage;
  const details =
    u.prompt_tokens_details && typeof u.prompt_tokens_details === "object"
      ? u.prompt_tokens_details
      : null;

  const hasPromptTokens = u.prompt_tokens !== undefined && u.prompt_tokens !== null;
  const rawPromptOrInput = nonNegInt(u.prompt_tokens ?? u.input_tokens);
  const completionTokens = nonNegInt(u.completion_tokens ?? u.output_tokens);
  const cachedPromptTokens = nonNegInt(
    details?.cached_tokens ??
      u.cache_read_input_tokens ??
      u.prompt_cache_hit_tokens ??
      u.cached_tokens,
  );
  const cacheWriteTokens = nonNegInt(
    details?.cache_write_tokens ?? u.cache_creation_input_tokens ?? u.prompt_cache_write_tokens,
  );

  const promptTokens = hasPromptTokens
    ? rawPromptOrInput
    : rawPromptOrInput + cachedPromptTokens + cacheWriteTokens;
  const uncachedPromptTokens = hasPromptTokens
    ? Math.max(0, promptTokens - cachedPromptTokens)
    : rawPromptOrInput;
  const effectiveTokens = uncachedPromptTokens + completionTokens;
  const totalTokens =
    typeof u.total_tokens === "number" && Number.isFinite(u.total_tokens) && u.total_tokens >= 0
      ? Math.trunc(u.total_tokens)
      : promptTokens + completionTokens;

  if (
    promptTokens === 0 &&
    completionTokens === 0 &&
    cachedPromptTokens === 0 &&
    cacheWriteTokens === 0 &&
    totalTokens === 0
  ) {
    return null;
  }

  return {
    promptTokens,
    cachedPromptTokens,
    cacheWriteTokens,
    uncachedPromptTokens,
    completionTokens,
    effectiveTokens,
    totalTokens,
  };
}

function extractUsageFromParsedPayload(payload) {
  if (!payload || typeof payload !== "object") return null;
  const top = parseUpstreamUsage(payload.usage);
  if (top) return top;
  if (Array.isArray(payload.choices) && payload.choices.length > 0) {
    const first = payload.choices[0];
    if (first && typeof first === "object") {
      return parseUpstreamUsage(first.usage);
    }
  }
  return null;
}

function escapeRegExp(str) {
  return str.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function buildPathReplacementPairs(rawPath, placeholder) {
  if (!rawPath || typeof rawPath !== "string") return [];
  const resolved = path.resolve(rawPath).replace(/[\\/]+$/, "");
  if (resolved.length < 4) return [];
  const posix = resolved.replaceAll("\\", "/");
  const winSingle = resolved.replaceAll("/", "\\");
  const winDouble = winSingle.replaceAll("\\", "\\\\");
  const variants = [...new Set([winDouble, winSingle, posix])].sort((a, b) => b.length - a.length);
  const flags = process.platform === "win32" ? "gi" : "g";
  return variants.map((v) => ({
    re: new RegExp(escapeRegExp(v), flags),
    placeholder,
  }));
}

export function createTraceSanitizer({
  secrets = [],
  sourceRepoRoot = null,
  targetWorktreeDir = null,
  runRootDir = null,
  artifactsDir = null,
} = {}) {
  const secretStrings = [
    ...new Set(
      secrets
        .filter((s) => typeof s === "string" && s.trim().length >= 6)
        .flatMap((s) => {
          const trimmed = s.trim();
          const jsonEscaped = JSON.stringify(trimmed).slice(1, -1);
          return [trimmed, jsonEscaped];
        }),
    ),
  ].sort((a, b) => b.length - a.length);

  const pathRules = [
    ...buildPathReplacementPairs(targetWorktreeDir, "<WORKTREE>"),
    ...buildPathReplacementPairs(sourceRepoRoot, "<SOURCE_REPO>"),
    ...buildPathReplacementPairs(artifactsDir, "<ARTIFACTS_DIR>"),
    ...buildPathReplacementPairs(runRootDir, "<RUN_TMP>"),
    ...buildPathReplacementPairs(os.tmpdir(), "<TMPDIR>"),
    ...buildPathReplacementPairs(os.homedir(), "<USER_HOME>"),
  ];

  function sanitizeText(input) {
    if (typeof input !== "string" || input.length === 0) return "";
    let out = input;
    for (const sec of secretStrings) {
      out = out.replaceAll(sec, "[REDACTED_SECRET]");
    }
    out = out.replace(/\bBearer\s+[A-Za-z0-9._~+/=-]{6,}/gi, "Bearer [REDACTED]");
    out = out.replace(/\bsk-[A-Za-z0-9_-]{8,}/g, "sk-[REDACTED]");
    for (const rule of pathRules) {
      out = out.replace(rule.re, rule.placeholder);
    }
    out = out.replace(/[A-Za-z]:(?:\\\\|\\|\/)Users(?:\\\\|\\|\/)[^\\/"'\s]+/gi, "<USER_HOME>");
    out = out.replace(/(?:\/Users|\/home)\/[^\\/"'\s]+/g, "<USER_HOME>");
    return out;
  }

  function sanitizeHeaders(rawHeaders) {
    const clean = {};
    if (!rawHeaders || typeof rawHeaders !== "object") return clean;
    const entries =
      typeof rawHeaders.entries === "function"
        ? Array.from(rawHeaders.entries())
        : Object.entries(rawHeaders);
    for (const [rawKey, rawVal] of entries) {
      if (SENSITIVE_HEADER_RE.test(rawKey)) continue;
      const valStr = Array.isArray(rawVal) ? rawVal.join(", ") : String(rawVal ?? "");
      clean[rawKey.toLowerCase()] = sanitizeText(valStr);
    }
    return clean;
  }

  return { sanitizeText, sanitizeHeaders };
}

function emptyUsage() {
  return {
    promptTokens: 0,
    cachedPromptTokens: 0,
    cacheWriteTokens: 0,
    uncachedPromptTokens: 0,
    completionTokens: 0,
    effectiveTokens: 0,
    totalTokens: 0,
  };
}

export async function startMeteredLlmProxy({
  upstreamBaseUrl,
  upstreamApiKey,
  artifactsDir,
  maxRequests = DEFAULT_MAX_REQUESTS,
  maxEffectiveTokens = DEFAULT_MAX_EFFECTIVE_TOKENS,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  sourceRepoRoot = null,
  targetWorktreeDir = null,
  runRootDir = null,
  extraSecrets = [],
  requireLoopbackUpstream = false,
  onBreakerTrip,
}) {
  if (!Number.isInteger(maxRequests) || maxRequests < 1) {
    throw new Error(`maxRequests must be a positive integer (got ${maxRequests})`);
  }
  if (!Number.isInteger(maxEffectiveTokens) || maxEffectiveTokens < 1) {
    throw new Error(`maxEffectiveTokens must be a positive integer (got ${maxEffectiveTokens})`);
  }
  if (!Number.isInteger(timeoutMs) || timeoutMs < 1) {
    throw new Error(`timeoutMs must be a positive integer (got ${timeoutMs})`);
  }
  if (!artifactsDir || typeof artifactsDir !== "string") {
    throw new Error("artifactsDir is required for sanitized proxy trace persistence");
  }

  const resolvedArtifactsDir = path.resolve(artifactsDir);
  if (sourceRepoRoot && isPathInsideDir(sourceRepoRoot, resolvedArtifactsDir)) {
    throw new Error("artifactsDir must be outside sourceRepoRoot (never inside Git repository)");
  }
  if (targetWorktreeDir && isPathInsideDir(targetWorktreeDir, resolvedArtifactsDir)) {
    throw new Error("artifactsDir must be outside targetWorktreeDir (never inside Git worktree)");
  }

  const upstreamUrl = URL.parse(upstreamBaseUrl);
  if (!upstreamUrl || !/^https?:$/i.test(upstreamUrl.protocol)) {
    throw new Error(`Invalid upstreamBaseUrl: "${upstreamBaseUrl}"`);
  }
  if (requireLoopbackUpstream && !isLoopbackHostname(upstreamUrl.hostname)) {
    throw new Error(
      `Loopback guard rejected non-loopback upstream "${upstreamUrl.hostname}" in startMeteredLlmProxy`,
    );
  }

  mkdirSync(resolvedArtifactsDir, { recursive: true });
  const tracesJsonlPath = path.join(resolvedArtifactsDir, "proxy-traces.jsonl");
  const summaryJsonPath = path.join(resolvedArtifactsDir, "proxy-summary.json");

  const clientApiKey = `loopback-proxy-token-${randomUUID()}`;
  const sanitizer = createTraceSanitizer({
    secrets: [upstreamApiKey, clientApiKey, ...extraSecrets],
    sourceRepoRoot,
    targetWorktreeDir,
    runRootDir,
    artifactsDir: resolvedArtifactsDir,
  });

  const upstreamOrigin = upstreamUrl.origin;
  const upstreamBasePath = upstreamUrl.pathname.replace(/\/+$/, "");
  const proxyMountPrefix = `/__proxy/${upstreamUrl.hostname}`;

  const startedAtMs = Date.now();
  const startedAtIso = new Date(startedAtMs).toISOString();
  const activeControllers = new Set();

  let totalRequestsAttempted = 0;
  let forwardedRequests = 0;
  let blockedRequests = 0;
  const cumulative = emptyUsage();

  const breaker = {
    tripped: false,
    code: null,
    message: null,
    trippedAt: null,
    trippedAtRequestIndex: null,
  };

  function getMetrics() {
    return {
      startedAt: startedAtIso,
      elapsedMs: Date.now() - startedAtMs,
      limits: { maxRequests, maxEffectiveTokens, timeoutMs },
      totalRequestsAttempted,
      forwardedRequests,
      blockedRequests,
      ...cumulative,
      breaker: { ...breaker },
    };
  }

  function writeSummarySnapshot() {
    const payload = JSON.stringify(getMetrics(), null, 2);
    writeFileSync(summaryJsonPath, `${sanitizer.sanitizeText(payload)}\n`, "utf8");
  }

  function appendTraceRecord(record) {
    const line = sanitizer.sanitizeText(JSON.stringify(record));
    appendFileSync(tracesJsonlPath, `${line}\n`, "utf8");
    writeSummarySnapshot();
  }

  function tripBreaker(code, message, requestIndex) {
    if (!breaker.tripped) {
      breaker.tripped = true;
      breaker.code = code;
      breaker.message = sanitizer.sanitizeText(message);
      breaker.trippedAt = new Date().toISOString();
      breaker.trippedAtRequestIndex = requestIndex;
      writeSummarySnapshot();
      for (const ctrl of activeControllers) {
        try {
          ctrl.abort(new Error(code));
        } catch {
          // Ignore already aborted controller.
        }
      }
      activeControllers.clear();
      if (typeof onBreakerTrip === "function") {
        queueMicrotask(() => {
          onBreakerTrip({ ...breaker });
        });
      }
    }
    return { ...breaker };
  }

  const deadlineTimer = setTimeout(() => {
    tripBreaker(
      "wall_clock_timeout_exceeded",
      `Wall-clock timeout exceeded (${timeoutMs}ms limit)`,
      totalRequestsAttempted,
    );
  }, timeoutMs);
  deadlineTimer.unref();

  function resolveUpstreamPath(rawReqUrl) {
    const reqUrl = rawReqUrl || "/";
    if (reqUrl.startsWith(proxyMountPrefix)) {
      const stripped = reqUrl.slice(proxyMountPrefix.length);
      return stripped.startsWith("/") ? stripped : `/${stripped}`;
    }
    if (upstreamBasePath && !reqUrl.startsWith(upstreamBasePath)) {
      return `${upstreamBasePath}${reqUrl.startsWith("/") ? reqUrl : `/${reqUrl}`}`;
    }
    return reqUrl;
  }

  function applyRequestUsageDelta(prevReqUsage, nextReqUsage, reqIndex) {
    cumulative.promptTokens += nextReqUsage.promptTokens - prevReqUsage.promptTokens;
    cumulative.cachedPromptTokens +=
      nextReqUsage.cachedPromptTokens - prevReqUsage.cachedPromptTokens;
    cumulative.cacheWriteTokens += nextReqUsage.cacheWriteTokens - prevReqUsage.cacheWriteTokens;
    cumulative.uncachedPromptTokens +=
      nextReqUsage.uncachedPromptTokens - prevReqUsage.uncachedPromptTokens;
    cumulative.completionTokens += nextReqUsage.completionTokens - prevReqUsage.completionTokens;
    cumulative.effectiveTokens += nextReqUsage.effectiveTokens - prevReqUsage.effectiveTokens;
    cumulative.totalTokens += nextReqUsage.totalTokens - prevReqUsage.totalTokens;

    if (cumulative.effectiveTokens > maxEffectiveTokens) {
      tripBreaker(
        "max_effective_tokens_exceeded",
        `Cumulative effective tokens (${cumulative.effectiveTokens}) exceeded hard limit (${maxEffectiveTokens})`,
        reqIndex,
      );
    }
  }

  function parseSseDataLine(line, currentUsage, reqIndex) {
    const trimmed = line.trim();
    if (!trimmed.startsWith("data:")) return currentUsage;
    const payloadText = trimmed.slice(5).trim();
    if (!payloadText || payloadText === "[DONE]") return currentUsage;
    try {
      const parsed = JSON.parse(payloadText);
      const extracted = extractUsageFromParsedPayload(parsed);
      if (extracted) {
        applyRequestUsageDelta(currentUsage, extracted, reqIndex);
        return extracted;
      }
    } catch {
      // Ignore malformed/partial non-JSON SSE data frame.
    }
    return currentUsage;
  }

  const server = createServer(async (req, res) => {
    const reqStartedMs = Date.now();
    const reqStartedIso = new Date(reqStartedMs).toISOString();
    totalRequestsAttempted += 1;
    const reqIndex = totalRequestsAttempted;
    const method = req.method ?? "POST";
    const rawReqUrl = req.url ?? "/";
    const forwardedPath = resolveUpstreamPath(rawReqUrl);
    const sanitizedReqHeaders = sanitizer.sanitizeHeaders(req.headers);

    const reqChunks = [];
    for await (const chunk of req) {
      reqChunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    }
    const reqBodyBuf = Buffer.concat(reqChunks);
    const sanitizedReqBody = sanitizer.sanitizeText(reqBodyBuf.toString("utf8"));

    const rejectWithBreaker = (code, message) => {
      const state = breaker.tripped ? { ...breaker } : tripBreaker(code, message, reqIndex);
      blockedRequests += 1;
      const status = state.code === "wall_clock_timeout_exceeded" ? 504 : 429;
      const errBody = JSON.stringify({
        error: {
          code: `circuit_breaker_${state.code}`,
          message: state.message,
          type: "circuit_breaker_error",
        },
      });
      res.writeHead(status, {
        "Content-Type": "application/json; charset=utf-8",
      });
      res.end(errBody);
      appendTraceRecord({
        requestIndex: reqIndex,
        timestamp: reqStartedIso,
        durationMs: Date.now() - reqStartedMs,
        method,
        path: sanitizer.sanitizeText(forwardedPath),
        statusCode: status,
        blockedByBreaker: true,
        breakerCode: state.code,
        requestHeaders: sanitizedReqHeaders,
        responseHeaders: { "content-type": "application/json; charset=utf-8" },
        usage: emptyUsage(),
        cumulativeUsage: {
          forwardedRequests,
          blockedRequests,
          ...cumulative,
        },
        requestBody: sanitizedReqBody,
        responseStream: sanitizer.sanitizeText(errBody),
      });
    };

    if (breaker.tripped) {
      rejectWithBreaker(breaker.code, breaker.message ?? "Circuit breaker already tripped");
      return;
    }
    if (Date.now() - startedAtMs > timeoutMs) {
      rejectWithBreaker(
        "wall_clock_timeout_exceeded",
        `Wall-clock timeout exceeded (${timeoutMs}ms limit)`,
      );
      return;
    }
    if (forwardedRequests + 1 > maxRequests) {
      rejectWithBreaker(
        "max_requests_exceeded",
        `LLM request #${forwardedRequests + 1} exceeded hard limit (${maxRequests})`,
      );
      return;
    }
    if (cumulative.effectiveTokens > maxEffectiveTokens) {
      rejectWithBreaker(
        "max_effective_tokens_exceeded",
        `Cumulative effective tokens (${cumulative.effectiveTokens}) exceeded hard limit (${maxEffectiveTokens})`,
      );
      return;
    }

    forwardedRequests += 1;
    const reqController = new AbortController();
    activeControllers.add(reqController);
    const onClientClose = () => {
      if (!res.writableEnded) {
        reqController.abort(new Error("downstream_client_closed"));
      }
    };
    res.on("close", onClientClose);

    let reqUsage = emptyUsage();
    let statusCode = 502;
    let sanitizedResHeaders = {};
    const responseTextParts = [];

    try {
      const outboundHeaders = { "accept-encoding": "identity" };
      for (const [k, v] of Object.entries(req.headers)) {
        if (v === undefined) continue;
        if (HOP_BY_HOP_REQ_HEADER_RE.test(k) || SENSITIVE_HEADER_RE.test(k)) continue;
        outboundHeaders[k] = Array.isArray(v) ? v.join(", ") : v;
      }
      if (upstreamApiKey) {
        outboundHeaders.authorization = `Bearer ${upstreamApiKey}`;
      }

      const upstreamTarget = `${upstreamOrigin}${forwardedPath}`;
      const upstreamRes = await fetch(upstreamTarget, {
        method,
        headers: outboundHeaders,
        ...(method !== "GET" && method !== "HEAD" && reqBodyBuf.length > 0
          ? { body: reqBodyBuf }
          : {}),
        signal: reqController.signal,
      });

      statusCode = upstreamRes.status;
      sanitizedResHeaders = sanitizer.sanitizeHeaders(upstreamRes.headers);

      const passHeaders = {};
      for (const [k, v] of upstreamRes.headers.entries()) {
        if (HOP_BY_HOP_RES_HEADER_RE.test(k) || /^set-cookie$/i.test(k)) continue;
        passHeaders[k] = v;
      }
      res.writeHead(statusCode, passHeaders);

      const contentType = (upstreamRes.headers.get("content-type") ?? "").toLowerCase();
      const isEventStream = contentType.includes("text/event-stream");

      if (upstreamRes.body) {
        const decoder = new TextDecoder("utf8");
        let sseLineBuf = "";
        const reader = upstreamRes.body.getReader();
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          if (value && value.byteLength > 0) {
            const decoded = decoder.decode(value, { stream: true });
            responseTextParts.push(decoded);
            if (isEventStream) {
              sseLineBuf += decoded;
              const lines = sseLineBuf.split(/\r?\n/);
              sseLineBuf = lines.pop() ?? "";
              for (const line of lines) {
                reqUsage = parseSseDataLine(line, reqUsage, reqIndex);
              }
            }
            if (!res.writableEnded && !res.destroyed) {
              res.write(Buffer.from(value));
            }
          }
        }
        const tailText = decoder.decode();
        if (tailText) {
          responseTextParts.push(tailText);
          sseLineBuf += tailText;
        }
        if (isEventStream && sseLineBuf.trim().length > 0) {
          reqUsage = parseSseDataLine(sseLineBuf, reqUsage, reqIndex);
        }
      }

      const fullResponseText = responseTextParts.join("");
      if (!isEventStream && fullResponseText.trim().startsWith("{")) {
        try {
          const parsedJson = JSON.parse(fullResponseText);
          const extracted = extractUsageFromParsedPayload(parsedJson);
          if (extracted) {
            applyRequestUsageDelta(reqUsage, extracted, reqIndex);
            reqUsage = extracted;
          }
        } catch {
          // Non-JSON or truncated payload.
        }
      }

      if (!res.writableEnded && !res.destroyed) {
        res.end();
      }
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      if (!res.headersSent) {
        statusCode = breaker.tripped ? 429 : 502;
        const errPayload = JSON.stringify({
          error: {
            code: breaker.tripped ? `circuit_breaker_${breaker.code}` : "upstream_proxy_error",
            message: sanitizer.sanitizeText(msg),
          },
        });
        responseTextParts.push(errPayload);
        res.writeHead(statusCode, {
          "Content-Type": "application/json; charset=utf-8",
        });
        res.end(errPayload);
      } else if (!res.writableEnded && !res.destroyed) {
        res.end();
      }
    } finally {
      res.off("close", onClientClose);
      activeControllers.delete(reqController);
      appendTraceRecord({
        requestIndex: reqIndex,
        timestamp: reqStartedIso,
        durationMs: Date.now() - reqStartedMs,
        method,
        path: sanitizer.sanitizeText(forwardedPath),
        statusCode,
        blockedByBreaker: false,
        breakerCode: breaker.code,
        requestHeaders: sanitizedReqHeaders,
        responseHeaders: sanitizedResHeaders,
        usage: reqUsage,
        cumulativeUsage: {
          forwardedRequests,
          blockedRequests,
          ...cumulative,
        },
        requestBody: sanitizedReqBody,
        responseStream: sanitizer.sanitizeText(responseTextParts.join("")),
      });
    }
  });

  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : 0;
  const origin = `http://127.0.0.1:${port}`;
  const baseUrl = `${origin}${proxyMountPrefix}${upstreamBasePath}`;
  writeSummarySnapshot();

  let closed = false;
  async function close() {
    if (closed) return;
    closed = true;
    clearTimeout(deadlineTimer);
    for (const ctrl of activeControllers) {
      try {
        ctrl.abort(new Error("proxy_closing"));
      } catch {
        // Ignore
      }
    }
    activeControllers.clear();
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(() => resolve()));
    writeSummarySnapshot();
  }

  return {
    origin,
    port,
    baseUrl,
    clientApiKey,
    tracesJsonlPath,
    summaryJsonPath,
    sanitizer,
    getMetrics,
    getBreakerState: () => ({ ...breaker }),
    close,
  };
}
