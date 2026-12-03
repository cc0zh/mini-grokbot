import { fileURLToPath } from "node:url";
import { serve } from "@hono/node-server";
import { serveStatic } from "@hono/node-server/serve-static";
import { createRelay } from "./runtime/relay.js";
import { createService } from "./service/index.js";

const port = Number(process.env.PORT ?? "3000");
if (!Number.isInteger(port) || port < 0 || port > 65535 || process.env.PORT?.trim() === "") {
  throw new Error("PORT must be an integer from 0 to 65535");
}

const service = createService({
  dbPath: process.env.DB_PATH ?? "./mini-grokbot.sqlite",
  accessToken: process.env.ACCESS_TOKEN ?? "",
  relay: await createRelay(),
});
const root = fileURLToPath(new URL("./web-ui/", import.meta.url));
const assets = serveStatic({ root });
for (const path of ["/", "/assets/*", "/LICENSE", "/NOTICE"]) {
  service.app.on(["GET", "HEAD"], path, assets);
}

const server = serve({ fetch: service.app.fetch, hostname: "127.0.0.1", port }, (info) => {
  console.log(`Mini-Grokbot ready at http://127.0.0.1:${info.port}`);
});
function stop() {
  server.close();
  service.close();
}
process.once("SIGINT", stop);
process.once("SIGTERM", stop);
