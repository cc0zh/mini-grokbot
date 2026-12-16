import { defineConfig } from "vitest/config";

const SHARED_EXCLUDES = ["**/node_modules/**", "**/dist/**", "**/.desk/**", "**/.mgb-tmp/**"];

export default defineConfig({
  cacheDir: ".mgb-tmp/vitest",
  test: {
    passWithNoTests: true,
    projects: [
      {
        test: {
          name: "unit",
          environment: "node",
          pool: "threads",
          isolate: false,
          include: ["src/**/*.{test,spec}.{ts,tsx}", "scripts/**/*.{test,spec}.{ts,mjs}"],
          exclude: ["**/*.isolated.{test,spec}.{ts,tsx,mjs}", ...SHARED_EXCLUDES],
        },
      },
      {
        test: {
          name: "isolated",
          environment: "node",
          pool: "forks",
          isolate: true,
          include: [
            "src/**/*.isolated.{test,spec}.{ts,tsx}",
            "scripts/**/*.isolated.{test,spec}.{ts,mjs}",
          ],
          exclude: SHARED_EXCLUDES,
        },
      },
    ],
  },
});
