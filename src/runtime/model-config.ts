import { z } from "zod";

const positiveTokenCount = z.int().positive();
const optionalTokenCount = z
  .unknown()
  .transform((value) => positiveTokenCount.safeParse(value).data)
  .optional();
const DEFAULT_MAX_TOKENS = 4_096;

export const modelListSchema = z.object({
  data: z.array(
    z.object({
      id: z.string(),
      context_window: optionalTokenCount,
      max_output_tokens: optionalTokenCount,
    }),
  ),
});

export async function resolveModelConfig(env: NodeJS.ProcessEnv) {
  const mode = env.AI_MODE ?? "mock";
  if (mode !== "live" && mode !== "mock") throw new Error("AI_MODE must be mock or live");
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
  if (mode === "mock") {
    return {
      mode,
      contextWindow: explicitWindow,
      maxTokens: explicitMaxTokens ?? DEFAULT_MAX_TOKENS,
    } as const;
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
  return {
    mode,
    baseUrl,
    apiKey,
    modelId,
    contextWindow: explicitWindow,
    explicitMaxTokens,
    maxTokens,
  } as const;
}
