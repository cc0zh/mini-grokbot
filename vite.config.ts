import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import react from "@vitejs/plugin-react";
import { defineConfig, loadEnv } from "vite";

export default defineConfig(({ mode }) => ({
  root: "src/web",
  server: {
    fs: {
      // Do not let Vite's development file server expose the database at the package root.
      allow: ["src/web", "src/contracts", "node_modules"].map((path) =>
        fileURLToPath(new URL(path, import.meta.url)),
      ),
    },
    proxy: {
      "/api/": `http://127.0.0.1:${process.env.PORT ?? loadEnv(mode, process.cwd(), "PORT").PORT ?? "3000"}`,
    },
  },
  plugins: [
    react(),
    {
      name: "redistribution-notices",
      apply: "build",
      generateBundle() {
        for (const fileName of ["LICENSE", "NOTICE"]) {
          this.emitFile({
            type: "asset",
            fileName,
            source: readFileSync(new URL(fileName, import.meta.url)),
          });
        }
      },
    },
  ],
  build: { outDir: "../../dist/web-ui", emptyOutDir: true },
}));
