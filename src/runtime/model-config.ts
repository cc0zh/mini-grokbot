import { readFileSync, statSync } from "node:fs";
import path from "node:path";
import { z } from "zod";
import { ImagePolicy } from "../governance/image-policy.js";

const positiveTokenCount = z.int().positive();
const DEFAULT_MAX_TOKENS = 16_384;
export const DEFAULT_CONTEXT_WINDOW = 273_000;

interface CachedDotEnvState {
  mtimeMs: number;
  size: number;
  parsed: Record<string, string>;
  readonly baselineFileValues: Record<string, string>;
}

const dotEnvCache = new Map<string, CachedDotEnvState>();

export function parseDotEnvContent(rawText: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const rawLine of rawText.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const body = line.startsWith("export ") ? line.slice(7).trim() : line;
    const eqIdx = body.indexOf("=");
    if (eqIdx <= 0) continue;
    const key = body.slice(0, eqIdx).trim();
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) continue;
    let val = body.slice(eqIdx + 1).trim();
    const quoted =
      (val.startsWith('"') && val.endsWith('"') && val.length >= 2) ||
      (val.startsWith("'") && val.endsWith("'") && val.length >= 2);
    if (quoted) {
      val = val.slice(1, -1);
    }
    out[key] = val;
  }
  return out;
}

function findProcessExecEnvFilePath(): string | null {
  for (let i = 0; i < process.execArgv.length; i += 1) {
    const arg = process.execArgv[i] ?? "";
    const eqMatch = /^--env-file(?:-if-exists)?=(.+)$/.exec(arg);
    if (eqMatch?.[1]) return path.resolve(eqMatch[1]);
    if (arg === "--env-file" || arg === "--env-file-if-exists") {
      const next = process.execArgv[i + 1];
      if (next) return path.resolve(next);
    }
  }
  return null;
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

export const resolveVisionSupport = ImagePolicy.resolveVisionSupport;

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
    supportsVision,
    contextWindow: explicitWindow,
    explicitMaxTokens,
    maxTokens,
  } as const;
}
