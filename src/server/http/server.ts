import path from "node:path";
import { serve } from "@hono/node-server";
import { createKernelApp } from "../app.js";

const port = Number.parseInt(process.env.PORT ?? "3000", 10);
const host = process.env.HOST ?? "127.0.0.1";
const dbPath = path.resolve(process.env.DB_PATH ?? ".desk/mini-grokbot.sqlite");
const accessToken = (process.env.ACCESS_TOKEN ?? process.env.DESK_ACCESS_TOKEN ?? "").trim();
if (!accessToken) {
  console.error("FATAL: ACCESS_TOKEN environment variable must be set to a non-empty value.");
  process.exit(1);
}
const defaultWorkspacePath = path.resolve(process.env.WORKSPACE_PATH ?? process.cwd());
const baseUrl = process.env.OPENAI_BASE_URL;
const apiKey = process.env.OPENAI_API_KEY;
const model = process.env.OPENAI_MODEL ?? "default";

const instance = createKernelApp({
  dbPath,
  accessToken,
  defaultWorkspacePath,
  // biome-ignore lint/style/noRestrictedGlobals: HTTP entrypoint injects platform fetch as model transport
  llmFetch: (input, init) => fetch(input, init),
  ...(baseUrl ? { baseUrl } : {}),
  ...(apiKey ? { apiKey } : {}),
  ...(process.env.OPENAI_MODEL ? { model: process.env.OPENAI_MODEL } : {}),
  ...(process.env.DESK_DISABLE_SCHEDULE_RUNNER === "1" ? { disableScheduleRunner: true } : {}),
});

const server = serve(
  {
    fetch: instance.app.fetch,
    port,
    hostname: host,
  },
  (info) => {
    console.log(
      `Mini-Grokbot ready at http://${host}:${info.port} mode=live model=${model} host=${host}`,
    );
  },
);

let closing = false;
const shutdown = () => {
  if (closing) return;
  closing = true;
  void instance.close().finally(() => {
    server.close(() => {
      process.exit(0);
    });
  });
};

process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
process.on("message", (msg) => {
  if (msg === "shutdown") shutdown();
});
