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
  readonly status: "pending_secretary" | "escalated_human";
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
        workerPhase: "waiting_human",
        activeAsk: {
          askId: event.askId,
          epoch: state.epoch,
          mustAskHuman: event.mustAskHuman,
          status: "escalated_human",
        },
        mailboxPending: false,
        openAttention: true,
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
