export const PTC_LIMITS = Object.freeze({
  maxHeapBytes: 64 * 1024 * 1024,
  maxComputeMs: 1_000,
  maxWallClockMs: 120_000,
  shutdownGraceMs: 5_000,
  maxToolCalls: 100,
  maxConcurrentToolCalls: 16,
  maxBridgeMessageBytes: 16 * 1024 * 1024,
  maxBridgeResultBytes: 32 * 1024 * 1024,
  maxOuterResultBytes: 64 * 1024,
  maxConsoleBytes: 16 * 1024,
  maxStoreBytes: 32 * 1024 * 1024,
  maxKeyLength: 256,
  maxDescriptionLength: 1024,
});
export type PtcLimits = { readonly [K in keyof typeof PTC_LIMITS]: number };

// Child receipts participate in file history and OCC but never appear as
// independent model tool calls or consume the projected retention budget.
export function isPtcChildCallId(id: string) {
  return /^ptc_[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/u.test(id);
}

export function programWallClock(requested?: number) {
  return requested && Number.isFinite(requested) && requested > 0
    ? Math.min(3_600_000, Math.ceil(requested))
    : PTC_LIMITS.maxWallClockMs;
}

export interface PtcStoreEntry {
  readonly seq: number;
  readonly key: string;
  readonly type: "Array" | "Object" | "Boolean" | "Number" | "String" | "null";
  readonly bytes: number;
  readonly desc?: string;
}
export interface PtcWrite {
  readonly key: string;
  readonly valueJson: string;
  readonly desc?: string;
}

// The session binding owns the thread, run and epoch. No identity is guest supplied.
export interface PtcStorePort {
  index(): readonly PtcStoreEntry[];
  read(key: string, seq: number): string | undefined;
  commit(writes: readonly PtcWrite[], canPublish: () => boolean): void;
}

export type PtcMode = "parallel" | "sequential";
export interface PtcTool {
  readonly name: string;
  readonly hidden?: boolean;
  readonly executionMode?: PtcMode;
}
export interface PtcChildCall {
  readonly childToolCallId: string;
  readonly parentToolCallId: string;
  readonly name: string;
  readonly args: Record<string, unknown>;
  readonly signal: AbortSignal;
  waitForApproval<T>(approval: Promise<T>): Promise<T>;
}

export interface PtcChildResult {
  readonly status: "succeeded" | "failed";
  readonly isError: boolean;
  readonly output?: string;
  readonly data?: unknown;
  readonly truncation?: { truncated: boolean | "unknown" };
  readonly error?: { code: string; message: string; toolCallId: string; raw: unknown };
}
export interface PtcHostPort {
  readonly store?: PtcStorePort;
  child?(id: string): PtcChildCall | undefined;
  dispatch(call: PtcChildCall): Promise<PtcChildResult>;
}

export type PtcErrorCode =
  | "guest_error"
  | "worker_error"
  | "compute_budget_exceeded"
  | "wall_clock_exceeded"
  | "cancelled"
  | "guest_finished_with_pending_calls"
  | "store_error";
export interface PtcError {
  readonly code: PtcErrorCode;
  readonly message: string;
}
export interface ChildRecord {
  readonly childToolCallId: string;
  readonly parentToolCallId: string;
  readonly name: string;
  status: "completed" | "failed" | "outcome_unknown";
}
export interface PtcExecution {
  readonly valueJson?: string;
  readonly error?: PtcError;
  readonly console: string;
  readonly consoleTruncated: boolean;
  readonly calls: readonly ChildRecord[];
  readonly diagnostics: readonly string[];
  readonly storedKeys: readonly string[];
  readonly computeMs: number;
  readonly terminated: boolean;
}

// Messages carry data only. A synchronous load parks the worker on two words
// (state, bytes written) followed by a UTF-8 payload. The main thread never waits.
export interface PtcStart {
  readonly code: string;
  readonly setup: string;
  readonly tools: readonly string[];
  readonly limits: PtcLimits;
  readonly index: readonly PtcStoreEntry[];
  readonly stop: SharedArrayBuffer;
}
export type PtcInbound = { type: "reply"; id: number; json: string } | { type: "stop" };
export type PtcOutbound =
  | { type: "activity"; active: boolean; elapsedMs: number }
  | { type: "call"; id: number; name: string; argsJson: string }
  | { type: "consumed"; id: number }
  | { type: "console"; text: string; truncated: boolean }
  | { type: "load"; key: string; buffer: SharedArrayBuffer }
  | { type: "stage"; write: PtcWrite }
  | { type: "diagnostic"; message: string }
  | { type: "end"; pendingRequestIds: number[]; valueJson?: string; error?: PtcError };

export function utf8Prefix(text: string, bytes: number) {
  const encoded = Buffer.from(text);
  if (encoded.byteLength <= bytes) return text;
  return new TextDecoder().decode(encoded.subarray(0, Math.max(0, bytes)), { stream: true });
}

export function childFailure(
  toolCallId: string,
  code: string,
  message: string,
  raw: unknown = null,
): PtcChildResult {
  let bounded: unknown = null;
  try {
    const json = JSON.stringify(raw);
    if (json !== undefined) {
      bounded =
        Buffer.byteLength(json) <= 16 * 1024
          ? JSON.parse(json)
          : { truncated: true, preview: utf8Prefix(json, 8000) };
      if (Buffer.byteLength(JSON.stringify(bounded)) > 16 * 1024) bounded = { truncated: true };
    }
  } catch {
    bounded = { truncated: true };
  }
  return {
    status: "failed",
    isError: true,
    data: {},
    truncation: { truncated: "unknown" },
    error: {
      code: utf8Prefix(code, 256),
      message: utf8Prefix(message, 4096),
      toolCallId,
      raw: bounded,
    },
  };
}
