import { availableParallelism } from "node:os";
import { defineConfig } from "vitest/config";

const web = "src/web/**/*.{test,spec}.{ts,tsx}";
const shared = {
  globals: false,
  setupFiles: ["./src/server/infra/vitest-setup.ts"],
  pool: "threads" as const,
  isolate: false,
  testTimeout: process.env.FORMAL_FULL === "1" ? 120_000 : 30_000,
};

export default defineConfig({
  cacheDir: ".mgb-tmp/vitest",
  test: {
    maxWorkers: Math.min(8, availableParallelism()),
    silent: "passed-only",
    projects: [
      {
        test: {
          ...shared,
          name: "unit",
          environment: "node",
          include: ["src/**/*.{test,spec}.{ts,tsx}", "scripts/**/*.{test,spec}.{ts,mjs}"],
          exclude: [web],
        },
      },
      {
        // Node 22 omits "node:sqlite" from module.builtinModules; keep it external in client tests.
        plugins: [
          {
            name: "externalize-node-sqlite",
            enforce: "pre",
            resolveId(id) {
              if (id === "node:sqlite") return { id, external: true };
            },
          },
        ],
        resolve: { builtins: [/^node:/] },
        test: {
          ...shared,
          name: "web",
          environment: "./src/web/happy-dom-fixture.ts",
          include: [web],
        },
      },
    ],
  },
});
