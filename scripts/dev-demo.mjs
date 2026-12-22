import { mkdirSync } from "node:fs";
import path from "node:path";
import { serve } from "@hono/node-server";
import { createKernelApp } from "../dist/server/app.js";

const port = Number.parseInt(process.env.PORT ?? "3000", 10);
const host = process.env.HOST ?? "127.0.0.1";
const dbPath = path.resolve(process.env.DB_PATH ?? ".desk/demo.sqlite");
const workspacePath = path.resolve(process.env.WORKSPACE_PATH ?? process.cwd());
const accessToken = process.env.ACCESS_TOKEN ?? "demo-local-token";

mkdirSync(path.dirname(dbPath), { recursive: true });

const instance = createKernelApp({
  dbPath,
  accessToken,
  defaultWorkspacePath: workspacePath,
  ...(process.env.OPENAI_BASE_URL ? { baseUrl: process.env.OPENAI_BASE_URL } : {}),
  ...(process.env.OPENAI_API_KEY ? { apiKey: process.env.OPENAI_API_KEY } : {}),
  ...(process.env.OPENAI_MODEL ? { model: process.env.OPENAI_MODEL } : {}),
  llmFetch: (input, init) => fetch(input, init),
});

const server = serve({ fetch: instance.app.fetch, port, hostname: host }, (info) => {
  console.log(`Demo server listening at http://${host}:${info.port} (token=${accessToken})`);
});

const shutdown = () => {
  void instance.close().finally(() => {
    server.close(() => process.exit(0));
  });
};

process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
