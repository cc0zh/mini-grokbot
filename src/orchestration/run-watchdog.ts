import {
  CHAIN_TIMEOUT_MS,
  DEFAULT_IDLE_MODEL_MS,
  RUN_MAX_TIMEOUT_MS,
  RUN_TIMEOUT_MS,
} from "../contracts/domain.js";
import { startUnrefTimer, type UnrefTimer } from "../contracts/timers.js";

const idleWindowMs = {
  idle_model: DEFAULT_IDLE_MODEL_MS,
  idle_text: 30_000,
  idle_tool: 25_000,
} as const;

export type IdleCause = keyof typeof idleWindowMs;
export type TimeoutCause = IdleCause | "run_hard" | "chain_hard";

export interface RunWatchdogLimits {
  idleWindowMs?: Partial<Record<IdleCause, number>>;
  runTimeoutMs?: number;
  maxRunTimeoutMs?: number;
  chainTimeoutMs?: number;
}

export class RunWatchdog {
  private idle: { cause: IdleCause; deadline: number } | undefined;
  private timer: UnrefTimer | undefined;
  private disposed = false;
  private scheduleSeq = 0;
  private readonly idleMs: Record<IdleCause, number>;
  private readonly runLeaseMs: number;
  private readonly maxRunTimeoutMs: number;
  private readonly chainTimeoutMs: number;
  private runLeaseDeadline: number;

  constructor(
    private readonly elapsedFrom: number,
    private readonly chainStartedAt: number,
    private readonly onTimeout: (cause: TimeoutCause) => void,
    limits?: RunWatchdogLimits,
  ) {
    this.idleMs = { ...idleWindowMs, ...limits?.idleWindowMs };
    this.runLeaseMs = limits?.runTimeoutMs ?? RUN_TIMEOUT_MS;
    this.maxRunTimeoutMs = limits?.maxRunTimeoutMs ?? Math.max(this.runLeaseMs, RUN_MAX_TIMEOUT_MS);
    this.chainTimeoutMs = limits?.chainTimeoutMs ?? CHAIN_TIMEOUT_MS;
    this.runLeaseDeadline = this.elapsedFrom + Math.min(this.runLeaseMs, this.maxRunTimeoutMs);
  }

  currentIdleCause(): IdleCause | undefined {
    return this.idle?.cause;
  }

  currentRunDeadline(): number {
    return this.runLeaseDeadline;
  }

  hardRunCeilingDeadline(): number {
    return this.elapsedFrom + this.maxRunTimeoutMs;
  }

  extendLease(nowMs = performance.now()): number {
    if (this.disposed) return this.runLeaseDeadline;
    const ceiling = this.hardRunCeilingDeadline();
    const next = Math.min(ceiling, Math.max(this.runLeaseDeadline, nowMs + this.runLeaseMs));
    if (next > this.runLeaseDeadline) {
      this.runLeaseDeadline = next;
      this.scheduleSeq += 1;
      this.arm();
    }
    return this.runLeaseDeadline;
  }

  setIdle(cause?: IdleCause): void {
    if (this.disposed) return;
    this.idle = cause && {
      cause,
      deadline: performance.now() + this.idleMs[cause],
    };
    this.scheduleSeq += 1;
    this.arm();
  }

  arm(): void {
    if (this.disposed) return;
    this.timer?.clear();
    const { deadline } = this.nextTimeout();
    this.timer = startUnrefTimer(
      () => {
        // Keep the absolute deadlines even if a timer wakes before the monotonic clock's deadline.
        if (this.check()) this.arm();
      },
      Math.max(1, Math.ceil(deadline - performance.now())),
    );
  }

  check(): boolean {
    if (this.disposed) return false;
    const { deadline, cause } = this.nextTimeout();
    const time = performance.now();
    if (time < deadline) return true;
    const expired: TimeoutCause =
      time >= this.chainStartedAt + this.chainTimeoutMs
        ? "chain_hard"
        : time >= this.runLeaseDeadline
          ? "run_hard"
          : cause;
    const seqBefore = this.scheduleSeq;
    this.timer?.clear();
    this.timer = undefined;
    this.onTimeout(expired);
    if (this.disposed) return false;
    if (this.scheduleSeq !== seqBefore && this.nextTimeout().deadline > performance.now()) {
      return true;
    }
    this.dispose();
    return false;
  }

  dispose(): void {
    this.disposed = true;
    this.timer?.clear();
    this.timer = undefined;
  }

  private nextTimeout(): { deadline: number; cause: TimeoutCause } {
    const runDeadline = this.runLeaseDeadline;
    const chainDeadline = this.chainStartedAt + this.chainTimeoutMs;
    const hard =
      chainDeadline <= runDeadline
        ? { deadline: chainDeadline, cause: "chain_hard" as const }
        : { deadline: runDeadline, cause: "run_hard" as const };
    return this.idle && this.idle.deadline < hard.deadline ? this.idle : hard;
  }
}
