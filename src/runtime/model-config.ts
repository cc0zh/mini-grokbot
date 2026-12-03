import { z } from "zod";

const positiveInteger = z.int().positive();
const modelList = z.object({
  data: z.array(z.object({ id: z.string(), context_window: z.unknown().optional() })),
});

async function discoverContextWindow(baseUrl: string, key: string, modelId: string) {
  try {
    // OpenAI-compatible roots may include a path prefix such as /v1.
    const response = await fetch(`${baseUrl.replace(/\/+$/, "")}/models`, {
      headers: { Authorization: `Bearer ${key}`, Accept: "application/json" },
      redirect: "error",
      signal: AbortSignal.timeout(4_000),
    });
    if (!response.ok) {
      await response.body?.cancel();
      return;
    }
    const list = modelList.safeParse(await response.json());
    if (!list.success) return;
    const matching = list.data.data.filter(({ id }) => id === modelId);
    if (matching.length !== 1) return;
    // DeepSeek documents context_window as input + output capacity, not an output limit.
    return positiveInteger.safeParse(matching[0]?.context_window).data;
  } catch {
    // Discovery is optional; upstream errors may contain credentials or endpoint details.
    return;
  }
}

export async function resolveModelConfig(env: NodeJS.ProcessEnv) {
  const mode = env.AI_MODE ?? "mock";
  if (mode !== "live" && mode !== "mock") throw new Error("AI_MODE must be mock or live");
  const configuredWindow = env.OPENAI_CONTEXT_WINDOW?.trim();
  const explicitWindow = configuredWindow === undefined ? undefined : Number(configuredWindow);
  if (
    configuredWindow !== undefined &&
    (!/^\d+$/.test(configuredWindow) || !positiveInteger.safeParse(explicitWindow).success)
  ) {
    throw new Error("OPENAI_CONTEXT_WINDOW must be a positive safe integer");
  }
  if (mode === "mock") return { mode, contextWindow: explicitWindow } as const;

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
  const contextWindow = (await discoverContextWindow(baseUrl, apiKey, modelId)) ?? explicitWindow;
  if (contextWindow === undefined) {
    throw new Error(
      "OPENAI_CONTEXT_WINDOW is required when the model context window is unavailable",
    );
  }
  return { mode, baseUrl, apiKey, modelId, contextWindow } as const;
}
