import { Hono } from "hono";
import { z } from "zod";
import type { TopicLookupCapability } from "../core/capabilities.js";
import { readValidatedJson } from "../infra/http-json.js";
import { WorkspacePathConfinementError } from "../workspace.js";
import { readMemorySnapshot, writeMemoryFileForAgent, writeRulesFileHumanOnly } from "./memory.js";

const writeDocumentSchema = z.object({
  scope: z.enum(["workspace", "global"]).optional().default("workspace"),
  content: z.string().optional().default(""),
});

export function createMemoryRoutes(deps: {
  readonly db: TopicLookupCapability;
  readonly globalDataDir: string;
}) {
  const routes = new Hono();

  routes.get("/topics/:id/memory", (c) => {
    const topic = deps.db.getTopic(c.req.param("id"));
    if (!topic) return c.json({ error: "Topic not found" }, 404);
    return c.json(readMemorySnapshot(topic.workspacePath, deps.globalDataDir));
  });

  routes.put("/topics/:id/rules", async (c) => {
    const topic = deps.db.getTopic(c.req.param("id"));
    if (!topic) return c.json({ error: "Topic not found" }, 404);
    const parsed = await readValidatedJson(c.req.raw, writeDocumentSchema);
    if (!parsed.ok) return c.json({ error: parsed.error }, parsed.status);
    try {
      writeRulesFileHumanOnly({
        scope: parsed.data.scope,
        workspacePath: topic.workspacePath,
        globalDataDir: deps.globalDataDir,
        content: parsed.data.content,
      });
    } catch (err) {
      if (err instanceof WorkspacePathConfinementError) {
        return c.json({ error: err.code, message: err.message }, 403);
      }
      throw err;
    }
    return c.json(readMemorySnapshot(topic.workspacePath, deps.globalDataDir));
  });

  routes.put("/topics/:id/memory", async (c) => {
    const topic = deps.db.getTopic(c.req.param("id"));
    if (!topic) return c.json({ error: "Topic not found" }, 404);
    const parsed = await readValidatedJson(c.req.raw, writeDocumentSchema);
    if (!parsed.ok) return c.json({ error: parsed.error }, parsed.status);
    try {
      writeMemoryFileForAgent({
        scope: parsed.data.scope,
        workspacePath: topic.workspacePath,
        globalDataDir: deps.globalDataDir,
        content: parsed.data.content,
        mode: "replace",
      });
    } catch (err) {
      if (err instanceof WorkspacePathConfinementError) {
        return c.json({ error: err.code, message: err.message }, 403);
      }
      throw err;
    }
    return c.json(readMemorySnapshot(topic.workspacePath, deps.globalDataDir));
  });

  return routes;
}
