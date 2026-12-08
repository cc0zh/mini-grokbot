import type {
  DeskResolveTopicDecisionBody,
  DeskResolveTopicDecisionResponse,
  DeskReverifyTopicClaimBody,
  DeskReverifyTopicClaimResponse,
  DeskSupersedeTopicDecisionBody,
  DeskSupersedeTopicDecisionResponse,
  DeskTopicTrackActionBody,
  DeskTopicTrackActionResponse,
  TopicSurfaceSnapshot,
} from "../contracts/index.js";
import {
  getTopicClaim,
  getTopicTrack,
  readTopicSurface,
  resolveTopicDecision,
  supersedeTopicDecision,
  upsertTopicClaim,
  upsertTopicTrack,
} from "../state/topic-surface.js";
import type { DeskRuntimeContext, TopicActiveSurface } from "./desk-types.js";

export function buildActiveSurface(surface: TopicSurfaceSnapshot): TopicActiveSurface {
  return {
    pinnedDecisions: surface.decisions
      .filter((d) => d.status === "pinned")
      .map((d) => ({ id: d.id, text: (d.decisionText || d.question).slice(0, 80) })),
    openQuestions: surface.decisions
      .filter((d) => d.status === "open")
      .map((d) => ({
        id: d.id,
        question: d.question.slice(0, 80),
        options: d.options.map((o) => o.label.slice(0, 32)),
      })),
    tracks: surface.tracks
      .filter((t) => t.status !== "done")
      .map((t) => ({
        id: t.id,
        title: t.title.slice(0, 48),
        status: t.status,
        blocker: t.blockerReason ? t.blockerReason.slice(0, 48) : null,
      })),
    flaggedClaims: surface.claims
      .filter((c) => c.status !== "verified")
      .map((c) => ({
        id: c.id,
        statement: c.statement.slice(0, 80),
        status: c.status,
      })),
  };
}

function dispatchSurfaceFollowup(
  ctx: DeskRuntimeContext,
  input: {
    topicId: string;
    brief: string;
    prompt: string;
    workerSessionId?: string | null;
  },
): { workerSessionId: string } | { error: "worker_human_taken_over" | "failed" } {
  const dispatched = ctx.desk.dispatchWorker({
    topicId: input.topicId,
    brief: input.brief,
    prompt: input.prompt,
    task: input.prompt,
    requiresApproval: false,
    approvalConfirmed: true,
    requestedBy: "secretary",
    ...(input.workerSessionId ? { workerSessionId: input.workerSessionId } : {}),
  });
  if (!dispatched.accepted) {
    if (dispatched.code === "worker_human_taken_over") {
      return { error: "worker_human_taken_over" };
    }
    return { error: "failed" };
  }
  const workerId = dispatched.workerSessionId;
  setImmediate(() =>
    ctx.runGuarded("surface_worker_followup", () =>
      ctx.runWorkerInBackground(workerId, input.prompt),
    ),
  );
  return { workerSessionId: workerId };
}

export function getTopicSurfaceOp(
  ctx: DeskRuntimeContext,
  topicId: string,
): { status: 200; data: TopicSurfaceSnapshot } | { status: 404; code: "topic_not_found" } {
  return ctx.store.transaction(() => {
    const topic = ctx.store.getTopic(topicId);
    if (!topic) return { status: 404 as const, code: "topic_not_found" as const };
    return { status: 200 as const, data: readTopicSurface(ctx.db, topicId) };
  }, "BEGIN");
}

export function resolveTopicDecisionOp(
  ctx: DeskRuntimeContext,
  topicId: string,
  decisionId: string,
  body: DeskResolveTopicDecisionBody,
):
  | { status: 200; data: DeskResolveTopicDecisionResponse }
  | { status: 404; code: "topic_not_found" | "decision_not_found" }
  | { status: 409; code: "decision_not_open" | "invalid_option" | "worker_human_taken_over" } {
  const resolved = ctx.store.transaction(() => {
    const topic = ctx.store.getTopic(topicId);
    if (!topic) return { status: 404 as const, code: "topic_not_found" as const };
    const res = resolveTopicDecision(ctx.db, {
      topicId,
      decisionId,
      ...(body.chosenOptionId !== undefined ? { chosenOptionId: body.chosenOptionId } : {}),
      ...(body.decisionText !== undefined ? { decisionText: body.decisionText } : {}),
      ...(body.rationale !== undefined ? { rationale: body.rationale } : {}),
    });
    if (!res.ok) {
      if (res.code === "decision_not_found") {
        return { status: 404 as const, code: res.code };
      }
      return { status: 409 as const, code: res.code };
    }
    return {
      status: 200 as const,
      decision: res.decision,
      surface: readTopicSurface(ctx.db, topicId),
    };
  });

  if (resolved.status !== 200) return resolved;

  let dispatchedWorkerSessionId: string | null = null;
  if (body.dispatchFollowup) {
    const prompt = [
      `【用户已拍板锁定决策】问题：${resolved.decision.question}`,
      `锁定结论：${resolved.decision.decisionText}`,
      ...(resolved.decision.rationale ? [`理由：${resolved.decision.rationale}`] : []),
      "请严格遵循该已锁决策继续推进当前主题轨道与成品文档，严禁违背或重复询问。",
    ].join("\n");
    const followup = dispatchSurfaceFollowup(ctx, {
      topicId,
      brief: `按已锁决策推进：${resolved.decision.decisionText.slice(0, 18)}`,
      prompt,
    });
    if ("workerSessionId" in followup) {
      dispatchedWorkerSessionId = followup.workerSessionId;
    } else if (followup.error === "worker_human_taken_over") {
      return { status: 409, code: "worker_human_taken_over" };
    }
  }

  ctx.emitUpdate("surface_updated", {
    topicId,
    workerSessionId: dispatchedWorkerSessionId,
  });

  return {
    status: 200,
    data: {
      decision: resolved.decision,
      surface: resolved.surface,
      dispatchedWorkerSessionId,
    },
  };
}

export function supersedeTopicDecisionOp(
  ctx: DeskRuntimeContext,
  topicId: string,
  decisionId: string,
  body: DeskSupersedeTopicDecisionBody,
):
  | { status: 200; data: DeskSupersedeTopicDecisionResponse }
  | { status: 404; code: "topic_not_found" | "decision_not_found" }
  | { status: 409; code: "decision_already_superseded" | "worker_human_taken_over" } {
  const result = ctx.store.transaction(() => {
    const topic = ctx.store.getTopic(topicId);
    if (!topic) return { status: 404 as const, code: "topic_not_found" as const };
    const res = supersedeTopicDecision(ctx.db, {
      topicId,
      decisionId,
      ...(body.question !== undefined ? { question: body.question } : {}),
      decisionText: body.decisionText,
      ...(body.rationale !== undefined ? { rationale: body.rationale } : {}),
    });
    if (!res.ok) {
      if (res.code === "decision_not_found") {
        return { status: 404 as const, code: res.code };
      }
      return { status: 409 as const, code: res.code };
    }
    return {
      status: 200 as const,
      supersededDecision: res.supersededDecision,
      newDecision: res.newDecision,
      surface: readTopicSurface(ctx.db, topicId),
    };
  });

  if (result.status !== 200) return result;

  let dispatchedWorkerSessionId: string | null = null;
  if (body.dispatchFollowup) {
    const prompt = [
      `【用户已推翻并改判决策】旧决策（已废止）：${result.supersededDecision.decisionText || result.supersededDecision.question}`,
      `新锁定决策：${result.newDecision.decisionText}`,
      ...(result.newDecision.rationale ? [`改判理由：${result.newDecision.rationale}`] : []),
      "请立即按新锁定决策同步调整推进轨道与成品文档，丢弃旧方案前提。",
    ].join("\n");
    const followup = dispatchSurfaceFollowup(ctx, {
      topicId,
      brief: `按改判新决策同步：${result.newDecision.decisionText.slice(0, 16)}`,
      prompt,
    });
    if ("workerSessionId" in followup) {
      dispatchedWorkerSessionId = followup.workerSessionId;
    } else if (followup.error === "worker_human_taken_over") {
      return { status: 409, code: "worker_human_taken_over" };
    }
  }

  ctx.emitUpdate("surface_updated", {
    topicId,
    workerSessionId: dispatchedWorkerSessionId,
  });

  return {
    status: 200,
    data: {
      supersededDecision: result.supersededDecision,
      newDecision: result.newDecision,
      surface: result.surface,
      dispatchedWorkerSessionId,
    },
  };
}

export function topicTrackActionOp(
  ctx: DeskRuntimeContext,
  topicId: string,
  trackId: string,
  body: DeskTopicTrackActionBody,
):
  | { status: 200; data: DeskTopicTrackActionResponse }
  | { status: 404; code: "topic_not_found" | "track_not_found" }
  | { status: 409; code: "worker_human_taken_over" } {
  const existing = ctx.store.transaction(() => {
    const topic = ctx.store.getTopic(topicId);
    if (!topic) return { status: 404 as const, code: "topic_not_found" as const };
    const track = getTopicTrack(ctx.db, topicId, trackId);
    if (!track) return { status: 404 as const, code: "track_not_found" as const };
    return { status: 200 as const, track };
  }, "BEGIN");

  if (existing.status !== 200) return existing;

  let dispatchedWorkerSessionId: string | null = null;
  if (body.action === "run" || body.action === "unblock") {
    const prompt = [
      `【推进轨道直控】轨道：${existing.track.title}（trackId=${existing.track.id}）`,
      ...(existing.track.blockerReason ? [`原卡点：${existing.track.blockerReason}`] : []),
      ...(existing.track.nextAction ? [`下一步动作：${existing.track.nextAction}`] : []),
      ...(body.note?.trim() ? [`用户补充指示：${body.note.trim()}`] : []),
      "请直接推进该轨道并在完成后通过 upsert_topic_track 更新状态。",
    ].join("\n");
    const followup = dispatchSurfaceFollowup(ctx, {
      topicId,
      brief: `推进轨道：${existing.track.title.slice(0, 20)}`,
      prompt,
      workerSessionId: existing.track.workerSessionId,
    });
    if ("workerSessionId" in followup) {
      dispatchedWorkerSessionId = followup.workerSessionId;
    } else if (followup.error === "worker_human_taken_over") {
      return { status: 409, code: "worker_human_taken_over" };
    }
  }

  const updated = ctx.store.transaction(() => {
    const nextTrack = upsertTopicTrack(ctx.db, {
      id: existing.track.id,
      topicId,
      title: existing.track.title,
      status: body.action === "mark_done" ? "done" : "running",
      workerSessionId: dispatchedWorkerSessionId ?? existing.track.workerSessionId,
      blockerReason: null,
      nextAction: body.action === "mark_done" ? "" : body.note?.trim() || existing.track.nextAction,
    });
    return {
      track: nextTrack,
      surface: readTopicSurface(ctx.db, topicId),
    };
  });

  ctx.emitUpdate("surface_updated", {
    topicId,
    workerSessionId: dispatchedWorkerSessionId,
  });

  return {
    status: 200,
    data: {
      track: updated.track,
      surface: updated.surface,
      dispatchedWorkerSessionId,
    },
  };
}

export function reverifyTopicClaimOp(
  ctx: DeskRuntimeContext,
  topicId: string,
  claimId: string,
  body: DeskReverifyTopicClaimBody,
):
  | { status: 200; data: DeskReverifyTopicClaimResponse }
  | { status: 404; code: "topic_not_found" | "claim_not_found" }
  | { status: 409; code: "worker_human_taken_over" } {
  const existing = ctx.store.transaction(() => {
    const topic = ctx.store.getTopic(topicId);
    if (!topic) return { status: 404 as const, code: "topic_not_found" as const };
    const claim = getTopicClaim(ctx.db, topicId, claimId);
    if (!claim) return { status: 404 as const, code: "claim_not_found" as const };
    return { status: 200 as const, claim };
  }, "BEGIN");

  if (existing.status !== 200) return existing;

  const prompt = [
    `【定点核实论断】claimId=${existing.claim.id}`,
    `待核实论断：${existing.claim.statement}`,
    ...(existing.claim.sourceUrl ? [`原来源：${existing.claim.sourceUrl}`] : []),
    ...(body.note?.trim() ? [`用户核查重点：${body.note.trim()}`] : []),
    "请仅针对此条论断执行定点核查并调用 upsert_topic_claim 更新来源与状态（verified/unverified/stale），不要重写整篇成品文档。",
  ].join("\n");

  const followup = dispatchSurfaceFollowup(ctx, {
    topicId,
    brief: `核实论断：${existing.claim.statement.slice(0, 20)}`,
    prompt,
  });
  let dispatchedWorkerSessionId: string | null = null;
  if ("workerSessionId" in followup) {
    dispatchedWorkerSessionId = followup.workerSessionId;
  } else if (followup.error === "worker_human_taken_over") {
    return { status: 409, code: "worker_human_taken_over" };
  }

  const updated = ctx.store.transaction(() => {
    const nextClaim = upsertTopicClaim(ctx.db, {
      id: existing.claim.id,
      topicId,
      statement: existing.claim.statement,
      sourceUrl: existing.claim.sourceUrl,
      sourceLabel: existing.claim.sourceLabel,
      status: "stale",
    });
    return {
      claim: nextClaim,
      surface: readTopicSurface(ctx.db, topicId),
    };
  });

  ctx.emitUpdate("surface_updated", {
    topicId,
    workerSessionId: dispatchedWorkerSessionId,
  });

  return {
    status: 200,
    data: {
      claim: updated.claim,
      surface: updated.surface,
      dispatchedWorkerSessionId,
    },
  };
}
