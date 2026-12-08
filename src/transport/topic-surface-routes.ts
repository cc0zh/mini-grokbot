import type { Hono } from "hono";
import { httpEndpoints } from "../contracts/index.js";
import type { DeskCoordinator } from "../orchestration/desk-coordinator.js";

export function registerTopicSurfaceRoutes(
  app: Hono,
  desk: DeskCoordinator,
  canRoundTripJson: (value: unknown) => boolean,
): void {
  const {
    deskGetTopicSurface,
    deskResolveTopicDecision,
    deskSupersedeTopicDecision,
    deskTopicTrackAction,
    deskReverifyTopicClaim,
  } = httpEndpoints;

  app.get(deskGetTopicSurface.path, (c) => {
    const params = deskGetTopicSurface.request.params.safeParse(c.req.param());
    if (!params.success) {
      return c.json(
        deskGetTopicSurface.json[404].parse({ error: { code: "topic_not_found" } }),
        404,
      );
    }
    const res = desk.getTopicSurface(params.data.topicId);
    if (res.status === 200) {
      return c.json(deskGetTopicSurface.json[200].parse(res.data), 200);
    }
    return c.json(deskGetTopicSurface.json[404].parse({ error: { code: res.code } }), 404);
  });

  app.post(deskResolveTopicDecision.path, async (c) => {
    const params = deskResolveTopicDecision.request.params.safeParse(c.req.param());
    if (!params.success) {
      return c.json(
        deskResolveTopicDecision.json[404].parse({ error: { code: "decision_not_found" } }),
        404,
      );
    }
    const body = deskResolveTopicDecision.request.body.safeParse(
      await c.req.json().catch(() => ({})),
    );
    if (!body.success || !canRoundTripJson(body.data)) {
      return c.json(
        deskResolveTopicDecision.json[400].parse({ error: { code: "invalid_request" } }),
        400,
      );
    }
    const res = desk.resolveTopicDecision(params.data.topicId, params.data.decisionId, body.data);
    if (res.status === 200) {
      return c.json(deskResolveTopicDecision.json[200].parse(res.data), 200);
    }
    return c.json(
      deskResolveTopicDecision.json[res.status].parse({ error: { code: res.code } }),
      res.status,
    );
  });

  app.post(deskSupersedeTopicDecision.path, async (c) => {
    const params = deskSupersedeTopicDecision.request.params.safeParse(c.req.param());
    if (!params.success) {
      return c.json(
        deskSupersedeTopicDecision.json[404].parse({ error: { code: "decision_not_found" } }),
        404,
      );
    }
    const body = deskSupersedeTopicDecision.request.body.safeParse(
      await c.req.json().catch(() => undefined),
    );
    if (!body.success || !canRoundTripJson(body.data)) {
      return c.json(
        deskSupersedeTopicDecision.json[400].parse({ error: { code: "invalid_request" } }),
        400,
      );
    }
    const res = desk.supersedeTopicDecision(params.data.topicId, params.data.decisionId, body.data);
    if (res.status === 200) {
      return c.json(deskSupersedeTopicDecision.json[200].parse(res.data), 200);
    }
    return c.json(
      deskSupersedeTopicDecision.json[res.status].parse({ error: { code: res.code } }),
      res.status,
    );
  });

  app.post(deskTopicTrackAction.path, async (c) => {
    const params = deskTopicTrackAction.request.params.safeParse(c.req.param());
    if (!params.success) {
      return c.json(
        deskTopicTrackAction.json[404].parse({ error: { code: "track_not_found" } }),
        404,
      );
    }
    const body = deskTopicTrackAction.request.body.safeParse(
      await c.req.json().catch(() => undefined),
    );
    if (!body.success || !canRoundTripJson(body.data)) {
      return c.json(
        deskTopicTrackAction.json[400].parse({ error: { code: "invalid_request" } }),
        400,
      );
    }
    const res = desk.topicTrackAction(params.data.topicId, params.data.trackId, body.data);
    if (res.status === 200) {
      return c.json(deskTopicTrackAction.json[200].parse(res.data), 200);
    }
    return c.json(
      deskTopicTrackAction.json[res.status].parse({ error: { code: res.code } }),
      res.status,
    );
  });

  app.post(deskReverifyTopicClaim.path, async (c) => {
    const params = deskReverifyTopicClaim.request.params.safeParse(c.req.param());
    if (!params.success) {
      return c.json(
        deskReverifyTopicClaim.json[404].parse({ error: { code: "claim_not_found" } }),
        404,
      );
    }
    const body = deskReverifyTopicClaim.request.body.safeParse(
      await c.req.json().catch(() => ({})),
    );
    if (!body.success || !canRoundTripJson(body.data)) {
      return c.json(
        deskReverifyTopicClaim.json[400].parse({ error: { code: "invalid_request" } }),
        400,
      );
    }
    const res = desk.reverifyTopicClaim(params.data.topicId, params.data.claimId, body.data);
    if (res.status === 200) {
      return c.json(deskReverifyTopicClaim.json[200].parse(res.data), 200);
    }
    return c.json(
      deskReverifyTopicClaim.json[res.status].parse({ error: { code: res.code } }),
      res.status,
    );
  });
}
