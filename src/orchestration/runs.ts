import { randomUUID } from "node:crypto";
import type { DatabaseSync, SQLOutputValue } from "node:sqlite";
import {
  type BotId,
  type BotOrder,
  botMessageSchema,
  botNameKey,
  botOrderSchema,
  botSchema,
  DEFAULT_BOT_TOOLS,
  type FailedRun,
  MAX_BOT_MEMORY_BYTES,
  MAX_BOT_TURNS_PER_CHAIN,
  MAX_HANDOFF_HOPS,
  type Message,
  mentionErrorSchema,
  messageSchema,
  pageChangeSchema,
  type RunFailure,
  type RunningRun,
  runSchema,
  type SseEvent,
  type SteeredRun,
  type SteerRun,
  type SubmitRun,
  type SubmittedRun,
  type ThreadBot,
  type ThreadSnapshot,
  threadSchema,
  userMessageSchema,
  type Workspace,
} from "../contracts/index.js";
import { PRESETS } from "../presets/index.js";
import { checkPageChange, commitPage, readPage } from "../state/pages.js";
import { decodeText, encodeText } from "../state/storage-text.js";
import { eventEpoch, ThreadEvents } from "./events.js";
import type { PendingSteer, Relay, RelayTurn, RunRoster } from "./relay.js";
import { RunEffects } from "./run-effects.js";
import { RunWatchdog, type TimeoutCause } from "./run-watchdog.js";

type Row = Record<string, SQLOutputValue>;
type SubmitResult =
  | { status: 200 | 202; receipt: SubmittedRun }
  | { status: 404; code: "run_not_found" }
  | {
      status: 409;
      code:
        | "thread_busy"
        | "submission_conflict"
        | "run_not_failed"
        | "run_not_retryable"
        | "bot_unavailable"
        | "legacy_run_requires_resubmit";
    }
  | { status: 422; code: ReturnType<typeof mentionErrorSchema.parse> }
  | { status: 500; code: "internal_error" };
type CancelResult =
  | { run: FailedRun }
  | { status: 404; code: "run_not_found" }
  | { status: 409; code: "run_not_running" };
type SteerResult =
  | { status: 200; receipt: SteeredRun }
  | { status: 404; code: "run_not_found" }
  | { status: 409; code: "run_not_running" | "submission_conflict" };

interface ActiveRun {
  run: RunningRun;
  roster: RunRoster;
  controller: AbortController;
  elapsedFrom: number;
  chainStartedAt: number;
  watchdog: RunWatchdog;
  effects: RunEffects;
  replyReady: boolean;
  draft: string | null;
  steerHandler?: ((text: string) => boolean) | undefined;
}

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

function runFromRow(db: DatabaseSync, row: Row) {
  const common = {
    id: row.id,
    inputMessageId: row.input_message_id,
    startedAt: row.started_at,
    handoffChainId: row.handoff_chain_id,
    hop: Number(row.hop),
    ...(row.handoff_note !== null && row.handoff_note !== undefined
      ? { handoffNote: decodeText(row.handoff_note) }
      : {}),
    status: row.status,
    botIds: db
      .prepare("SELECT bot_id FROM run_bots WHERE thread_id = ? AND run_id = ? ORDER BY position")
      .all(String(row.thread_id), String(row.id))
      .map(({ bot_id }) => bot_id),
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
  readonly events: ThreadEvents;
  private readonly active = new Map<string, ActiveRun>();
  private readonly pendingSteers = new Map<string, PendingSteer[]>();
  private readonly steerReceipts = new Map<
    string,
    Map<string, Map<string, { text: string; receipt: SteeredRun }>>
  >();

  constructor(
    private readonly db: DatabaseSync,
    private readonly relay: Relay,
  ) {
    this.events = new ThreadEvents(db);
    this.transaction(() => {
      if (db.prepare("SELECT 1 FROM threads LIMIT 1").get()) return;
      const createdAt = now();
      const insertThread = db.prepare(
        "INSERT INTO threads (id, name, created_at) VALUES (?, ?, ?)",
      );
      const insertBot = db.prepare(`
        INSERT INTO bots (id, name, name_key, color, role_summary, instructions, allowed_tools, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(id) DO NOTHING
      `);
      const insertMember = db.prepare(
        "INSERT INTO thread_bots (thread_id, bot_id, position) VALUES (?, ?, ?)",
      );
      for (const preset of PRESETS) {
        insertThread.run(preset.id, preset.name, createdAt);
        for (const [position, data] of preset.bots.entries()) {
          const bot = botSchema.parse(data);
          insertBot.run(
            bot.id,
            bot.name,
            botNameKey(bot.name),
            bot.color,
            bot.roleSummary,
            bot.instructions,
            JSON.stringify(bot.allowedTools),
            createdAt,
          );
          insertMember.run(preset.id, bot.id, position);
        }
      }
    });
    // On process restart, unfinished Runs cannot resume execution. Committed replies stay.
    for (const row of db.prepare("SELECT * FROM runs WHERE status = 'running'").all()) {
      const run = runFromRow(db, row);
      if (run.status === "running") this.finishOrphan(String(row.thread_id), run);
    }
  }

  hasThread(threadId: string): boolean {
    return Boolean(this.db.prepare("SELECT 1 FROM threads WHERE id = ?").get(threadId));
  }

  workspace(): Workspace {
    return this.transaction(() => {
      const groups = this.db
        .prepare("SELECT id, name FROM threads ORDER BY rowid")
        .all()
        .map((row) => ({
          id: String(row.id),
          name: String(row.name),
          botIds: this.memberIds(String(row.id)),
        }));
      const bots = this.db
        .prepare(
          "SELECT id, name, color, role_summary AS roleSummary, instructions, allowed_tools AS allowedTools FROM bots WHERE deleted_at IS NULL ORDER BY rowid",
        )
        .all()
        .map((row) =>
          botSchema.parse({
            ...row,
            allowedTools: JSON.parse(String(row.allowedTools ?? JSON.stringify(DEFAULT_BOT_TOOLS))),
          }),
        );
      return { groups, bots };
    }, "BEGIN");
  }

  bots(threadId: string): ThreadBot[] {
    return this.db
      .prepare(`
        SELECT b.id, b.name, b.color, b.role_summary AS roleSummary, b.instructions, b.allowed_tools AS allowedTools, b.deleted_at FROM bots b
        LEFT JOIN thread_bots m ON m.bot_id = b.id AND m.thread_id = ? AND b.deleted_at IS NULL
        WHERE m.bot_id IS NOT NULL OR b.id IN (SELECT bot_id FROM messages WHERE thread_id = ?)
        ORDER BY m.position NULLS LAST, b.rowid
      `)
      .all(threadId, threadId)
      .map(({ deleted_at, allowedTools, ...row }) => ({
        ...botSchema.parse({
          ...row,
          allowedTools: JSON.parse(String(allowedTools ?? JSON.stringify(DEFAULT_BOT_TOOLS))),
        }),
        ...(deleted_at !== null && { removed: true as const }),
      }));
  }

  private memberIds(threadId: string): BotId[] {
    return this.db
      .prepare(`
        SELECT m.bot_id FROM thread_bots m JOIN bots b ON b.id = m.bot_id
        WHERE m.thread_id = ? AND b.deleted_at IS NULL ORDER BY m.position
      `)
      .all(threadId)
      .map(({ bot_id }) => String(bot_id));
  }

  snapshot(threadId: string): ThreadSnapshot | null {
    return this.transaction(() => {
      const row = this.db
        .prepare("SELECT id, name, created_at AS createdAt FROM threads WHERE id = ?")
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
        thread: threadSchema.parse({ id: row.id, createdAt: row.createdAt }),
        name: String(row.name),
        memberIds: this.memberIds(threadId),
        bots: this.bots(threadId),
        messages: this.messages(threadId),
        latestRun:
          this.events.unsavedFailure(threadId)?.data ??
          (latest ? runFromRow(this.db, latest) : null),
        page: readPage(this.db, threadId),
        eventCursor: this.events.cursor(threadId),
        eventEpoch,
        drafts,
      };
    }, "BEGIN");
  }

  submit(threadId: string, submission: SubmitRun): SubmitResult {
    const unsaved = this.events.unsavedFailure(threadId)?.data;
    if (unsaved) {
      // The old Run still owns the SQL running slot. Allow receipt readback but no new work.
      return this.transaction(
        () =>
          this.replaySubmission(threadId, submission, unsaved) ?? {
            status: 500,
            code: "internal_error",
          },
        "BEGIN",
      );
    }
    let accepted: SseEvent | undefined;
    let roster: RunRoster | undefined;
    const elapsedFrom = performance.now();
    const result = this.transaction<SubmitResult>(() => {
      const replay = this.replaySubmission(threadId, submission);
      if (replay) return replay;
      // BEGIN IMMEDIATE serializes admission; the partial unique index enforces the invariant.
      if (
        this.db
          .prepare("SELECT 1 FROM runs WHERE thread_id = ? AND status = 'running'")
          .get(threadId)
      ) {
        return { status: 409, code: "thread_busy" };
      }
      const memberIds = this.memberIds(threadId);
      const bots = this.bots(threadId);
      const botsById = new Map(bots.map((bot) => [bot.id, bot]));
      const members = memberIds.flatMap((id) => {
        const bot = botsById.get(id);
        return bot && !bot.removed ? [bot] : [];
      });
      const startedAt = now();
      let botIds: BotOrder;
      let input: SubmittedRun["input"];
      let retryRunId: string | null = null;
      let handoffNote: string | undefined;
      if ("retryRunId" in submission) {
        const prior = this.db
          .prepare("SELECT * FROM runs WHERE thread_id = ? AND id = ?")
          .get(threadId, submission.retryRunId);
        if (!prior) return { status: 404, code: "run_not_found" };
        const priorRun = runFromRow(this.db, prior);
        if (priorRun.status !== "failed") return { status: 409, code: "run_not_failed" };
        if (priorRun.reason === "model_config") return { status: 409, code: "run_not_retryable" };
        if (priorRun.botIds.length !== 1)
          return { status: 409, code: "legacy_run_requires_resubmit" };
        if (priorRun.botIds.some((botId) => !memberIds.includes(botId)))
          return { status: 409, code: "bot_unavailable" };
        botIds = priorRun.botIds;
        retryRunId = priorRun.id;
        handoffNote = priorRun.handoffNote;
        input = this.input(threadId, priorRun.inputMessageId);
      } else {
        const target = this.relay.resolveBotOrder(submission.text, members);
        if (typeof target === "string")
          return { status: 422, code: mentionErrorSchema.parse(target) };
        botIds = botOrderSchema.parse(target);
        if (botIds.length > 1) return { status: 422, code: "multiple_mentions" };
        if (botIds.some((botId) => !memberIds.includes(botId)))
          return { status: 409, code: "bot_unavailable" };
        input = { author: "user", id: randomUUID(), createdAt: startedAt, text: submission.text };
        this.insertMessage(threadId, input);
      }
      const runId = randomUUID();
      const run: RunningRun = {
        id: runId,
        handoffChainId: runId,
        hop: 0,
        inputMessageId: input.id,
        ...(handoffNote !== undefined ? { handoffNote } : {}),
        botIds,
        status: "running",
        activeBotId: null,
        startedAt,
      };
      this.db
        .prepare(`
        INSERT INTO runs (thread_id, id, submission_id, input_message_id, retry_run_id,
          handoff_chain_id, hop, handoff_note, status, started_at)
        VALUES (?, ?, ?, ?, ?, ?, 0, ?, 'running', ?)
      `)
        .run(
          threadId,
          run.id,
          encodeText(submission.submissionId),
          input.id,
          retryRunId,
          run.handoffChainId,
          handoffNote !== undefined ? encodeText(handoffNote) : null,
          startedAt,
        );
      const insertBot = this.db.prepare(
        "INSERT INTO run_bots (thread_id, run_id, position, bot_id) VALUES (?, ?, ?, ?)",
      );
      for (const [position, botId] of botIds.entries())
        insertBot.run(threadId, run.id, position, botId);
      // The chain holds these values even when Bot profiles are edited. Group membership
      // and candidate deletion stay locked by the SQL running slot until its last hop.
      roster = { bots, memberIds };
      accepted = this.events.record(threadId, "run.accepted", { run, input });
      return { status: 202, receipt: { run, input } };
    });
    if (accepted && roster && result.status === 202 && result.receipt.run.status === "running") {
      this.events.publish(threadId, accepted);
      this.launch(threadId, result.receipt.run, roster, elapsedFrom);
    }
    return result;
  }

  private replaySubmission(
    threadId: string,
    submission: SubmitRun,
    unsaved?: FailedRun,
  ): SubmitResult | undefined {
    const existing = this.db
      .prepare("SELECT * FROM runs WHERE thread_id = ? AND submission_id = ?")
      .get(threadId, encodeText(submission.submissionId));
    if (!existing) return;
    const input = this.input(threadId, existing.input_message_id);
    const identical =
      "text" in submission
        ? existing.retry_run_id === null && submission.text === input.text
        : submission.retryRunId === existing.retry_run_id;
    if (!identical) return { status: 409, code: "submission_conflict" };
    const run = unsaved && unsaved.id === existing.id ? unsaved : runFromRow(this.db, existing);
    return { status: 200, receipt: { run, input } };
  }

  cancel(threadId: string, runId: string): CancelResult {
    const active = this.active.get(threadId);
    if (active?.run.handoffChainId === runId && this.isLive(threadId, active)) {
      const frame = this.finishActive(threadId, active, "interrupted");
      if (frame?.event === "run.failed") return { run: frame.data };
    }
    const exists = this.db
      .prepare("SELECT 1 FROM runs WHERE thread_id = ? AND id = ?")
      .get(threadId, runId);
    return exists
      ? { status: 409, code: "run_not_running" }
      : { status: 404, code: "run_not_found" };
  }

  steer(threadId: string, runId: string, submission: SteerRun): SteerResult {
    const live = this.active.get(threadId);
    if (live) this.isLive(threadId, live);
    const outcome = this.transaction<
      | { status: 200; receipt: SteeredRun; frame?: SseEvent; active?: ActiveRun }
      | { status: 404; code: "run_not_found" }
      | { status: 409; code: "run_not_running" | "submission_conflict" }
    >(() => {
      const row = this.db
        .prepare("SELECT handoff_chain_id FROM runs WHERE thread_id = ? AND id = ?")
        .get(threadId, runId);
      if (!row) return { status: 404, code: "run_not_found" };
      const targetChainId = String(row.handoff_chain_id);
      const threadChains = this.steerReceipts.get(threadId);
      if (threadChains) {
        for (const [chainId, receipts] of threadChains) {
          const prior = receipts.get(submission.submissionId);
          if (prior) {
            return chainId === targetChainId && prior.text === submission.text
              ? { status: 200, receipt: prior.receipt }
              : { status: 409, code: "submission_conflict" };
          }
        }
      }
      const active = this.active.get(threadId);
      if (!active || active.run.handoffChainId !== targetChainId) {
        return { status: 409, code: "run_not_running" };
      }
      if (active.replyReady && !active.effects.hasHandoff()) {
        return { status: 409, code: "run_not_running" };
      }
      const running = this.db
        .prepare("SELECT status FROM runs WHERE thread_id = ? AND id = ?")
        .get(threadId, active.run.id);
      if (running?.status !== "running") return { status: 409, code: "run_not_running" };
      const message = userMessageSchema.parse({
        author: "user",
        id: randomUUID(),
        text: submission.text,
        createdAt: now(),
      });
      this.insertMessage(threadId, message);
      const frame = this.events.record(threadId, "message.committed", message);
      const receipt: SteeredRun = { run: structuredClone(active.run), message };
      return { status: 200, receipt, frame, active };
    });
    if (outcome.status === 200 && outcome.frame && outcome.active) {
      this.rememberSteerReceipt(
        threadId,
        outcome.receipt.run.handoffChainId,
        submission.submissionId,
        submission.text,
        outcome.receipt,
      );
      this.events.publish(threadId, outcome.frame);
      const { message } = outcome.receipt;
      const delivered = outcome.active.steerHandler?.(message.text) ?? false;
      if (!delivered) {
        const queue = this.pendingSteers.get(outcome.active.run.handoffChainId) ?? [];
        queue.push({ id: message.id, text: message.text });
        this.pendingSteers.set(outcome.active.run.handoffChainId, queue);
      }
      return { status: 200, receipt: outcome.receipt };
    }
    return outcome.status === 200 ? { status: 200, receipt: outcome.receipt } : outcome;
  }

  private rememberSteerReceipt(
    threadId: string,
    chainId: string,
    submissionId: string,
    text: string,
    receipt: SteeredRun,
  ): void {
    let threadChains = this.steerReceipts.get(threadId);
    if (!threadChains) {
      threadChains = new Map();
      this.steerReceipts.set(threadId, threadChains);
    }
    let chainReceipts = threadChains.get(chainId);
    if (!chainReceipts) {
      chainReceipts = new Map();
      threadChains.set(chainId, chainReceipts);
    }
    chainReceipts.set(submissionId, { text, receipt });
  }

  private takePendingSteers(chainId: string): PendingSteer[] {
    const queued = this.pendingSteers.get(chainId);
    if (!queued) return [];
    this.pendingSteers.delete(chainId);
    return queued;
  }

  stop(): void {
    for (const [threadId, active] of this.active) {
      if (this.isLive(threadId, active)) this.finishActive(threadId, active, "interrupted");
    }
  }

  private launch(
    threadId: string,
    run: RunningRun,
    roster: RunRoster,
    elapsedFrom: number,
    chainStartedAt = elapsedFrom,
  ): void {
    const active: ActiveRun = {
      run,
      roster,
      controller: new AbortController(),
      elapsedFrom,
      chainStartedAt,
      watchdog: new RunWatchdog(elapsedFrom, chainStartedAt, (cause) =>
        this.finishActive(threadId, active, "timeout", cause),
      ),
      effects: new RunEffects(),
      replyReady: false,
      draft: null,
    };
    this.active.set(threadId, active);
    active.watchdog.arm();
    if (!this.isLive(threadId, active)) return;
    // Submission commits and returns independently of the executor and of all subscribers.
    setImmediate(() => void this.execute(threadId, active));
  }

  private async execute(threadId: string, active: ActiveRun): Promise<void> {
    if (!this.isLive(threadId, active)) return;
    const pendingSteers = this.takePendingSteers(active.run.handoffChainId);
    const botId = active.run.botIds[0];
    const botMemory = botId ? this.readBotMemory(botId) : "";
    let failure: RunFailure | undefined;
    try {
      failure = await this.relay.execute({
        ...active.roster,
        run: structuredClone(active.run),
        threadId,
        messages: this.messages(threadId),
        page: readPage(this.db, threadId),
        botMemory,
        signal: active.controller.signal,
        pendingSteers,
        startBot: (botId) => this.startBot(threadId, active, botId),
      });
    } catch {
      failure = "model_error";
    }
    if (!this.isLive(threadId, active)) return;
    if (!failure && !active.replyReady) failure = "internal_error";
    this.finishActive(threadId, active, failure);
  }

  private isLive(threadId: string, active: ActiveRun): boolean {
    return this.active.get(threadId) === active && active.watchdog.check();
  }

  private finishOrphan(threadId: string, run: RunningRun): void {
    const frame = this.transaction(() => {
      const row = this.db
        .prepare(`
        UPDATE runs SET status = 'failed', active_bot_id = NULL, ended_at = ?, failure_code = 'interrupted'
        WHERE thread_id = ? AND id = ? AND status = 'running' RETURNING *
      `)
        .get(now(), threadId, run.id);
      if (!row) return null;
      const failed = runFromRow(this.db, row);
      return failed.status === "failed" ? this.events.record(threadId, "run.failed", failed) : null;
    });
    if (frame) this.events.publish(threadId, frame);
  }

  private startBot(threadId: string, active: ActiveRun, botId: BotId): RelayTurn {
    const { run } = active;
    if (!this.isLive(threadId, active) || active.draft !== null || run.botIds[0] !== botId) {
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
    active.watchdog.setIdle("idle_model");
    this.events.publish(threadId, event);
    const isTurn = () =>
      this.isLive(threadId, active) && run.activeBotId === botId && active.draft !== null;
    const allowedTools =
      active.roster.bots.find(({ id }) => id === botId)?.allowedTools ?? DEFAULT_BOT_TOOLS;
    const canWritePage = allowedTools.includes("write_page");
    const canWriteMemory = allowedTools.includes("write_memory");
    const canHandoff = allowedTools.includes("handoff_to_bot");
    let tool: { id: string; name: string } | undefined;
    return {
      assertActive: () => {
        if (!isTurn()) {
          active.controller.signal.throwIfAborted();
          throw new Error("Bot turn is no longer active");
        }
      },
      noteThinking: () => {
        if (!isTurn() || tool) return;
        active.watchdog.setIdle(
          active.watchdog.currentIdleCause() === "idle_text" ? "idle_text" : "idle_model",
        );
      },
      appendText: (text) => {
        if (!isTurn() || !text) return;
        if (!tool && text.trim()) active.watchdog.setIdle("idle_text");
        const draft = active.draft + text;
        const frame = this.transaction(() =>
          this.events.record(threadId, "run.text_delta", { runId: run.id, botId, text }),
        );
        active.draft = draft;
        this.events.publish(threadId, frame);
      },
      commitMessage: () => {
        if (!isTurn() || !active.draft?.trim()) return;
        active.replyReady = true;
        run.activeBotId = null;
        active.watchdog.setIdle();
      },
      writePage: (change) => {
        if (!isTurn()) return { accepted: false, code: "inactive_run" };
        if (active.effects.hasHandoff()) return { accepted: false, code: "handoff_staged" };
        if (!canWritePage) throw new Error("Bot is not allowed to use write_page");
        if (active.effects.hasPageChange()) {
          return { accepted: false, code: "change_already_staged" };
        }
        const proposed = pageChangeSchema.parse(change);
        const result = checkPageChange(readPage(this.db, threadId), proposed);
        if (result.accepted) active.effects.stagePageChange(proposed);
        return result;
      },
      writeMemory: (content) => {
        if (!isTurn()) return { accepted: false, code: "inactive_run" };
        if (!canWriteMemory) throw new Error("Bot is not allowed to use write_memory");
        if (content.includes("\0") || Buffer.byteLength(content, "utf8") > MAX_BOT_MEMORY_BYTES) {
          return { accepted: false, code: "memory_too_large" };
        }
        return active.effects.stageMemoryWrite(content);
      },
      handoffToBot: (targetBotId, handoffNote) => {
        if (!isTurn()) return { accepted: false, code: "inactive_run" };
        if (!canHandoff) throw new Error("Bot is not allowed to use handoff_to_bot");
        if (targetBotId === botId) return { accepted: false, code: "self_handoff" };
        if (!active.roster.memberIds.includes(targetBotId))
          return { accepted: false, code: "bot_not_in_thread" };
        if (active.effects.hasHandoff()) return { accepted: false, code: "handoff_already_staged" };
        if (run.hop >= MAX_HANDOFF_HOPS) return { accepted: false, code: "hop_limit_reached" };
        if (
          this.chainBotTurnCount(threadId, run.handoffChainId, targetBotId) >=
          MAX_BOT_TURNS_PER_CHAIN
        ) {
          return { accepted: false, code: "bot_turn_limit_reached" };
        }
        active.effects.stageHandoff(targetBotId, handoffNote);
        return { accepted: true };
      },
      toolStarted: (toolCallId, toolName, phrase) => {
        if (!isTurn() || tool) return;
        tool = { id: toolCallId, name: toolName };
        active.watchdog.setIdle("idle_tool");
        this.events.publishEphemeral(threadId, "run.tool_started", {
          runId: run.id,
          botId,
          toolName,
          phrase,
        });
      },
      toolFinished: (toolCallId, toolName, durationMs, success) => {
        if (!isTurn() || tool?.id !== toolCallId || tool.name !== toolName) return;
        tool = undefined;
        // A new model response after a tool starts in the first-token/reasoning phase.
        active.watchdog.setIdle("idle_model");
        this.events.publishEphemeral(threadId, "run.tool_finished", {
          runId: run.id,
          botId,
          toolName,
          durationMs,
          success,
        });
      },
      setSteerHandler: (handler) => {
        active.steerHandler = isTurn() ? handler : undefined;
      },
    };
  }

  private finishActive(
    threadId: string,
    active: ActiveRun,
    failure?: RunFailure,
    timeoutCause?: TimeoutCause,
  ) {
    if (this.active.get(threadId) !== active) return;
    active.watchdog.dispose();
    active.steerHandler = undefined;
    this.active.delete(threadId);
    try {
      return this.finish(threadId, active, failure);
    } catch {
      console.error("Unable to persist Run terminal state; recording internal failure");
      failure = "internal_error";
      try {
        // One attempt without the staged Page or original reason, never another model call.
        return this.finish(threadId, active, failure);
      } catch {
        console.error("Run terminal state is unwritable; restart required for this thread");
        const { activeBotId: _, ...run } = active.run;
        return this.events.publishUnsavedFailure(threadId, {
          ...run,
          status: "failed",
          endedAt: now(),
          reason: failure,
        });
      }
    } finally {
      if (!this.active.has(threadId)) {
        this.pendingSteers.delete(active.run.handoffChainId);
        const threadChains = this.steerReceipts.get(threadId);
        if (threadChains) {
          for (const chainId of threadChains.keys()) {
            if (chainId !== active.run.handoffChainId) threadChains.delete(chainId);
          }
        }
      }
      console.log(
        JSON.stringify({
          type: "run_summary",
          runId: active.run.id,
          threadId,
          handoffChainId: active.run.handoffChainId,
          durationMs: Math.round(performance.now() - active.elapsedFrom),
          result: failure ?? "success",
          timeoutCause,
          botCount: active.run.botIds.length,
          hop: active.run.hop,
        }),
      );
      if (failure) {
        active.controller.abort(
          failure === "timeout" ? new DOMException("Run timed out", "TimeoutError") : undefined,
        );
      }
    }
  }

  private finish(threadId: string, active: ActiveRun, failure?: RunFailure): SseEvent | null {
    const run = active.run;
    const result = this.transaction(() => {
      const endedAt = now();
      const row = this.db
        .prepare(`
        UPDATE runs SET status = ?, active_bot_id = NULL, ended_at = ?, failure_code = ?
        WHERE thread_id = ? AND id = ? AND status = 'running' RETURNING *
      `)
        .get(failure ? "failed" : "completed", endedAt, failure ?? null, threadId, run.id);
      if (!row) return null;
      const ended = runFromRow(this.db, row);
      if (ended.status === "running") throw new Error("Run did not transition to a terminal state");
      if (ended.status === "failed") {
        return {
          frames: [this.events.record(threadId, "run.failed", ended)],
          nextRun: null as RunningRun | null,
        };
      }
      const botId = run.botIds[0];
      const message = botMessageSchema.parse({
        author: "bot",
        id: randomUUID(),
        botId,
        runId: run.id,
        text: active.draft,
        createdAt: endedAt,
      });
      this.insertMessage(threadId, message);
      const { pageChange, handoff, memoryWrite } = active.effects;
      const page = pageChange ? commitPage(this.db, threadId, run.id, endedAt, pageChange) : null;
      if (pageChange && !page) throw new Error("Staged Page write did not commit");
      if (memoryWrite !== undefined && botId) {
        this.writeBotMemory(botId, memoryWrite, endedAt, run.id);
      }
      let nextRun: RunningRun | null = null;
      if (handoff) {
        const bot = active.roster.bots.find(({ id }) => id === handoff.botId);
        if (
          !bot ||
          !active.roster.memberIds.includes(bot.id) ||
          bot.id === botId ||
          run.hop >= MAX_HANDOFF_HOPS ||
          this.chainBotTurnCount(threadId, run.handoffChainId, bot.id) >= MAX_BOT_TURNS_PER_CHAIN
        )
          throw new Error("Staged handoff is no longer valid");
        nextRun = {
          id: randomUUID(),
          handoffChainId: run.handoffChainId,
          hop: run.hop + 1,
          inputMessageId: run.inputMessageId,
          ...(handoff.handoffNote ? { handoffNote: handoff.handoffNote } : {}),
          botIds: [bot.id],
          status: "running",
          activeBotId: null,
          startedAt: endedAt,
        };
        this.db
          .prepare(`
          INSERT INTO runs (thread_id, id, submission_id, input_message_id, retry_run_id,
            handoff_chain_id, hop, handoff_note, status, started_at)
          VALUES (?, ?, NULL, ?, NULL, ?, ?, ?, 'running', ?)
        `)
          .run(
            threadId,
            nextRun.id,
            nextRun.inputMessageId,
            nextRun.handoffChainId,
            nextRun.hop,
            handoff.handoffNote ? encodeText(handoff.handoffNote) : null,
            endedAt,
          );
        this.db
          .prepare("INSERT INTO run_bots (thread_id, run_id, position, bot_id) VALUES (?, ?, 0, ?)")
          .run(threadId, nextRun.id, bot.id);
      }
      const messageFrame = this.events.record(threadId, "message.committed", message);
      const completedFrame = this.events.record(threadId, "run.completed", {
        run: ended,
        page,
        nextRun,
      });
      return { frames: [messageFrame, completedFrame], nextRun };
    });
    if (!result) return null;
    for (const frame of result.frames) this.events.publish(threadId, frame);
    if (result.nextRun) {
      this.launch(
        threadId,
        result.nextRun,
        active.roster,
        performance.now(),
        active.chainStartedAt,
      );
    }
    return result.frames.at(-1) ?? null;
  }

  private chainBotTurnCount(threadId: string, handoffChainId: string, botId: BotId): number {
    const row = this.db
      .prepare(`
        SELECT COUNT(*) AS count
        FROM runs r
        JOIN run_bots rb ON rb.thread_id = r.thread_id AND rb.run_id = r.id
        WHERE r.thread_id = ? AND r.handoff_chain_id = ? AND rb.bot_id = ?
      `)
      .get(threadId, handoffChainId, botId);
    return Number(row?.count ?? 0);
  }

  private readBotMemory(botId: BotId): string {
    const row = this.db.prepare("SELECT content FROM bot_memories WHERE bot_id = ?").get(botId);
    return row ? String(row.content) : "";
  }

  private writeBotMemory(botId: BotId, content: string, updatedAt: string, runId: string): void {
    this.db
      .prepare(`
      INSERT INTO bot_memories (bot_id, content, updated_at, updated_by_run_id)
      VALUES (?, ?, ?, ?)
      ON CONFLICT(bot_id) DO UPDATE SET
        content = excluded.content,
        updated_at = excluded.updated_at,
        updated_by_run_id = excluded.updated_by_run_id
    `)
      .run(botId, content, updatedAt, runId);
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
