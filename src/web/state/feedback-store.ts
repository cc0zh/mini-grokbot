import { formatBlockedToolAttempts } from "./message-formatters.js";
import { createStoreCell, type StoreCell } from "./store-cell.js";

export interface FeedbackState {
  readonly busyActionId: string | null;
  readonly sending: boolean;
  readonly bannerError: string;
  readonly blockedHint: string;
  readonly blockedCodes: readonly string[];
}

export interface FeedbackStore {
  readonly cell: StoreCell<FeedbackState>;
  setBusyAction(busyActionId: string | null): void;
  setSending(sending: boolean): void;
  setBannerError(bannerError: string): void;
  setBlockedAttempts(attempts: Parameters<typeof formatBlockedToolAttempts>[0]): void;
  clearFeedback(): void;
}

const INITIAL_FEEDBACK: FeedbackState = {
  busyActionId: null,
  sending: false,
  bannerError: "",
  blockedHint: "",
  blockedCodes: [],
};

export function createFeedbackStore(): FeedbackStore {
  const cell = createStoreCell<FeedbackState>(INITIAL_FEEDBACK);
  return {
    cell,
    setBusyAction: (busyActionId) =>
      cell.set((s) => (s.busyActionId === busyActionId ? s : { ...s, busyActionId })),
    setSending: (sending) => cell.set((s) => (s.sending === sending ? s : { ...s, sending })),
    setBannerError: (bannerError) =>
      cell.set((s) => (s.bannerError === bannerError ? s : { ...s, bannerError })),
    setBlockedAttempts(attempts) {
      const formatted = formatBlockedToolAttempts(attempts);
      cell.set((s) => ({ ...s, blockedHint: formatted.text, blockedCodes: formatted.codes }));
    },
    clearFeedback: () =>
      cell.set((s) =>
        !s.bannerError && !s.blockedHint && s.blockedCodes.length === 0
          ? s
          : { ...s, bannerError: "", blockedHint: "", blockedCodes: [] },
      ),
  };
}
