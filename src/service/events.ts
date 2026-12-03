import type { DatabaseSync } from "node:sqlite";
import { type SseEvent, type SseEventName, sseEvents } from "../contracts.js";

const KEEPALIVE_MS = 15_000;

interface Feed {
  events: SseEvent[];
  completedEvents: number;
  discardedThrough: number;
  listeners: Set<() => void>;
}

export class ThreadEvents {
  private readonly feeds = new Map<string, Feed>();

  constructor(private readonly db: DatabaseSync) {}

  cursor(threadId: string): number {
    return Number(
      this.db
        .prepare("SELECT COALESCE(MAX(seq), 0) AS seq FROM thread_events WHERE thread_id = ?")
        .get(threadId)?.seq,
    );
  }

  // Record the high-water mark with the mutation. Only the latest envelope survives on disk;
  // subscribers never read it. After a restart the snapshot is the recovery authority.
  record(threadId: string, event: SseEventName, data: SseEvent["data"]): SseEvent {
    const frame = {
      id: this.cursor(threadId) + 1,
      event,
      data: sseEvents[event].parse(data),
    } as SseEvent;
    const payload = JSON.stringify(frame.data);
    const updated = this.db
      .prepare(
        "UPDATE thread_events SET seq = ?, event_name = ?, payload_json = ? WHERE thread_id = ?",
      )
      .run(frame.id, event, payload, threadId);
    if (!updated.changes) {
      this.db
        .prepare(
          "INSERT INTO thread_events (thread_id, seq, event_name, payload_json) VALUES (?, ?, ?, ?)",
        )
        .run(threadId, frame.id, event, payload);
    }
    return frame;
  }

  publish(threadId: string, event: SseEvent): void {
    const feed = this.feed(threadId);
    feed.events.push(event);
    if (event.event === "run.completed" || event.event === "run.failed") {
      // Keep the active Run and one terminal Run per thread: a Run can finish
      // between reading a snapshot (or receiving 202) and opening its stream.
      const previousTerminal = feed.events[feed.completedEvents - 1];
      if (previousTerminal) {
        feed.discardedThrough = previousTerminal.id;
        feed.events = feed.events.slice(feed.completedEvents);
      }
      feed.completedEvents = feed.events.length;
    }
    for (const wake of feed.listeners) wake();
  }

  // Adapted from Rakazo contributors, elie222/rakazo @ 903a9e3,
  // packages/db/src/threads/event-stream.ts (Apache-2.0).
  // Changes: single-process feed and abortable waits; no database replay or external fanout.
  async *follow(threadId: string, cursor: number, signal: AbortSignal) {
    const feed = this.feed(threadId);
    // If a subscriber falls behind the retained window, end the connection so it
    // can resume from a fresh snapshot instead of silently skipping any frames.
    while (!signal.aborted && cursor >= feed.discardedThrough) {
      const first = feed.events[0];
      const next = first ? feed.events[Math.max(0, cursor - first.id + 1)] : undefined;
      if (next) {
        cursor = next.id;
        yield next;
        continue;
      }
      // Inspect the feed and register the waiter in the same synchronous turn, eliminating
      // the gap between catching up and subscribing.
      const changed = await new Promise<boolean>((resolve) => {
        const wake = () => finish(true);
        const abort = () => finish(false);
        const timer = setTimeout(abort, KEEPALIVE_MS);
        const finish = (eventArrived: boolean) => {
          clearTimeout(timer);
          feed.listeners.delete(wake);
          signal.removeEventListener("abort", abort);
          resolve(eventArrived);
        };
        feed.listeners.add(wake);
        signal.addEventListener("abort", abort, { once: true });
      });
      if (!changed && !signal.aborted) yield null;
    }
  }

  private feed(threadId: string): Feed {
    let feed = this.feeds.get(threadId);
    if (!feed) {
      feed = { events: [], completedEvents: 0, discardedThrough: 0, listeners: new Set() };
      this.feeds.set(threadId, feed);
    }
    return feed;
  }
}
