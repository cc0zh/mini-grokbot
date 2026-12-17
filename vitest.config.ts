import { defineConfig } from "vitest/config";

const SHARED_EXCLUDES = ["**/node_modules/**", "**/dist/**", "**/.desk/**", "**/.mgb-tmp/**"];
const SELF_HOST_SUITE = "scripts/self-host-worktree.test.ts";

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
          sequence: { groupOrder: 0 },
          testTimeout: 30_000,
          include: ["src/**/*.{test,spec}.{ts,tsx}", "scripts/**/*.{test,spec}.{ts,mjs}"],
          exclude: [
            "**/*.isolated.{test,spec}.{ts,tsx,mjs}",
            "src/server/session/receipt-read-seeding.formal.test.ts",
            "src/server/session/session-turn-engine.formal.test.ts",
            "src/server/session/stateful-dst.formal.test.ts",
            "src/server/workspace/workspace-stage.formal.test.ts",
            SELF_HOST_SUITE,
            ...SHARED_EXCLUDES,
          ],
        },
      },
      {
        test: {
          name: "isolated",
          environment: "node",
          pool: "forks",
          isolate: true,
          maxWorkers: 4,
          sequence: { groupOrder: 1 },
          testTimeout: 120_000,
          include: [
            "src/**/*.isolated.{test,spec}.{ts,tsx}",
            "scripts/**/*.isolated.{test,spec}.{ts,mjs}",
            "src/server/session/receipt-read-seeding.formal.test.ts",
            "src/server/session/session-turn-engine.formal.test.ts",
            "src/server/session/stateful-dst.formal.test.ts",
            "src/server/workspace/workspace-stage.formal.test.ts",
          ],
          exclude: [SELF_HOST_SUITE, ...SHARED_EXCLUDES],
        },
      },
      {
        test: {
          name: "self-host",
          environment: "node",
          pool: "forks",
          isolate: true,
          sequence: { groupOrder: 2 },
          testTimeout: 120_000,
          include: [SELF_HOST_SUITE],
          exclude: SHARED_EXCLUDES,
        },
      },
    ],
  },
});
