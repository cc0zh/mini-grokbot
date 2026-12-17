interface AbortSignal {
  readonly aborted: boolean;
  readonly reason: unknown;
  onabort: ((this: AbortSignal, ev: unknown) => unknown) | null;
  throwIfAborted(): void;
  addEventListener(type: string, listener: (...args: unknown[]) => void, options?: unknown): void;
  removeEventListener(
    type: string,
    listener: (...args: unknown[]) => void,
    options?: unknown,
  ): void;
  dispatchEvent(event: unknown): boolean;
}
