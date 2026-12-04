import { once } from "node:events";

// Adapted from Rakazo contributors, elie222/rakazo @ 903a9e3, apps/cli/src/sse.ts.
// Apache-2.0. Changes: JS for the smoke runner; carries the SSE id as well as event/data.
export async function* readEvents(body, observeLine) {
  const decoder = new TextDecoder();
  let buffer = "";
  let id = "";
  let event = "message";
  let data = [];
  for await (const chunk of body) {
    buffer += decoder.decode(chunk, { stream: true });
    let newline = buffer.indexOf("\n");
    while (newline !== -1) {
      const line = buffer.slice(0, newline).replace(/\r$/, "");
      observeLine?.(line);
      buffer = buffer.slice(newline + 1);
      if (line === "") {
        if (data.length) yield { id, event, data: data.join("\n") };
        event = "message";
        data = [];
      } else if (line.startsWith("data:")) data.push(line.slice(5).replace(/^ /, ""));
      else if (line.startsWith("event:")) event = line.slice(6).trim();
      else if (line.startsWith("id:")) id = line.slice(3).replace(/^ /, "");
      newline = buffer.indexOf("\n");
    }
  }
}

export async function closeServer(server) {
  if (!server?.listening) return;
  const closed = once(server, "close");
  server.close();
  server.closeAllConnections();
  await closed;
}
