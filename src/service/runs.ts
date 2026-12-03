import { randomUUID } from "node:crypto";
import type { DatabaseSync, SQLOutputValue } from "node:sqlite";
import {
  type BotId,
  type BotOrder,
  botMessageSchema,
  botOrderSchema,
  type Message,
  mentionErrorSchema,
  messageSchema,
  type PageChange,
  pageChangeSchema,
  RUN_TIMEOUT_MS,
  type RunFailure,
  type RunningRun,
  runSchema,
  type SseEvent,
  type SubmitRun,
  type SubmittedRun,
  type ThreadSnapshot,
  threadSchema,
  userMessageSchema,
} from "../contracts.js";
import { ThreadEvents } from "./events.js";
import { checkPageChange, commitPage, readPage } from "./pages.js";
import type { Relay, RelayTurn } from "./relay.js";
import { decodeText, encodeText } from "./storage-text.js";

type Row = Record<string, SQLOutputValue>;
type SubmitResult =
  | { status: 200 | 202; receipt: SubmittedRun }
  | { status: 404; code: "run_not_found" }
  | { status: 409; code: "thread_busy" | "submission_conflict" | "run_not_failed" }
  | { status: 422; code: ReturnType<typeof mentionErrorSchema.parse> };

interface ActiveRun {
  run: RunningRun;
  controller: AbortController;
  elapsedFrom: number;
  timer: NodeJS.Timeout;
  finishing: boolean;
  committed: number;
  draft: string | null;
  pageChange?: PageChange;
}

const DEFAULT_THREAD = "default";
const TERMINAL_WRITE_RETRY_MS = 1_000;
const now = () => new Date().toISOString();
const messageColumns = "id, text, created_at, bot_id, run_id";

function messageFromRow(row: Row): Message {
  const common = {
    id: row.id,
    text: decodeText(row.text),
    createdAt: row.created_at,
  };
  return messageSchema.parse(
    row.bot_id === null
      ? { ...common, author: "user" }
      : { ...common, author: "bot", botId: row.bot_id, runId: row.run_id },
  );
}

function runFromRow(row: Row) {
  const common = {
    id: row.id,
    inputMessageId: row.input_message_id,
    startedAt: row.started_at,
    status: row.status,
    botIds: row.second_bot_id === null ? [row.first_bot_id] : [row.first_bot_id, row.second_bot_id],
  };
  return runSchema.parse(
    row.status === "running"
      ? { ...common, activeBotId: row.active_bot_id }
      : {
          ...common,
          endedAt: row.ended_at,
          ...(row.status === "failed" && { reason: row.failure_code }),
        },
  );
}

export class RunService {
  readonly defaultThreadId = DEFAULT_THREAD;
  readonly events: ThreadEvents;
  private readonly active = new Map<string, ActiveRun>();
  private stopped = false;

  constructor(
    private readonly db: DatabaseSync,
    private readonly relay: Relay,
  ) {
    this.events = new ThreadEvents(db);
    db.prepare("INSERT INTO threads (id, created_at) VALUES (?, ?) ON CONFLICT(id) DO NOTHING").run(
      DEFAULT_THREAD,
      now(),
    );
    // On process restart, unfinished Runs cannot resume execution. Committed replies stay.
    for (const row of db.prepare("SELECT * FROM runs WHERE status = 'running'").all()) {
      const run = runFromRow(row);
      if (run.status === "running") this.finish(String(row.thread_id), run, "interrupted");
    }
  }

  hasThread(threadId: string): boolean {
    return Boolean(this.db.prepare("SELECT 1 FROM threads WHERE id = ?").get(threadId));
  }

  snapshot(threadId: string): ThreadSnapshot | null {
    return this.transaction(() => {
      const row = this.db
        .prepare("SELECT id, created_at AS createdAt FROM threads WHERE id = ?")
        .get(threadId);
      if (!row) return null;
      const latest = this.db
        .prepare("SELECT * FROM runs WHERE thread_id = ? ORDER BY rowid DESC LIMIT 1")
        .get(threadId);
      const active = this.active.get(threadId);
      const drafts =
        active?.run.activeBotId && active.draft !== null
          ? [{ runId: active.run.id, botId: active.run.activeBotId, text: active.draft }]
          : [];
      return {
        thread: threadSchema.parse({ ...row }),
        messages: this.messages(threadId),
        latestRun: latest ? runFromRow(latest) : null,
        page: readPage(this.db, threadId),
        eventCursor: this.events.cursor(threadId),
        drafts,
      };
    }, "BEGIN");
  }

  submit(threadId: string, submission: SubmitRun): SubmitResult {
    let accepted: SseEvent | undefined;
    const result = this.transaction<SubmitResult>(() => {
      const existing = this.db
        .prepare("SELECT * FROM runs WHERE thread_id = ? AND submission_id = ?")
        .get(threadId, encodeText(submission.submissionId));
      if (existing) {
        const input = this.input(threadId, existing.input_message_id);
        const identical =
          "text" in submission
            ? existing.retry_run_id === null && submission.text === input.text
            : submission.retryRunId === existing.retry_run_id;
        return identical
          ? { status: 200, receipt: { run: runFromRow(existing), input } }
          : { status: 409, code: "submission_conflict" };
      }
      // BEGIN IMMEDIATE serializes admission; the partial unique index enforces the invariant.
      if (
        this.db
          .prepare("SELECT 1 FROM runs WHERE thread_id = ? AND status = 'running'")
          .get(threadId)
      ) {
        return { status: 409, code: "thread_busy" };
      }
      const startedAt = now();
      let botIds: BotOrder;
      let input: SubmittedRun["input"];
      let retryRunId: string | null = null;
      if ("retryRunId" in submission) {
        const prior = this.db
          .prepare("SELECT * FROM runs WHERE thread_id = ? AND id = ?")
          .get(threadId, submission.retryRunId);
        if (!prior) return { status: 404, code: "run_not_found" };
        const run = runFromRow(prior);
        if (run.status !== "failed") return { status: 409, code: "run_not_failed" };
        retryRunId = run.id;
        botIds = run.botIds;
        input = this.input(threadId, run.inputMessageId);
      } else {
        const target = this.relay.resolveBotOrder(submission.text);
        if (typeof target === "string")
          return { status: 422, code: mentionErrorSchema.parse(target) };
        botIds = botOrderSchema.parse(target);
        input = { author: "user", id: randomUUID(), createdAt: startedAt, text: submission.text };
        this.insertMessage(threadId, input);
      }
      const run: RunningRun = {
        id: randomUUID(),
        inputMessageId: input.id,
        botIds,
        status: "running",
        activeBotId: null,
        startedAt,
      };
      this.db
        .prepare(`
        INSERT INTO runs (thread_id, id, submission_id, input_message_id, retry_run_id,
          first_bot_id, second_bot_id, status, started_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, 'running', ?)
      `)
        .run(
          threadId,
          run.id,
          encodeText(submission.submissionId),
          input.id,
          retryRunId,
          botIds[0],
          botIds[1] ?? null,
          startedAt,
        );
      accepted = this.events.record(threadId, "run.accepted", { run, input });
      return { status: 202, receipt: { run, input } };
    });
    if (accepted && result.status === 202 && result.receipt.run.status === "running") {
      this.events.publish(threadId, accepted);
      this.launch(threadId, result.receipt.run);
    }
    return result;
  }

  stop(): void {
    this.stopped = true;
    for (const [threadId, active] of this.active) {
      if (active.finishing) clearTimeout(active.timer);
      else this.finishActive(threadId, active, "interrupted");
    }
    this.active.clear();
  }

  private launch(threadId: string, run: RunningRun): void {
    const active: ActiveRun = {
      run,
      controller: new AbortController(),
      elapsedFrom: performance.now(),
      finishing: false,
      committed: 0,
      draft: null,
      timer: setTimeout(() => this.finishActive(threadId, active, "timeout"), RUN_TIMEOUT_MS),
    };
    active.timer.unref();
    this.active.set(threadId, active);
    // Submission commits and returns independently of the executor and of all subscribers.
    setImmediate(() => void this.execute(threadId, active));
  }

  private async execute(threadId: string, active: ActiveRun): Promise<void> {
    if (!this.isLive(threadId, active)) return;
    let failure: RunFailure | undefined;
    try {
      failure = await this.relay.execute({
        run: structuredClone(active.run),
        messages: this.messages(threadId),
        page: readPage(this.db, threadId),
        signal: active.controller.signal,
        startBot: (botId) => this.startBot(threadId, active, botId),
      });
    } catch {
      failure = "model_error";
    }
    if (!this.isLive(threadId, active)) return;
    if (!failure && active.committed !== active.run.botIds.length) failure = "internal_error";
    this.finishActive(threadId, active, failure);
  }

  private isLive(threadId: string, active: ActiveRun): boolean {
    if (active.finishing || this.active.get(threadId) !== active) return false;
    if (performance.now() - active.elapsedFrom < RUN_TIMEOUT_MS) return true;
    this.finishActive(threadId, active, "timeout");
    return false;
  }

  private startBot(threadId: string, active: ActiveRun, botId: BotId): RelayTurn {
    const { run } = active;
    if (
      !this.isLive(threadId, active) ||
      active.draft !== null ||
      run.botIds[active.committed] !== botId
    ) {
      throw new Error("Run cannot start this Bot turn");
    }
    const event = this.transaction(() => {
      this.db
        .prepare("UPDATE runs SET active_bot_id = ? WHERE thread_id = ? AND id = ?")
        .run(botId, threadId, run.id);
      return this.events.record(threadId, "run.bot_started", { runId: run.id, botId });
    });
    run.activeBotId = botId;
    active.draft = "";
    this.events.publish(threadId, event);
    const isTurn = () =>
      this.isLive(threadId, active) && run.activeBotId === botId && active.draft !== null;
    return {
      appendText: (text) => {
        if (!isTurn()) return;
        const draft = active.draft + text;
        const frame = this.transaction(() =>
          this.events.record(threadId, "run.text_delta", { runId: run.id, botId, text }),
        );
        active.draft = draft;
        this.events.publish(threadId, frame);
      },
      commitMessage: () => {
        if (!isTurn()) return;
        const message = botMessageSchema.parse({
          author: "bot",
          id: randomUUID(),
          botId,
          runId: run.id,
          text: active.draft,
          createdAt: now(),
        });
        const frame = this.transaction(() => {
          this.insertMessage(threadId, message);
          this.db
            .prepare("UPDATE runs SET active_bot_id = NULL WHERE thread_id = ? AND id = ?")
            .run(threadId, run.id);
          return this.events.record(threadId, "message.committed", message);
        });
        active.committed += 1;
        active.draft = null;
        run.activeBotId = null;
        this.events.publish(threadId, frame);
      },
      writePage: (change) => {
        if (botId !== "briefing-analyst") return { accepted: false, code: "forbidden" };
        if (!isTurn()) return { accepted: false, code: "inactive_run" };
        if (active.pageChange) return { accepted: false, code: "change_already_staged" };
        const proposed = pageChangeSchema.parse(change);
        const result = checkPageChange(readPage(this.db, threadId), proposed);
        if (result.accepted) active.pageChange = proposed;
        return result;
      },
    };
  }

  private finishActive(threadId: string, active: ActiveRun, failure?: RunFailure): void {
    clearTimeout(active.timer);
    active.finishing = true;
    const persist = (reason: RunFailure | undefined, retrying: boolean) => {
      try {
        this.finish(threadId, active.run, reason, active.pageChange);
        this.active.delete(threadId);
      } catch {
        if (!retrying) console.error("Unable to persist Run terminal state");
        reason ??= "internal_error";
        // Keep the durable Run busy until SQLite accepts the terminal write. Only
        // this write is retried; model work and staged Page changes are never retried.
        if (!this.stopped) {
          active.timer = setTimeout(() => persist(reason, true), TERMINAL_WRITE_RETRY_MS);
          active.timer.unref();
        }
      }
      if (reason) {
        active.controller.abort(
          reason === "timeout" ? new DOMException("Run timed out", "TimeoutError") : undefined,
        );
      }
    };
    persist(failure, false);
  }

  private finish(
    threadId: string,
    run: RunningRun,
    failure?: RunFailure,
    change?: PageChange,
  ): void {
    const frame = this.transaction(() => {
      const endedAt = now();
      const row = this.db
        .prepare(`
        UPDATE runs SET status = ?, active_bot_id = NULL, ended_at = ?, failure_code = ?
        WHERE thread_id = ? AND id = ? AND status = 'running' RETURNING *
      `)
        .get(failure ? "failed" : "completed", endedAt, failure ?? null, threadId, run.id);
      if (!row) return null;
      const ended = runFromRow(row);
      if (ended.status === "running") throw new Error("Run did not transition to a terminal state");
      return ended.status === "completed"
        ? this.events.record(threadId, "run.completed", {
            run: ended,
            page: change ? commitPage(this.db, threadId, run.id, endedAt, change) : null,
          })
        : this.events.record(threadId, "run.failed", ended);
    });
    if (frame) this.events.publish(threadId, frame);
  }

  private input(threadId: string, inputId: SQLOutputValue | undefined) {
    const row = this.db
      .prepare(`SELECT ${messageColumns} FROM messages WHERE thread_id = ? AND id = ?`)
      .get(threadId, String(inputId));
    if (!row) throw new Error("Run input is missing");
    return userMessageSchema.parse(messageFromRow(row));
  }

  private messages(threadId: string): Message[] {
    return this.db
      .prepare(`SELECT ${messageColumns} FROM messages WHERE thread_id = ? ORDER BY position`)
      .all(threadId)
      .map(messageFromRow);
  }

  private insertMessage(threadId: string, message: Message): void {
    this.db
      .prepare(`
      INSERT INTO messages (thread_id, id, position, text, created_at, bot_id, run_id)
      VALUES (?, ?, (SELECT COALESCE(MAX(position), 0) + 1 FROM messages WHERE thread_id = ?), ?, ?, ?, ?)
    `)
      .run(
        threadId,
        message.id,
        threadId,
        encodeText(message.text),
        message.createdAt,
        message.author === "bot" ? message.botId : null,
        message.author === "bot" ? message.runId : null,
      );
  }

  private transaction<T>(operation: () => T, begin = "BEGIN IMMEDIATE"): T {
    this.db.exec(begin);
    try {
      const value = operation();
      this.db.exec("COMMIT");
      return value;
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }
}
