import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { fileURLToPath } from "node:url";

const root = new URL("../../", import.meta.url);

export async function startChild(dbPath, accessToken) {
  const child = spawn(process.execPath, ["--env-file-if-exists=.env", "dist/server.js"], {
    cwd: fileURLToPath(root),
    env: { ...process.env, AI_MODE: "mock", PORT: "0", DB_PATH: dbPath, ACCESS_TOKEN: accessToken },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let stderr = "";
  child.stderr.setEncoding("utf8").on("data", (chunk) => {
    stderr += chunk;
  });
  try {
    const port = await new Promise((resolve, reject) => {
      let stdout = "";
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
        fail(new Error(`child service exited early (${code ?? signal}): ${stderr}`));
      const onData = (chunk) => {
        stdout += chunk;
        const ready = /^Mini-Grokbot ready at http:\/\/127\.0\.0\.1:(\d+)\r?$/m.exec(stdout);
        if (!ready) return;
        cleanup();
        resolve(Number(ready[1]));
      };
      const timer = setTimeout(
        () => fail(new Error("child service did not listen in 15 s")),
        15_000,
      );
      child.stdout.setEncoding("utf8").on("data", onData);
      child.once("close", onClose);
      child.once("error", fail);
    });
    assert(Number.isSafeInteger(port) && port > 0, "child reports a loopback port");
    return { child, origin: `http://127.0.0.1:${port}` };
  } catch (error) {
    await stopChild(child);
    throw error;
  }
}

export async function stopChild(child) {
  if (child.pid && child.exitCode === null && child.signalCode === null) {
    const exited = once(child, "exit");
    child.kill("SIGTERM");
    try {
      await Promise.race([
        exited,
        new Promise((_, reject) =>
          setTimeout(() => reject(new Error("child did not exit")), 10_000).unref(),
        ),
      ]);
    } catch (error) {
      child.kill("SIGKILL");
      await exited;
      throw error;
    }
  }
  return { code: child.exitCode, signal: child.signalCode };
}
