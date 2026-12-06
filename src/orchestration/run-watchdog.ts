import { CHAIN_TIMEOUT_MS, RUN_TIMEOUT_MS } from "../contracts/index.js";

const idleWindowMs = { idle_model: 45_000, idle_text: 30_000, idle_tool: 15_000 } as const;

export type IdleCause = keyof typeof idleWindowMs;
export type TimeoutCause = IdleCause | "run_hard" | "chain_hard";

export interface RunWatchdogLimits {
  idleWindowMs?: Partial<Record<IdleCause, number>>;
  runTimeoutMs?: number;
  chainTimeoutMs?: number;
}

export class RunWatchdog {
  private idle: { cause: IdleCause; deadline: number } | undefined;
  private timer: NodeJS.Timeout | undefined;
  private disposed = false;
  private readonly idleMs: Record<IdleCause, number>;
  private readonly runTimeoutMs: number;
  private readonly chainTimeoutMs: number;

  constructor(
    private readonly elapsedFrom: number,
    private readonly chainStartedAt: number,
    private readonly onTimeout: (cause: TimeoutCause) => void,
    limits?: RunWatchdogLimits,
  ) {
    this.idleMs = { ...idleWindowMs, ...limits?.idleWindowMs };
    this.runTimeoutMs = limits?.runTimeoutMs ?? RUN_TIMEOUT_MS;
    this.chainTimeoutMs = limits?.chainTimeoutMs ?? CHAIN_TIMEOUT_MS;
  }

  currentIdleCause(): IdleCause | undefined {
    return this.idle?.cause;
  }

  setIdle(cause?: IdleCause): void {
    if (this.disposed) return;
    this.idle = cause && { cause, deadline: performance.now() + this.idleMs[cause] };
    this.arm();
  }

  arm(): void {
    if (this.disposed) return;
    clearTimeout(this.timer);
    const { deadline } = this.nextTimeout();
    this.timer = setTimeout(
      () => {
        // Keep the absolute deadlines even if a timer wakes before the monotonic clock's deadline.
        if (this.check()) this.arm();
      },
      Math.max(1, Math.ceil(deadline - performance.now())),
    ).unref();
  }

  check(): boolean {
    if (this.disposed) return false;
    const { deadline, cause } = this.nextTimeout();
    const time = performance.now();
    if (time < deadline) return true;
    const expired: TimeoutCause =
      time >= this.chainStartedAt + this.chainTimeoutMs
        ? "chain_hard"
        : time >= this.elapsedFrom + this.runTimeoutMs
          ? "run_hard"
          : cause;
    this.dispose();
    this.onTimeout(expired);
    return false;
  }

  dispose(): void {
    this.disposed = true;
    clearTimeout(this.timer);
    this.timer = undefined;
  }

  private nextTimeout(): { deadline: number; cause: TimeoutCause } {
    const runDeadline = this.elapsedFrom + this.runTimeoutMs;
    const chainDeadline = this.chainStartedAt + this.chainTimeoutMs;
    const hard =
      chainDeadline <= runDeadline
        ? { deadline: chainDeadline, cause: "chain_hard" as const }
        : { deadline: runDeadline, cause: "run_hard" as const };
    return this.idle && this.idle.deadline < hard.deadline ? this.idle : hard;
  }
}
