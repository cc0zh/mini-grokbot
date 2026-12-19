import { expect } from "vitest";
import { onTestFinished } from "../infra/test-scope-fixture.js";
import type { WireMessage } from "./openai-stream-fixture.js";

interface ChatRequest {
  headers: Headers;
  model: string;
  stream: boolean;
  max_tokens?: number;
  max_completion_tokens?: number;
  tools?: Array<{ type: string; function: { name: string } }>;
  messages: WireMessage[];
}

type Reply = (model: string) => Response;

/** Script only the upstream HTTP boundary. A discovery request or an extra turn must fail the test. */
export function serveCompletions(...replies: Reply[]) {
  const env = {
    AI_MODE: "live",
    OPENAI_BASE_URL: "http://inproc-openai-compat.local/v1",
    OPENAI_API_KEY: "offline-bearer-credential",
  };
  const requests: ChatRequest[] = [];
  const unexpected: string[] = [];
  const llmFetch: typeof fetch = async (input, init) => {
    const req = new Request(input, init);
    const reply = replies[requests.length];
    if (!reply || req.method !== "POST" || req.url !== `${env.OPENAI_BASE_URL}/chat/completions`) {
      unexpected.push(`${req.method} ${req.url}`);
      return new Response("Unexpected request", { status: 400 });
    }
    const body = (await req.json()) as Omit<ChatRequest, "headers">;
    requests.push({ ...body, headers: req.headers });
    return reply(body.model);
  };
  onTestFinished(() => {
    expect(unexpected).toEqual([]);
    expect(requests).toHaveLength(replies.length);
  });
  return { env, requests, llmFetch };
}
