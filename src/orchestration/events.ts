import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { type FailedRun, type SseEvent, type SseEventName, sseEvents } from "../contracts/index.js";

const KEEPALIVE_MS = 15_000;
const MAX_REPLAY_EVENTS = 2048;
export const eventEpoch = randomUUID();
type RunFailedFrame = Extract<SseEvent, { event: "run.failed" }>;

interface Feed {
  events: SseEvent[];
  completedEvents: number;
  discardedThrough: number;
  listeners: Set<() => void>;
  unsavedFailure?: RunFailedFrame;
}

export class ThreadEvents {
  private readonly feeds = new Map<string, Feed>();

  constructor(private readonly db: DatabaseSync) {}

  cursor(threadId: string): number {
    const unsaved = this.unsavedFailure(threadId);
    if (unsaved) return unsaved.id;
    const dbCursor = Number(
      this.db
        .prepare("SELECT COALESCE(MAX(seq), 0) AS seq FROM thread_events WHERE thread_id = ?")
        .get(threadId)?.seq,
    );
    const lastFeedId = this.feeds.get(threadId)?.events.at(-1)?.id ?? 0;
    return Math.max(dbCursor, lastFeedId);
  }

  accepts(threadId: string, epoch: string | undefined, cursor: number): boolean {
    const feed = this.feeds.get(threadId);
    const highWater = this.cursor(threadId);
    if (cursor === 0 && (epoch === undefined || epoch === eventEpoch)) return true;
    return (
      epoch === eventEpoch && cursor <= highWater && cursor >= (feed?.discardedThrough ?? highWater)
    );
  }

  unsavedFailure(threadId: string): RunFailedFrame | undefined {
    return this.feeds.get(threadId)?.unsavedFailure;
  }

  // Only used after both terminal transactions fail. The admitted Run already has a feed.
  publishUnsavedFailure(threadId: string, run: FailedRun): RunFailedFrame {
    const feed = this.feed(threadId);
    const last = feed.events.at(-1);
    if (!last) throw new Error("Admitted Run has no published event");
    const frame: RunFailedFrame = {
      id: this.cursor(threadId) + 1,
      event: "run.failed",
      data: sseEvents["run.failed"].parse(run),
    };
    feed.unsavedFailure = frame;
    this.publish(threadId, frame);
    return frame;
  }

  // Record the high-water mark with the mutation. Only the latest envelope survives on disk;
  // subscribers never read it. After a restart the snapshot is the recovery authority.
  record(
    threadId: string,
    event: Exclude<SseEventName, "run.tool_started" | "run.tool_finished">,
    data: SseEvent["data"],
  ): SseEvent {
    // Establish the in-memory replay floor before the durable high-water mark moves.
    // This keeps a cursor taken just before admission valid for the newly recorded frame.
    this.feed(threadId);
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

  publishEphemeral(
    threadId: string,
    event: "run.tool_started" | "run.tool_finished",
    data: Extract<SseEvent, { event: typeof event }>["data"],
  ): void {
    const frame = {
      id: this.cursor(threadId) + 1,
      event,
      data: sseEvents[event].parse(data),
    } as SseEvent;
    this.publish(threadId, frame);
  }

  publish(threadId: string, event: SseEvent): void {
    const feed = this.feed(threadId);
    feed.events.push(event);
    if (event.event === "run.failed" || (event.event === "run.completed" && !event.data.nextRun)) {
      // Keep the active chain and latest terminal chain: a chain may finish between
      // reading a snapshot (or receiving 202) and subscribing. If the cursor is
      // older than this window, close the stream so the client can resnapshot.
      const previousTerminal = feed.events[feed.completedEvents - 1];
      if (previousTerminal) {
        feed.discardedThrough = previousTerminal.id;
        feed.events = feed.events.slice(feed.completedEvents);
      }
      feed.completedEvents = feed.events.length;
    }
    const excess = feed.events.length - MAX_REPLAY_EVENTS;
    if (excess > 0) {
      feed.discardedThrough = feed.events[excess - 1]?.id ?? feed.discardedThrough;
      feed.events.splice(0, excess);
      feed.completedEvents = Math.max(0, feed.completedEvents - excess);
    }
    for (const wake of feed.listeners) wake();
  }

  // Adapted from Rakazo contributors, elie222/rakazo @ 903a9e3,
  // packages/db/src/threads/event-stream.ts (Apache-2.0).
  // Changes: single-process feed and abortable waits; no database replay or external fanout.
  async *follow(threadId: string, cursor: number, signal: AbortSignal) {
    const feed = this.feed(threadId);
    // Cursor zero means a fresh subscription, not a request to replay events that
    // predate this in-memory process/window. Start at its retained floor.
    if (cursor === 0) cursor = feed.discardedThrough;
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
      const highWater = Number(
        this.db
          .prepare("SELECT COALESCE(MAX(seq), 0) AS seq FROM thread_events WHERE thread_id = ?")
          .get(threadId)?.seq,
      );
      feed = { events: [], completedEvents: 0, discardedThrough: highWater, listeners: new Set() };
      this.feeds.set(threadId, feed);
    }
    return feed;
  }
}
