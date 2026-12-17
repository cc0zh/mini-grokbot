import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { fileURLToPath } from "node:url";

const root = new URL("../../", import.meta.url);

export const TEST_LIVE_ENV = Object.freeze({
  AI_MODE: "live",
  OPENAI_BASE_URL: "http://127.0.0.1:1/v1",
  OPENAI_API_KEY: "local-test-key",
  OPENAI_MODEL: "local-test-model",
});

export async function startChild(dbPath, accessToken, isolatedModelEnv) {
  // Explicit model fixtures supply AI_MODE=live and OPENAI_* independently of local SDK settings or .env.
  const inherited = isolatedModelEnv
    ? Object.fromEntries(
        Object.entries(process.env).filter(([key]) =>
          /^(systemroot|windir|path|tmp|temp|tmpdir)$/i.test(key),
        ),
      )
    : process.env;
  const args = isolatedModelEnv
    ? ["dist/server/http/server.js"]
    : ["--env-file-if-exists=.env", "dist/server/http/server.js"];
  const child = spawn(process.execPath, args, {
    cwd: fileURLToPath(root),
    env: {
      ...inherited,
      ...isolatedModelEnv,
      PORT: "0",
      DB_PATH: dbPath,
      ACCESS_TOKEN: accessToken,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let stdout = "";
  child.stdout.setEncoding("utf8").on("data", (chunk) => {
    stdout += chunk;
  });
  let stderr = "";
  child.stderr.setEncoding("utf8").on("data", (chunk) => {
    stderr += chunk;
  });
  try {
    const port = await new Promise((resolve, reject) => {
      const cleanup = () => {
        clearTimeout(timer);
        child.stdout.off("data", onData);
        child.off("close", onClose);
        child.off("error", fail);
      };
      const fail = (error) => {
        cleanup();
        reject(error);
      };
      const onClose = (code, signal) =>
        fail(
          Object.assign(new Error(`child service exited early (${code ?? signal}): ${stderr}`), {
            code,
            stdout,
            stderr,
          }),
        );
      const onData = (_chunk) => {
        const ready =
          /^Mini-Grokbot ready at http:\/\/127\.0\.0\.1:(\d+) mode=live model=\S+ host=\S+\r?$/m.exec(
            stdout,
          );
        if (!ready) return;
        cleanup();
        resolve(Number(ready[1]));
      };
      const timer = setTimeout(
        () => fail(new Error("child service did not listen in 15 s")),
        15_000,
      );
      child.stdout.on("data", onData);
      child.once("close", onClose);
      child.once("error", fail);
    });
    assert(Number.isSafeInteger(port) && port > 0, "child reports a loopback port");
    return {
      child,
      origin: `http://127.0.0.1:${port}`,
      stdout: () => stdout,
      stderr: () => stderr,
    };
  } catch (error) {
    await stopChild(child);
    throw error;
  }
}

export async function stopChild(child) {
  if (child.pid && child.exitCode === null && child.signalCode === null) {
    const closed = once(child, "close");
    child.kill("SIGTERM");
    try {
      await Promise.race([
        closed,
        new Promise((_, reject) =>
          setTimeout(() => reject(new Error("child did not close")), 10_000).unref(),
        ),
      ]);
    } catch (error) {
      child.kill("SIGKILL");
      child.stdout?.destroy();
      child.stderr?.destroy();
      await Promise.race([closed, new Promise((resolve) => setTimeout(resolve, 2_000).unref())]);
      throw error;
    }
  }
  return { code: child.exitCode, signal: child.signalCode };
}
