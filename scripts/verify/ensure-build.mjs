import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";

const REQUIRED_OUTPUTS = [
  "dist/shared/http.js",
  "dist/server/http/server.js",
  "dist/server/http/service.js",
  "dist/web-ui/index.html",
];

function runNode(rootDir, args, label) {
  const res = spawnSync(process.execPath, args, {
    cwd: rootDir,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
  if (res.error) {
    throw new Error(`${label} failed to spawn: ${res.error.message}`);
  }
  if (res.status !== 0) {
    throw new Error(`${label} exited with ${res.status}:\n${res.stdout}\n${res.stderr}`);
  }
}

export function ensureDistBuilt({ rootDir, force = false }) {
  const missing = REQUIRED_OUTPUTS.filter((relPath) => !existsSync(join(rootDir, relPath)));
  if (!force && missing.length === 0) {
    return { rebuilt: false };
  }
  runNode(
    rootDir,
    ["node_modules/typescript/bin/tsc", "-b", "tsconfig.build.json", "--force"],
    "tsc",
  );
  runNode(rootDir, ["node_modules/vite/bin/vite.js", "build"], "vite build");
  return { rebuilt: true };
}
