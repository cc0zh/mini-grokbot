import { randomUUID } from "node:crypto";
import {
  type DeskSseDataMap,
  type DeskSseEvent,
  type DeskSseEventName,
  type DeskUpdateReason,
  parseDeskSsePayload,
} from "../../shared/session-protocol.js";
import { startUnrefTimer } from "./timers.js";

const KEEPALIVE_MS = 15_000;
const MAX_BUFFER = 4_096;

export class EventCursorResetError extends Error {
  readonly code = "event_cursor_reset" as const;
  constructor(message = "Event stream cursor was evicted from buffer") {
    super(message);
    this.name = "EventCursorResetError";
  }
}

export class DeskEventBus {
  readonly eventEpoch = randomUUID();
  private seq = 0;
  private floor = 0;
  private readonly buffer: DeskSseEvent[] = [];
  private readonly listeners = new Set<() => void>();
  private readonly subscribers = new Set<(event: DeskSseEvent) => void>();

  subscribe(listener: (event: DeskSseEvent) => void): () => void {
    this.subscribers.add(listener);
    return () => {
      this.subscribers.delete(listener);
    };
  }

  readonly emitUpdate = (
    reason: DeskUpdateReason,
    refs: {
      topicId?: string | null;
      threadId?: string | null;
      workerSessionId?: string | null;
      attentionItemId?: string | null;
    } = {},
  ): void => {
    this.publish("desk.updated", {
      reason,
      topicId: refs.topicId ?? null,
      threadId: refs.threadId ?? null,
      workerSessionId: refs.workerSessionId ?? null,
      attentionItemId: refs.attentionItemId ?? null,
    });
  };

  cursor(): number {
    return this.seq;
  }

  floorCursor(): number {
    return this.floor;
  }

  accepts(epoch: string | undefined, cursor: number): boolean {
    if (epoch === undefined) return true;
    return epoch === this.eventEpoch && cursor <= this.seq && cursor >= this.floor;
  }

  publish<Name extends DeskSseEventName>(event: Name, data: DeskSseDataMap[Name]): DeskSseEvent {
    const frame = { ...parseDeskSsePayload(event, data), id: ++this.seq };
    this.buffer.push(frame);
    if (this.buffer.length > MAX_BUFFER) {
      const removed = this.buffer.splice(0, this.buffer.length - MAX_BUFFER);
      this.floor = removed.at(-1)?.id ?? this.floor;
    }
    for (const listener of this.subscribers) listener(frame);
    for (const wake of this.listeners) wake();
    return frame;
  }

  async *follow(
    cursor: number,
    signal: AbortSignal,
    options?: { strictCursor?: boolean },
  ): AsyncGenerator<DeskSseEvent | null, void, void> {
    const strict = Boolean(options?.strictCursor);
    if (strict && cursor < this.floor) {
      throw new EventCursorResetError();
    }
    let current = strict ? cursor : Math.max(cursor, this.floor);
    while (!signal.aborted) {
      if (this.floor > current) {
        throw new EventCursorResetError();
      }
      const next = this.buffer.find((item) => item.id > current);
      if (next) {
        current = next.id;
        yield next;
        continue;
      }
      const changed = await new Promise<boolean>((resolve) => {
        const wake = () => finish(true);
        const abort = () => finish(false);
        const timer = startUnrefTimer(abort, KEEPALIVE_MS);
        const finish = (arrived: boolean) => {
          timer.clear();
          this.listeners.delete(wake);
          signal.removeEventListener("abort", abort);
          resolve(arrived);
        };
        this.listeners.add(wake);
        signal.addEventListener("abort", abort, { once: true });
      });
      if (!changed && !signal.aborted) yield null;
    }
  }
}
