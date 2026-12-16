export interface FifoTestLockOptions {
  readonly lockDir?: string;
  readonly heartbeatIntervalMs?: number;
  readonly staleTimeoutMs?: number;
  readonly pollIntervalMs?: number;
  readonly maxWaitMs?: number;
  readonly pid?: number;
  readonly isPidAlive?: (pid: number) => boolean;
  readonly sleepFn?: (ms: number) => Promise<void>;
}

export function isProcessAlive(pid: number): boolean;

export function withFullTestLock<T>(
  label: string,
  fn: () => Promise<T> | T,
  options?: FifoTestLockOptions,
): Promise<T>;
