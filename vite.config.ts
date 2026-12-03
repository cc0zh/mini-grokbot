// Adapted from elie222/rakazo@903a9e3 apps/web/vite.config.ts (Apache-2.0).
// Keep its React and Tailwind plugins; omit monorepo, PWA and server integrations,
// and ship the repository's license and notices with the standalone bundle.
import { readFileSync } from "node:fs";
import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { defineConfig, loadEnv } from "vite";

export default defineConfig(({ mode }) => ({
  root: "src/web",
  server: {
    proxy: {
      "/api/": `http://127.0.0.1:${process.env.PORT ?? loadEnv(mode, process.cwd(), "PORT").PORT ?? "3000"}`,
    },
  },
  plugins: [
    react(),
    tailwindcss(),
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
