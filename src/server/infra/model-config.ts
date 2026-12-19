import { readFileSync, statSync } from "node:fs";
import path from "node:path";
import { parseArgs, parseEnv } from "node:util";
import type { ThinkingLevel } from "@earendil-works/pi-agent-core";
import { z } from "zod";
import { ImagePolicy } from "./image-policy.js";

const positiveTokenCount = z.int().positive();
export const DEFAULT_MAX_TOKENS = 16_384;
export const DEFAULT_CONTEXT_WINDOW = 273_000;
export const REASONING_EFFORTS: readonly ThinkingLevel[] = [
  "off",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
];

export function reasoningEffort(
  value: string | undefined,
  fallback: ThinkingLevel = "off",
): ThinkingLevel {
  return REASONING_EFFORTS.find((e) => e === value?.trim()) ?? fallback;
}

interface CachedDotEnvState {
  mtimeMs: number;
  size: number;
  parsed: NodeJS.Dict<string>;
  readonly baselineFileValues: NodeJS.Dict<string>;
}

const dotEnvCache = new Map<string, CachedDotEnvState>();

function parseDotEnvContent(rawText: string) {
  if (rawText.startsWith("\uFEFF")) {
    throw new Error(
      "环境配置包含 UTF-8 BOM（首个键名前有隐藏字符）；请用 UTF-8 无 BOM 保存 .env。",
    );
  }
  return parseEnv(rawText);
}

function findProcessExecEnvFilePath(): string | null {
  const { tokens } = parseArgs({
    args: process.execArgv,
    options: { "env-file": { type: "string" }, "env-file-if-exists": { type: "string" } },
    strict: false,
    tokens: true,
  });
  const first = tokens.find(
    (t) => t.kind === "option" && (t.name === "env-file" || t.name === "env-file-if-exists"),
  );
  return first?.kind === "option" && first.value ? path.resolve(first.value) : null;
}

function resolveHotEnvFileSource(
  env: NodeJS.ProcessEnv,
  explicitEnvFilePath?: string,
): { envFilePath: string; isProcessExecEnvFile: boolean } | null {
  if (explicitEnvFilePath?.trim()) {
    return {
      envFilePath: path.resolve(explicitEnvFilePath.trim()),
      isProcessExecEnvFile: false,
    };
  }
  const deskEnvFile = env.DESK_ENV_FILE?.trim();
  if (deskEnvFile) {
    return {
      envFilePath: path.resolve(deskEnvFile),
      isProcessExecEnvFile: false,
    };
  }
  if (env === process.env) {
    const fromExec = findProcessExecEnvFilePath();
    if (fromExec) return { envFilePath: fromExec, isProcessExecEnvFile: true };
  }
  return null;
}

function readCachedDotEnv(filePath: string): CachedDotEnvState | null {
  const st = statSync(filePath, { throwIfNoEntry: false });
  if (!st?.isFile()) {
    dotEnvCache.delete(filePath);
    return null;
  }
  const existing = dotEnvCache.get(filePath);
  if (existing && existing.mtimeMs === st.mtimeMs && existing.size === st.size) {
    return existing;
  }
  const parsed = parseDotEnvContent(readFileSync(filePath, "utf8"));
  const next: CachedDotEnvState = {
    mtimeMs: st.mtimeMs,
    size: st.size,
    parsed,
    baselineFileValues: existing ? existing.baselineFileValues : { ...parsed },
  };
  dotEnvCache.set(filePath, next);
  return next;
}

function resolveEffectiveEnvView(
  env: NodeJS.ProcessEnv,
  options?: { readonly envFilePath?: string | undefined },
): NodeJS.ProcessEnv {
  const source = resolveHotEnvFileSource(env, options?.envFilePath);
  if (!source) return env;
  const cached = readCachedDotEnv(source.envFilePath);
  if (!cached) return env;

  const merged: NodeJS.ProcessEnv = { ...env };
  for (const [key, fileVal] of Object.entries(cached.parsed)) {
    const envVal = env[key];
    if (envVal === undefined) {
      merged[key] = fileVal;
      continue;
    }
    if (source.isProcessExecEnvFile && envVal === cached.baselineFileValues[key]) {
      merged[key] = fileVal;
    }
  }
  return merged;
}

/** The same hot configuration as the transport, without provider credentials. */
export function modelContextSettings(rawEnv: NodeJS.ProcessEnv) {
  const env = resolveEffectiveEnvView(rawEnv);
  return {
    OPENAI_MODEL: env.OPENAI_MODEL,
    OPENAI_SUPPORTS_VISION: env.OPENAI_SUPPORTS_VISION,
    OPENAI_CONTEXT_WINDOW: env.OPENAI_CONTEXT_WINDOW,
    OPENAI_MAX_TOKENS: env.OPENAI_MAX_TOKENS,
    OPENAI_INPUT_LIMIT: env.OPENAI_INPUT_LIMIT,
    SESSION_ROLL_TOKENS: env.SESSION_ROLL_TOKENS,
  };
}

export async function resolveModelConfig(
  rawEnv: NodeJS.ProcessEnv,
  options?: { readonly envFilePath?: string | undefined },
) {
  const env = resolveEffectiveEnvView(rawEnv, options);
  const mode = env.AI_MODE ?? "live";
  if (mode !== "live") {
    throw new Error("AI_MODE must be 'live'; offline fake modes are disabled");
  }
  const configuredWindow = env.OPENAI_CONTEXT_WINDOW?.trim();
  const explicitWindow = configuredWindow === undefined ? undefined : Number(configuredWindow);
  if (
    configuredWindow !== undefined &&
    (!/^\d+$/.test(configuredWindow) || !positiveTokenCount.safeParse(explicitWindow).success)
  ) {
    throw new Error("OPENAI_CONTEXT_WINDOW must be a positive safe integer");
  }
  const configuredMaxTokens = env.OPENAI_MAX_TOKENS?.trim();
  const explicitMaxTokens =
    configuredMaxTokens === undefined ? undefined : Number(configuredMaxTokens);
  if (
    configuredMaxTokens !== undefined &&
    (!/^\d+$/.test(configuredMaxTokens) || !positiveTokenCount.safeParse(explicitMaxTokens).success)
  ) {
    throw new Error("OPENAI_MAX_TOKENS must be a positive safe integer");
  }

  const configuredBaseUrl = env.OPENAI_BASE_URL?.trim();
  const apiKey = env.OPENAI_API_KEY?.trim();
  const modelId = env.OPENAI_MODEL?.trim();
  if (!configuredBaseUrl) throw new Error("OPENAI_BASE_URL is required in live mode");
  if (!apiKey) throw new Error("OPENAI_API_KEY is required in live mode");
  if (!modelId) throw new Error("OPENAI_MODEL is required in live mode");
  const backgroundModelId = env.OPENAI_BACKGROUND_MODEL?.trim() || modelId;

  const url = URL.parse(configuredBaseUrl);
  if (
    !url ||
    !/^https?:\/\/[^/@]+(?:\/|$)/i.test(configuredBaseUrl) ||
    /[?#\\\s]/.test(configuredBaseUrl) ||
    /\/chat\/completions\/*$/i.test(url.pathname)
  ) {
    throw new Error(
      "OPENAI_BASE_URL must be an HTTP(S) API root without credentials, query, fragment, or a /chat/completions suffix",
    );
  }

  const baseUrl = url.href;
  const maxTokens = explicitMaxTokens ?? DEFAULT_MAX_TOKENS;
  const supportsVision = ImagePolicy.resolveVisionSupport({
    OPENAI_SUPPORTS_VISION: env.OPENAI_SUPPORTS_VISION,
  });
  return {
    mode,
    baseUrl,
    apiKey,
    modelId,
    backgroundModelId,
    reasoningEffort: env.OPENAI_REASONING_EFFORT,
    backgroundReasoningEffort: env.OPENAI_BACKGROUND_REASONING_EFFORT,
    compaction: {
      OPENAI_INPUT_LIMIT: env.OPENAI_INPUT_LIMIT,
      SESSION_ROLL_TOKENS: env.SESSION_ROLL_TOKENS,
    },
    supportsVision,
    contextWindow: explicitWindow,
    explicitMaxTokens,
    maxTokens,
  } as const;
}
