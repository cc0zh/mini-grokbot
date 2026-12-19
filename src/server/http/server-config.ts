import { resolveModelConfig } from "../infra/model-config.js";

function validateServerStartupEnv(env: NodeJS.ProcessEnv): number {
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

export async function resolveServerConfig(env: NodeJS.ProcessEnv) {
  const port = validateServerStartupEnv(env);
  const { baseUrl, modelId } = await resolveModelConfig(env);
  return {
    port,
    dbPath: env.DB_PATH?.trim() || "./.desk/mini-grokbot.sqlite",
    accessToken: env.ACCESS_TOKEN ?? "",
    modelId,
    modelHost: new URL(baseUrl).hostname,
  };
}
