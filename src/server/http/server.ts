import { fileURLToPath } from "node:url";
import { serve } from "@hono/node-server";
import { serveStatic } from "@hono/node-server/serve-static";
import { resolveServerConfig } from "./server-config.js";
import { createService } from "./service.js";

async function startTransportServer() {
  const { port, dbPath, accessToken, modelId, modelHost } = await resolveServerConfig(process.env);
  const service = createService({ dbPath, accessToken });
  const root = fileURLToPath(new URL("../../web-ui/", import.meta.url));
  const assets = serveStatic({ root });
  for (const routePath of ["/", "/assets/*", "/LICENSE", "/NOTICE"]) {
    service.app.on(["GET", "HEAD"], routePath, assets);
  }

  const server = serve({ fetch: service.app.fetch, hostname: "127.0.0.1", port }, (info) => {
    console.log(
      `Mini-Grokbot ready at http://127.0.0.1:${info.port} mode=live model=${modelId} host=${modelHost}`,
    );
  });
  function stop() {
    process.off("SIGINT", stop);
    process.off("SIGTERM", stop);
    process.off("disconnect", stop);
    process.off("message", onParentMessage);
    server.close();
    service.close();
    if (process.connected) process.disconnect();
  }
  function onParentMessage(message: unknown) {
    if (message === "shutdown") stop();
  }
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
  if (process.connected) {
    process.once("disconnect", stop);
    process.on("message", onParentMessage);
  }
}

await startTransportServer();
