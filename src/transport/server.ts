import { fileURLToPath } from "node:url";
import { serve } from "@hono/node-server";
import { serveStatic } from "@hono/node-server/serve-static";
import { resolveModelConfig } from "../runtime/model-config.js";
import { createService } from "./service.js";

const port = Number(process.env.PORT ?? "3000");
if (Object.keys(process.env).some((key) => key.startsWith("\uFEFF"))) {
  throw new Error("环境配置包含 UTF-8 BOM（首个键名前有隐藏字符）；请用 UTF-8 无 BOM 保存 .env。");
}
if (!Number.isInteger(port) || port < 0 || port > 65535 || process.env.PORT?.trim() === "") {
  throw new Error("PORT must be an integer from 0 to 65535");
}

await resolveModelConfig(process.env);
const service = createService({
  dbPath: process.env.DB_PATH ?? "./mini-grokbot.sqlite",
  accessToken: process.env.ACCESS_TOKEN ?? "",
});
const root = fileURLToPath(new URL("../web-ui/", import.meta.url));
const assets = serveStatic({ root });
for (const path of ["/", "/assets/*", "/LICENSE", "/NOTICE"]) {
  service.app.on(["GET", "HEAD"], path, assets);
}

const server = serve({ fetch: service.app.fetch, hostname: "127.0.0.1", port }, (info) => {
  const mode = process.env.AI_MODE ?? "mock";
  const model = mode === "live" ? process.env.OPENAI_MODEL?.trim() : undefined;
  const host = mode === "live" ? URL.parse(process.env.OPENAI_BASE_URL ?? "")?.hostname : undefined;
  console.log(
    `Mini-Grokbot ready at http://127.0.0.1:${info.port} mode=${mode}${mode === "live" ? ` model=${model} host=${host}` : ""}`,
  );
});
function stop() {
  server.close();
  service.close();
}
process.once("SIGINT", stop);
process.once("SIGTERM", stop);
