import { z } from "zod";
import { ImagePolicy } from "../governance/image-policy.js";

const positiveTokenCount = z.int().positive();
const DEFAULT_MAX_TOKENS = 16_384;
export const DEFAULT_CONTEXT_WINDOW = 273_000;

export const resolveVisionSupport = ImagePolicy.resolveVisionSupport;

export async function resolveModelConfig(env: NodeJS.ProcessEnv) {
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
    OPENAI_MODEL: modelId,
  });
  return {
    mode,
    baseUrl,
    apiKey,
    modelId,
    supportsVision,
    contextWindow: explicitWindow,
    explicitMaxTokens,
    maxTokens,
  } as const;
}
