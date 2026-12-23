import { Hono } from "hono";
import type { KernelDb } from "../db.js";
import { listSkills } from "./skills.js";

export function createSkillsRoutes(deps: {
  readonly db: Pick<KernelDb, "getTopic">;
  readonly defaultWorkspacePath: string;
  readonly globalSkillsDir: string;
  readonly builtinSkillsDir: string;
}) {
  const routes = new Hono();

  routes.get("/skills", (c) => {
    const topicId = c.req.query("topicId");
    const topic = topicId ? deps.db.getTopic(topicId) : null;
    const skills = listSkills({
      workspacePath: topic?.workspacePath ?? deps.defaultWorkspacePath,
      globalSkillsDir: deps.globalSkillsDir,
      builtinSkillsDir: deps.builtinSkillsDir,
    });
    return c.json({ skills });
  });

  return routes;
}
