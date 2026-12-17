import path from "node:path";
import { fileURLToPath } from "node:url";
import { serve } from "@hono/node-server";
import { serveStatic } from "@hono/node-server/serve-static";
import { resolveModelConfig } from "../session/model-config.js";
import { createService } from "./service.js";

export function validateServerStartupEnv(env: NodeJS.ProcessEnv = process.env): number {
  const port = Number(env.PORT ?? "3000");
  if (Object.keys(env).some((key) => key.startsWith("\uFEFF"))) {
    throw new Error(
      "环境配置包含 UTF-8 BOM（首个键名前有隐藏字符）；请用 UTF-8 无 BOM 保存 .env。",
    );
  }
  if (!Number.isInteger(port) || port < 0 || port > 65535 || env.PORT?.trim() === "") {
    throw new Error("PORT must be an integer from 0 to 65535");
  }
  return port;
}

export interface StartTransportServerOptions {
  readonly env?: NodeJS.ProcessEnv;
  readonly staticRoot?: string;
  readonly registerSignals?: boolean;
  readonly onReadyLog?: (line: string) => void;
}

export interface RunningTransportServer {
  readonly port: number;
  readonly baseUrl: string;
  readonly service: ReturnType<typeof createService>;
  stop(): Promise<void>;
}

export async function startTransportServer(
  options?: StartTransportServerOptions,
): Promise<RunningTransportServer> {
  const env = options?.env ?? process.env;
  const port = validateServerStartupEnv(env);
  const modelConfig = await resolveModelConfig(env);
  const service = createService({
    dbPath: env.DB_PATH?.trim() || "./.desk/mini-grokbot.sqlite",
    accessToken: env.ACCESS_TOKEN ?? "",
    env,
  });
  const root = options?.staticRoot ?? fileURLToPath(new URL("../../web-ui/", import.meta.url));
  const assets = serveStatic({ root });
  for (const routePath of ["/", "/assets/*", "/LICENSE", "/NOTICE"]) {
    service.app.on(["GET", "HEAD"], routePath, assets);
  }

  let serverRef: ReturnType<typeof serve> | null = null;
  const boundPort = await new Promise<number>((resolve) => {
    serverRef = serve({ fetch: service.app.fetch, hostname: "127.0.0.1", port }, (info) => {
      const host = URL.parse(modelConfig.baseUrl)?.hostname ?? "unknown";
      const log = options?.onReadyLog ?? console.log;
      log(
        `Mini-Grokbot ready at http://127.0.0.1:${info.port} mode=live model=${modelConfig.modelId} host=${host}`,
      );
      resolve(info.port);
    });
  });

  let stopped = false;
  const registerSignals = options?.registerSignals !== false;
  const onSignal = () => {
    void stop();
  };

  async function stop(): Promise<void> {
    if (stopped) return;
    stopped = true;
    if (registerSignals) {
      process.off("SIGINT", onSignal);
      process.off("SIGTERM", onSignal);
    }
    await new Promise<void>((resolve) => {
      if (!serverRef) {
        resolve();
        return;
      }
      serverRef.close(() => resolve());
    });
    service.close();
  }

  if (registerSignals) {
    process.once("SIGINT", onSignal);
    process.once("SIGTERM", onSignal);
  }

  return {
    port: boundPort,
    baseUrl: `http://127.0.0.1:${boundPort}`,
    service,
    stop,
  };
}

const entryArg = process.argv[1];
const isDirectCli =
  typeof entryArg === "string" &&
  path.resolve(entryArg).toLowerCase() ===
    path.resolve(fileURLToPath(import.meta.url)).toLowerCase();

if (isDirectCli) {
  await startTransportServer();
}
