import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  type RunningTransportServer,
  startTransportServer,
  validateServerStartupEnv,
} from "./server.js";

describe("transport server entrypoint validation & HTTP lifecycle", () => {
  const runningServers: RunningTransportServer[] = [];
  const tempDirs: string[] = [];

  afterEach(async () => {
    while (runningServers.length > 0) {
      const srv = runningServers.pop();
      if (srv) await srv.stop();
    }
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop();
      if (dir) rmSync(dir, { recursive: true, force: true });
    }
  });

  it("rejects UTF-8 BOM prefixed env keys and out-of-range or empty PORT values", () => {
    expect(() => validateServerStartupEnv({ "\uFEFFPORT": "3000" })).toThrow(/UTF-8 BOM/);
    expect(() => validateServerStartupEnv({ PORT: "" })).toThrow(/PORT must be an integer/);
    expect(() => validateServerStartupEnv({ PORT: "   " })).toThrow(/PORT must be an integer/);
    expect(() => validateServerStartupEnv({ PORT: "-1" })).toThrow(/PORT must be an integer/);
    expect(() => validateServerStartupEnv({ PORT: "65536" })).toThrow(/PORT must be an integer/);
    expect(() => validateServerStartupEnv({ PORT: "3000.5" })).toThrow(/PORT must be an integer/);
    expect(validateServerStartupEnv({})).toBe(3000);
    expect(validateServerStartupEnv({ PORT: "0" })).toBe(0);
  });

  it("binds 127.0.0.1 ephemeral port, mounts static assets + authenticated Desk API without secret leakage, and closes cleanly", async () => {
    const staticRoot = mkdtempSync(path.join(os.tmpdir(), "mgb-server-static-"));
    tempDirs.push(staticRoot);
    writeFileSync(
      path.join(staticRoot, "index.html"),
      "<!doctype html><title>Desk</title>",
      "utf8",
    );
    writeFileSync(path.join(staticRoot, "LICENSE"), "Apache-2.0", "utf8");

    const readyLogs: string[] = [];
    const token = "server-test-token-secret";
    const apiKey = "sk-server-test-secret-canary";
    const srv = await startTransportServer({
      staticRoot,
      registerSignals: false,
      onReadyLog: (line) => readyLogs.push(line),
      env: {
        PORT: "0",
        DB_PATH: ":memory:",
        ACCESS_TOKEN: token,
        AI_MODE: "live",
        OPENAI_BASE_URL: "http://127.0.0.1:65530/v1",
        OPENAI_API_KEY: apiKey,
        OPENAI_MODEL: "gpt-server-unit",
        DESK_DISABLE_SCHEDULE_RUNNER: "1",
        DESK_DISABLE_WATCHDOG: "1",
        DESK_DISABLE_MEMORY_COMPACTION: "1",
      },
    });
    runningServers.push(srv);

    expect(srv.port).toBeGreaterThan(0);
    expect(readyLogs).toHaveLength(1);
    expect(readyLogs[0]).toContain(
      `http://127.0.0.1:${srv.port} mode=live model=gpt-server-unit host=127.0.0.1`,
    );
    expect(readyLogs[0]).not.toContain(apiKey);
    expect(readyLogs[0]).not.toContain(token);

    const indexRes = await fetch(`${srv.baseUrl}/`);
    expect(indexRes.status).toBe(200);
    expect(await indexRes.text()).toContain("<title>Desk</title>");

    const licenseRes = await fetch(`${srv.baseUrl}/LICENSE`);
    expect(licenseRes.status).toBe(200);
    expect(await licenseRes.text()).toBe("Apache-2.0");

    const unauthRes = await fetch(`${srv.baseUrl}/api/v1/desk`);
    expect(unauthRes.status).toBe(401);

    const authRes = await fetch(`${srv.baseUrl}/api/v1/desk`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    expect(authRes.status).toBe(200);
    const snap = (await authRes.json()) as { runtime: { modelId: string } };
    expect(snap.runtime.modelId).toBe("gpt-server-unit");

    await srv.stop();
    await expect(fetch(`${srv.baseUrl}/api/v1/desk`)).rejects.toThrow();
  });
});
