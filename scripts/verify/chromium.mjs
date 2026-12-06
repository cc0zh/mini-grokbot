import { existsSync, readdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { chromium } from "playwright-core";

export function resolveChromiumExecutable() {
  const explicit = process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH;
  if (explicit && existsSync(explicit)) return explicit;

  try {
    const pwDefault = chromium.executablePath();
    if (pwDefault && existsSync(pwDefault)) return pwDefault;
  } catch {
    // Fall back to cached ms-playwright installs below.
  }

  const cacheRoots = [
    process.env.LOCALAPPDATA ? join(process.env.LOCALAPPDATA, "ms-playwright") : "",
    join(homedir(), ".cache", "ms-playwright"),
    join(homedir(), "AppData", "Local", "ms-playwright"),
  ].filter(Boolean);

  for (const cacheDir of cacheRoots) {
    if (!existsSync(cacheDir)) continue;
    const dirs = readdirSync(cacheDir)
      .filter((name) => name.startsWith("chromium-"))
      .sort()
      .reverse();
    for (const dirName of dirs) {
      for (const rel of [
        join(cacheDir, dirName, "chrome-win64", "chrome.exe"),
        join(cacheDir, dirName, "chrome-win", "chrome.exe"),
        join(cacheDir, dirName, "chrome-linux", "chrome"),
        join(cacheDir, dirName, "chrome-linux64", "chrome"),
      ]) {
        if (existsSync(rel)) return rel;
      }
    }
  }
  throw new Error(
    "No Chromium executable found for Playwright; set PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH or run `npx playwright install chromium`.",
  );
}
