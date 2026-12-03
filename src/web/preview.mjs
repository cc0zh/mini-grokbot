import { readFile } from "node:fs/promises";
import { createServer } from "node:http";

// Loopback-only static preview of the browser mock. This does not serve the private API.
const here = new URL("./", import.meta.url);
const files = new Map([
  ["/", [new URL("index.html", here), "text/html; charset=utf-8"]],
  [
    "/web/workbench.css",
    [new URL("../../dist/web/workbench.css", here), "text/css; charset=utf-8"],
  ],
]);
const js = "text/javascript; charset=utf-8";
const port = Number(process.argv[2] ?? 4173);

const server = createServer(async (request, response) => {
  const path = new URL(request.url ?? "/", "http://localhost").pathname;
  const asset =
    files.get(path) ??
    (/^\/(?:web\/[a-z-]+|contracts|roles)\.js$/.test(path)
      ? [new URL(`../../dist${path}`, here), js]
      : /^\/vendor\/zod\/(?:[a-z0-9-]+\/)*[a-z0-9-]+\.js$/i.test(path)
        ? [new URL(`../../node_modules/zod/${path.slice("/vendor/zod/".length)}`, here), js]
        : undefined);
  if (!asset || request.method !== "GET") {
    response.writeHead(404).end();
    return;
  }
  try {
    const content = await readFile(asset[0]);
    response.writeHead(200, { "Content-Type": asset[1], "Cache-Control": "no-store" }).end(content);
  } catch {
    response.writeHead(404).end();
  }
});

server.listen(port, "127.0.0.1", () => console.log(`Mock workbench: http://127.0.0.1:${port}`));
