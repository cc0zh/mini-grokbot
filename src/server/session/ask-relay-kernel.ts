import type { AttentionItemType } from "../../shared/attention-protocol.js";
import type { WorkerState } from "../../shared/session-protocol.js";
import { AttentionPolicy } from "./execution-policies.js";

export type AskRelayWorkerPhase =
  | "running"
  | "waiting_secretary"
  | "waiting_human"
  | "done"
  | "canceled";

export interface ActiveAskState {
  readonly askId: number;
  readonly epoch: number;
  readonly mustAskHuman: boolean;
  readonly status: "pending_secretary" | "pending_human_settle" | "escalated_human";
}

export interface AskRelayState {
  readonly workerPhase: AskRelayWorkerPhase;
  readonly activeAsk: ActiveAskState | null;
  readonly epoch: number;
  readonly mailboxPending: boolean;
  readonly openAttention: boolean;
  readonly resumeCount: number;
  readonly lastResolution: "none" | "secretary_answer" | "human_answer" | "canceled";
}

export type AskRelayEvent =
  | {
      readonly type: "worker_ask";
      readonly askId: number;
      readonly mustAskHuman: boolean;
      readonly hasSecretaryOwner: boolean;
    }
  | {
      readonly type: "secretary_answer";
      readonly askId: number;
      readonly expectedEpoch: number;
    }
  | {
      readonly type: "secretary_escalate_human";
      readonly askId: number;
      readonly expectedEpoch: number;
    }
  | {
      readonly type: "human_resolve";
      readonly askId: number;
      readonly decision: "approve" | "cancel";
    }
  | { readonly type: "worker_settle_ask" }
  | { readonly type: "worker_cancel" }
  | { readonly type: "worker_finish" };

export type AskRelayTransitionResult =
  | { readonly accepted: true; readonly next: AskRelayState }
  | { readonly accepted: false; readonly reason: string; readonly next: AskRelayState };

export function createInitialAskRelayState(): AskRelayState {
  return {
    workerPhase: "running",
    activeAsk: null,
    epoch: 1,
    mailboxPending: false,
    openAttention: false,
    resumeCount: 0,
    lastResolution: "none",
  };
}

export function decideAskRoute(input: {
  mustAskHuman: boolean;
  hasSecretaryOwner: boolean;
}): "secretary_relay" | "human_attention" {
  return input.mustAskHuman || !input.hasSecretaryOwner ? "human_attention" : "secretary_relay";
}

function applyWorkerAsk(
  state: AskRelayState,
  event: Extract<AskRelayEvent, { type: "worker_ask" }>,
): AskRelayTransitionResult {
  if (state.workerPhase !== "running" || state.activeAsk !== null) {
    return { accepted: false, reason: "worker_not_running_for_ask", next: state };
  }
  const route = decideAskRoute({
    mustAskHuman: event.mustAskHuman,
    hasSecretaryOwner: event.hasSecretaryOwner,
  });
  if (route === "human_attention") {
    return {
      accepted: true,
      next: {
        ...state,
        workerPhase: "running",
        activeAsk: {
          askId: event.askId,
          epoch: state.epoch,
          mustAskHuman: event.mustAskHuman,
          status: "pending_human_settle",
        },
        mailboxPending: false,
        openAttention: false,
      },
    };
  }
  return {
    accepted: true,
    next: {
      ...state,
      workerPhase: "waiting_secretary",
      activeAsk: {
        askId: event.askId,
        epoch: state.epoch,
        mustAskHuman: false,
        status: "pending_secretary",
      },
      mailboxPending: true,
      openAttention: false,
    },
  };
}

function applySecretaryAction(
  state: AskRelayState,
  event: Extract<AskRelayEvent, { type: "secretary_answer" | "secretary_escalate_human" }>,
): AskRelayTransitionResult {
  if (
    state.workerPhase !== "waiting_secretary" ||
    state.activeAsk === null ||
    state.activeAsk.status !== "pending_secretary" ||
    state.activeAsk.askId !== event.askId ||
    state.epoch !== event.expectedEpoch
  ) {
    return { accepted: false, reason: "stale_or_invalid_secretary_action", next: state };
  }
  if (event.type === "secretary_answer") {
    return {
      accepted: true,
      next: {
        ...state,
        workerPhase: "running",
        activeAsk: null,
        mailboxPending: false,
        openAttention: false,
        resumeCount: state.resumeCount + 1,
        lastResolution: "secretary_answer",
      },
    };
  }
  return {
    accepted: true,
    next: {
      ...state,
      workerPhase: "waiting_human",
      activeAsk: { ...state.activeAsk, status: "escalated_human" },
      mailboxPending: false,
      openAttention: true,
    },
  };
}

function applyHumanResolve(
  state: AskRelayState,
  event: Extract<AskRelayEvent, { type: "human_resolve" }>,
): AskRelayTransitionResult {
  if (
    state.workerPhase !== "waiting_human" ||
    state.activeAsk === null ||
    state.activeAsk.askId !== event.askId ||
    state.activeAsk.status !== "escalated_human" ||
    state.activeAsk.epoch !== state.epoch ||
    !state.openAttention
  ) {
    return { accepted: false, reason: "invalid_human_resolve", next: state };
  }
  if (event.decision === "approve") {
    return {
      accepted: true,
      next: {
        ...state,
        workerPhase: "running",
        activeAsk: null,
        mailboxPending: false,
        openAttention: false,
        resumeCount: state.resumeCount + 1,
        lastResolution: "human_answer",
      },
    };
  }
  return {
    accepted: true,
    next: {
      ...state,
      workerPhase: "canceled",
      activeAsk: null,
      mailboxPending: false,
      openAttention: false,
      epoch: state.epoch + 1,
      lastResolution: "canceled",
    },
  };
}

function applyWorkerSettleAsk(state: AskRelayState): AskRelayTransitionResult {
  if (
    state.workerPhase !== "running" ||
    state.activeAsk === null ||
    state.activeAsk.status !== "pending_human_settle"
  ) {
    return { accepted: false, reason: "invalid_worker_settle_ask", next: state };
  }
  return {
    accepted: true,
    next: {
      ...state,
      workerPhase: "waiting_human",
      activeAsk: { ...state.activeAsk, status: "escalated_human" },
      mailboxPending: false,
      openAttention: true,
    },
  };
}

export interface LiveAskRelayAttentionItem {
  readonly status: string;
  readonly type: AttentionItemType;
  readonly workerSessionId: string | null;
  readonly payload: unknown;
}

export interface LiveAskRelayProjectionInput {
  readonly workerId: string;
  readonly workerState: WorkerState | null;
  readonly currentEpoch: number;
  readonly openAttentionItems: readonly LiveAskRelayAttentionItem[];
  readonly targetRelay: {
    readonly id: number;
    readonly workerEpoch: number;
    readonly status: "pending_secretary" | "escalated_human" | "answered" | "canceled";
  };
}

/**
 * Projects live SQLite worker + attention rows into pure AskRelayState,
 * ignoring non-blocking cards such as standalone READY_FOR_REVIEW.
 */
export function hasBlockingAskAttention(
  workerId: string,
  openAttentionItems: readonly LiveAskRelayAttentionItem[],
): boolean {
  return openAttentionItems.some(
    (item) => item.workerSessionId === workerId && AttentionPolicy.isBlocking(item),
  );
}

export function projectLiveAskRelayState(input: LiveAskRelayProjectionInput): AskRelayState {
  const hasBlockingAttention = hasBlockingAskAttention(input.workerId, input.openAttentionItems);
  let workerPhase: AskRelayWorkerPhase = "canceled";
  if (input.workerState === "paused") {
    workerPhase = "canceled";
  } else if (input.workerState === "done") {
    workerPhase = "done";
  } else if (hasBlockingAttention) {
    workerPhase = "waiting_human";
  } else if (
    (input.workerState === "waiting_user" || input.workerState === "idle") &&
    input.targetRelay.status === "pending_secretary"
  ) {
    workerPhase = "waiting_secretary";
  } else if (input.workerState === "running") {
    workerPhase = "running";
  }

  const activeAsk =
    input.targetRelay.status === "pending_secretary" ||
    input.targetRelay.status === "escalated_human"
      ? {
          askId: input.targetRelay.id,
          epoch: input.targetRelay.workerEpoch,
          mustAskHuman: false,
          status: input.targetRelay.status,
        }
      : null;

  return {
    workerPhase,
    activeAsk,
    epoch: input.currentEpoch,
    mailboxPending: input.targetRelay.status === "pending_secretary",
    openAttention: hasBlockingAttention,
    resumeCount: 0,
    lastResolution: "none",
  };
}

export function transitionAskRelay(
  state: AskRelayState,
  event: AskRelayEvent,
): AskRelayTransitionResult {
  switch (event.type) {
    case "worker_ask":
      return applyWorkerAsk(state, event);
    case "secretary_answer":
    case "secretary_escalate_human":
      return applySecretaryAction(state, event);
    case "human_resolve":
      return applyHumanResolve(state, event);
    case "worker_settle_ask":
      return applyWorkerSettleAsk(state);
    case "worker_cancel":
      if (state.workerPhase === "done" || state.workerPhase === "canceled") {
        return { accepted: false, reason: "already_terminal", next: state };
      }
      return {
        accepted: true,
        next: {
          ...state,
          workerPhase: "canceled",
          activeAsk: null,
          mailboxPending: false,
          openAttention: false,
          epoch: state.epoch + 1,
          lastResolution: "canceled",
        },
      };
    case "worker_finish":
      if (state.workerPhase !== "running" || state.activeAsk !== null) {
        return { accepted: false, reason: "cannot_finish_while_blocked", next: state };
      }
      return {
        accepted: true,
        next: { ...state, workerPhase: "done", mailboxPending: false, openAttention: false },
      };
  }
}
