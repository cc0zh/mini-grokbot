import type { DeskSseEventName } from "../contracts/index.js";
import type { KernelEffect } from "../governance/turn-kernel.js";
import type { DeskSseDataMap } from "./desk-events.js";
import type { DeskRuntimeContext } from "./desk-types.js";
import { syncMirrorsForScope } from "./memory-operations.js";
import { applySessionCompactionRoll } from "./session-handoff.js";

function dispatchSpawnTurnEffect(
  ctx: DeskRuntimeContext,
  effect: Extract<KernelEffect, { type: "spawn_turn" }>,
): void {
  const followUpOpts = {
    empiricalFollowUpAttempt: effect.empiricalFollowUpAttempt,
    carriedChangedFiles: effect.carriedChangedFiles,
    carriedCheckpointId: effect.carriedCheckpointId,
  };
  setImmediate(() =>
    ctx.runGuarded("spawn_delegated_turn", () =>
      ctx.spawnDelegatedTurn(effect.threadId, effect.inputText, effect.ownerKind, followUpOpts),
    ),
  );
}

function dispatchEmitSseEffect(
  ctx: DeskRuntimeContext,
  effect: Extract<KernelEffect, { type: "emit_sse" }>,
): void {
  const eventName = effect.event as DeskSseEventName;
  if (eventName === "desk.run_finished") {
    const data = effect.data as {
      threadId?: unknown;
      role?: unknown;
      status?: unknown;
    };
    if (
      typeof data.threadId === "string" &&
      (data.role === "coworker" || data.role === "subagent")
    ) {
      const settledThreadId = data.threadId;
      const settledStatus = typeof data.status === "string" ? data.status : "completed";
      ctx.onTurnFinishedSync?.(settledThreadId, settledStatus);
      ctx.emitStreamEvent(eventName, effect.data as unknown as DeskSseDataMap[typeof eventName]);
      if (ctx.onTurnSettled) {
        setImmediate(() =>
          ctx.runGuarded("workflow_turn_settled", () =>
            Promise.resolve(ctx.onTurnSettled?.(settledThreadId, settledStatus)),
          ),
        );
      }
      return;
    }
  }
  ctx.emitStreamEvent(eventName, effect.data as unknown as DeskSseDataMap[typeof eventName]);
}

/**
 * Imperative Shell interpreter for pure KernelEffect algebraic values.
 * Must ONLY be invoked after the originating SQLite WAL transaction has committed.
 */
export function interpretKernelEffects(
  ctx: DeskRuntimeContext,
  effects: readonly KernelEffect[],
): void {
  if (ctx.isClosed()) return;
  for (const effect of effects) {
    if (ctx.isClosed()) return;
    switch (effect.type) {
      case "abort_live_handle": {
        ctx.liveHandles.abort(effect.threadId, new Error(effect.reason));
        break;
      }
      case "steer_live_handle": {
        ctx.liveHandles.trySteer(effect.threadId, effect.text);
        break;
      }
      case "spawn_turn": {
        dispatchSpawnTurnEffect(ctx, effect);
        break;
      }
      case "drain_mailbox": {
        ctx.drainMailbox(effect.threadId);
        break;
      }
      case "emit_sse": {
        dispatchEmitSseEffect(ctx, effect);
        break;
      }
      case "emit_desk_update": {
        ctx.emitUpdate(effect.reason, effect.refs);
        break;
      }
      case "sync_memory_mirror": {
        syncMirrorsForScope(ctx, effect.scope, effect.topicId ?? null);
        break;
      }
      case "roll_compaction": {
        applySessionCompactionRoll(ctx, effect.threadId, effect.epoch, effect.forceOverflow);
        break;
      }
    }
  }
}
