import { Hono } from "hono";
import { z } from "zod";
import type { WorkflowTemplate } from "../../shared/workflow.js";
import type { TopicLookupCapability } from "../core/capabilities.js";
import { readValidatedJson } from "../infra/http-json.js";
import type { WorkflowEngine } from "./engine.js";
import {
  findWorkflowTemplate,
  loadWorkflowTemplates,
  parseWorkflowTemplateYaml,
  validateWorkflowTemplate,
} from "./template.js";

const startWorkflowRunSchema = z.object({
  topicId: z.string().trim().min(1),
  templateName: z.string().trim().min(1).optional(),
  yaml: z.string().trim().min(1).optional(),
  template: z.unknown().optional(),
  threadId: z.string().nullable().optional(),
  input: z.string().optional(),
});

export interface CreateWorkflowRoutesDeps {
  readonly db: TopicLookupCapability;
  readonly engine: WorkflowEngine;
  readonly defaultWorkspacePath: string;
  readonly trackInFlight?: <T>(promise: Promise<T>) => Promise<T>;
}

/**
 * Vertically closed HTTP routes for declarative YAML workflows.
 */
export function createWorkflowRoutes(deps: CreateWorkflowRoutesDeps): Hono {
  const routes = new Hono();
  const track = deps.trackInFlight ?? (<T>(p: Promise<T>) => p);

  routes.get("/workflows/templates", (c) => {
    const topicId = c.req.query("topicId")?.trim();
    let workspacePath = deps.defaultWorkspacePath;
    if (topicId) {
      const topic = deps.db.getTopic(topicId);
      if (!topic) return c.json({ error: "Topic not found" }, 404);
      workspacePath = topic.workspacePath;
    }
    const loaded = loadWorkflowTemplates(workspacePath);
    return c.json({ templates: loaded.templates, errors: loaded.errors });
  });

  routes.get("/workflows/runs", (c) => {
    const topicId = c.req.query("topicId")?.trim();
    const runs = deps.engine.store.listRuns(topicId ? { topicId } : undefined);
    return c.json({ runs });
  });

  routes.post("/workflows/runs", async (c) => {
    const parsed = await readValidatedJson(c.req.raw, startWorkflowRunSchema);
    if (!parsed.ok) return c.json({ error: parsed.error }, parsed.status);
    const body = parsed.data;

    const topic = deps.db.getTopic(body.topicId);
    if (!topic) return c.json({ error: "Topic not found" }, 404);

    let resolvedTemplate: WorkflowTemplate | null = null;
    if (body.yaml) {
      const tplRes = parseWorkflowTemplateYaml(body.yaml, null);
      if (!tplRes.ok) return c.json({ error: tplRes.error }, 400);
      resolvedTemplate = tplRes.template;
    } else if (body.template !== undefined) {
      const tplRes = validateWorkflowTemplate(body.template, null);
      if (!tplRes.ok) return c.json({ error: tplRes.error }, 400);
      resolvedTemplate = tplRes.template;
    } else if (body.templateName) {
      resolvedTemplate = findWorkflowTemplate(topic.workspacePath, body.templateName);
      if (!resolvedTemplate) {
        return c.json({ error: `Workflow template not found: ${body.templateName}` }, 404);
      }
    } else {
      return c.json({ error: "Provide templateName, yaml, or template" }, 400);
    }

    try {
      const run = await track(
        deps.engine.startRun({
          topicId: topic.id,
          template: resolvedTemplate,
          ...(body.threadId !== undefined ? { threadId: body.threadId } : {}),
          ...(body.input !== undefined ? { input: body.input } : {}),
        }),
      );
      return c.json({ run }, 201);
    } catch (err) {
      return c.json({ error: err instanceof Error ? err.message : String(err) }, 400);
    }
  });

  routes.get("/workflows/runs/:id", (c) => {
    const run = deps.engine.store.getRun(c.req.param("id"));
    if (!run) return c.json({ error: "Workflow run not found" }, 404);
    return c.json({ run });
  });

  routes.post("/workflows/runs/:id/cancel", (c) => {
    const run = deps.engine.cancelRun(c.req.param("id"));
    if (!run) return c.json({ error: "Workflow run not found" }, 404);
    return c.json({ ok: true, run });
  });

  return routes;
}
