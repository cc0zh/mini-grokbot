import {
  type BotId,
  type BotOrder,
  httpEndpoints,
  type Page,
  RUN_TIMEOUT_MS,
  type RunningRun,
  type SseEvent,
  type SubmitRun,
  type SubmittedRun,
  type ThreadSnapshot,
  threadSnapshotSchema,
  type UserMessage,
} from "../contracts.js";
import { PRESETS } from "../presets.js";

export const SAMPLE_TEXT =
  "灰度已覆盖首批客户，回滚演练通过、演练结果已留档。客服已拿到排查清单，更新说明只发首批客户。\n联调：周会记 6 月 16 日，排期写 6 月 17 日，负责人未定。";
export const REVISION_TEXT = "只把联调日期改为 6 月 18 日。";

const sampleBlocks = [
  "已确认\n1. 灰度覆盖：首批客户已纳入本轮灰度范围。对团队同步时可以写首批覆盖完成，不等同于已全量发布。\n2. 回滚准备：回滚演练已通过，演练结果已留档，后续可据此复核。\n3. 客服交接：客服已收到本轮灰度的排查清单。如果首批客户反馈问题，客服可以先用这份清单核对。\n4. 客户沟通：更新说明已发给首批客户，发送对象与本轮灰度覆盖范围一致，暂未扩大到其他客户。",
  "待确认\n联调日期：周会记为 6 月 16 日，排期表写的是 6 月 17 日，尚待核实。",
  "待确认\n联调负责人尚未指定。",
];
const revisedDate = "已确认\n联调日期：6 月 18 日。";
const threadId = "demo-weekly";
const now = () => new Date().toISOString();
const uid = () => crypto.randomUUID();
const preset = PRESETS[0];
const bots = preset.bots.map((bot) => ({ ...bot, mention: `@${bot.name}` }));
const group = { id: threadId, name: preset.name, botIds: bots.map(({ id }) => id) };
const json = (value: unknown, status = 200) => Response.json(value, { status });
const error = (code: string, status: number) => json({ error: { code } }, status);

function withoutRecipients(text: string) {
  const line = /^([^\r\n]+)\r?\n/.exec(text);
  if (!line?.[1]?.split(/\s+/).every((word) => bots.some((bot) => bot.mention === word))) {
    return text;
  }
  return text.slice(line[0].length);
}

type Payload = { [E in SseEvent as E["event"]]: E["data"] };
type Listener = { send: (frame: string) => void; close: () => void; drop: () => void };

/** Local UI fixture only: the Run clock is independent of individual HTTP streams. */
export function createMockFetch(scenario: string): typeof fetch {
  const storageKey = `weekly-workspace.fixture.v1.${scenario}`;
  let snapshot: ThreadSnapshot = {
    thread: { id: threadId, createdAt: now() },
    name: group.name,
    memberIds: group.botIds,
    bots: [...preset.bots],
    messages: [],
    latestRun: null,
    drafts: [],
    eventCursor: 0,
    page: null,
  };
  try {
    const saved = sessionStorage.getItem(storageKey);
    if (saved) snapshot = threadSnapshotSchema.parse(JSON.parse(saved));
  } catch {
    // Disabled or outdated browser storage must not prevent a fixture demo.
  }
  function save() {
    try {
      sessionStorage.setItem(storageKey, JSON.stringify(snapshot));
    } catch {
      // The in-memory fixture still works.
    }
  }

  const frames: { id: number; frame: string }[] = [];
  const listeners = new Set<Listener>();
  const receipts = new Map<string, { request: SubmitRun; response: SubmittedRun }>();
  const encoder = new TextEncoder();
  let interruption: "none" | "one-empty" | "empty-until-end" = "none";

  function publish<N extends keyof Payload>(event: N, data: Payload[N]) {
    const id = ++snapshot.eventCursor;
    const frame = `id: ${id}\nevent: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
    frames.push({ id, frame });
    for (const listener of listeners) listener.send(frame);
  }

  function subscribe(request: Request) {
    const parsed = httpEndpoints.events.request.headers.shape["last-event-id"].safeParse(
      request.headers.get("last-event-id") ?? undefined,
    );
    if (!parsed.success) return error("invalid_event_cursor", 400);
    const cursor = parsed.data ?? 0;
    let dispose = () => {};
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        const listener = {
          send(frame: string) {
            const bytes = encoder.encode(frame);
            // Network chunk boundaries need not coincide with UTF-8 characters or SSE lines.
            const firstWide = bytes.findIndex((byte) => byte >= 0x80);
            const split = firstWide < 0 ? Math.ceil(bytes.length / 2) : firstWide + 1;
            controller.enqueue(bytes.subarray(0, split));
            if (split < bytes.length) controller.enqueue(bytes.subarray(split));
          },
          close() {
            dispose();
            controller.close();
          },
          drop() {
            dispose();
            controller.error(new TypeError("Fixture connection interrupted"));
          },
        };
        let closeTimer: ReturnType<typeof setTimeout> | undefined;
        let heartbeat: ReturnType<typeof setInterval> | undefined;
        dispose = () => {
          clearTimeout(closeTimer);
          clearInterval(heartbeat);
          listeners.delete(listener);
          request.signal.removeEventListener("abort", listener.close);
        };
        request.signal.addEventListener("abort", listener.close, { once: true });
        listener.send(": connected\n\n");
        if (interruption !== "none") {
          if (interruption === "one-empty") interruption = "none";
          closeTimer = setTimeout(listener.close, 60);
          return;
        }
        for (const entry of frames) if (entry.id > cursor) listener.send(entry.frame);
        listeners.add(listener);
        heartbeat = setInterval(() => listener.send(": keepalive\n\n"), 5_000);
      },
      cancel() {
        dispose();
      },
    });
    return new Response(body, {
      headers: { "content-type": httpEndpoints.events.sse[200].contentType },
    });
  }

  function play(run: RunningRun, input: UserMessage, first: boolean) {
    const [firstBotId] = run.botIds;
    if (!firstBotId) return;
    const mode = first ? scenario : "success";
    const text = withoutRecipients(input.text);
    const sample = text === SAMPLE_TEXT;
    const page = snapshot.page;
    const revision = Boolean(
      text === REVISION_TEXT &&
        page?.blocks.length === 3 &&
        page.blocks[1]?.text === sampleBlocks[1] &&
        run.botIds.length === 1 &&
        run.botIds[0] === "briefing-analyst",
    );
    snapshot.latestRun = run;
    publish("run.accepted", { run, input });

    function start(botId: BotId) {
      snapshot.latestRun = { ...run, activeBotId: botId };
      snapshot.drafts = [{ runId: run.id, botId, text: "" }];
      publish("run.bot_started", { runId: run.id, botId });
    }
    start(firstBotId);
    if (mode === "stale") interruption = "one-empty";
    if (mode === "reconnect" || mode === "exhausted") {
      setTimeout(() => {
        if (mode === "exhausted") interruption = "empty-until-end";
        for (const listener of listeners) listener.drop();
      }, 1_200);
    }
    if (mode === "timeout" || mode === "exhausted") {
      setTimeout(() => {
        const { activeBotId: _, ...fields } = run;
        snapshot.latestRun = { ...fields, status: "failed", endedAt: now(), reason: "timeout" };
        snapshot.drafts = [];
        interruption = "none";
        publish("run.failed", snapshot.latestRun);
        save();
      }, RUN_TIMEOUT_MS);
      return;
    }

    let delay = mode === "reconnect" ? 3_600 : mode === "stale" ? 400 : 1_000;
    for (const [index, botId] of run.botIds.entries()) {
      if (index > 0) setTimeout(() => start(botId), delay - 200);
      const chunks =
        botId === "chief-of-staff"
          ? sample
            ? [
                "**灰度已完成，联调待确认。**\n\n",
                "1. **灰度发布**：首批客户已覆盖。\n2. **联调日期**：周会记 6 月 16 日，排期表写 6 月 17 日。\n",
                "3. **联调负责人**：还未指定。",
              ]
            : ["**材料已收到。**\n\n", "1. 核对可以确认的进展。\n", "2. 补充仍有分歧或缺失的信息。"]
          : revision
            ? [
                "**只更新了联调日期：6 月 18 日。**\n\n",
                "> 灰度发布和待确认的联调负责人都保持原样。",
              ]
            : page
              ? ["**当前简报已保留。**\n\n", "请明确要替换的区块和新内容。"]
              : sample
                ? [
                    "**本周简报已整理好。** 灰度发布列为已确认。\n\n",
                    "> **联调暂不写成定论。** 保留两个日期，负责人待补。\n\n",
                    "日期核实后，可以只改这一项。",
                  ]
                : ["**已保留材料原文。**\n\n", "> 尚未核实的信息不作为确认进展。"];
      for (const chunk of chunks) {
        setTimeout(() => {
          const draft = snapshot.drafts[0];
          if (draft) draft.text += chunk;
          publish("run.text_delta", { runId: run.id, botId, text: chunk });
        }, delay);
        // Give snapshot recovery a stable partial draft in the stale-cursor scenario.
        delay += mode === "stale" && delay === 400 ? 8_000 : 380;
      }
      setTimeout(() => {
        const message = {
          id: uid(),
          author: "bot" as const,
          botId,
          runId: run.id,
          text: chunks.join(""),
          createdAt: now(),
        };
        snapshot.messages.push(message);
        snapshot.drafts = [];
        snapshot.latestRun = { ...run, activeBotId: null };
        publish("message.committed", message);
      }, delay);
      delay += 650;
    }
    setTimeout(() => {
      let changed: Page | null = null;
      if (run.botIds.some((id) => id === "briefing-analyst")) {
        if (!page) {
          const blocks = sample
            ? sampleBlocks
            : [
                "已确认\n暂无已核实的进展。",
                `待确认\n材料原文：\n${text}`,
                "待确认\n请核实材料中的进展与下一步安排。",
              ];
          changed = {
            id: uid(),
            threadId,
            version: 1,
            updatedAt: now(),
            blocks: blocks.map((value) => ({ id: uid(), text: value })),
          };
        } else if (revision) {
          changed = {
            ...page,
            version: page.version + 1,
            updatedAt: now(),
            blocks: page.blocks.map((block, index) =>
              index === 1 ? { ...block, text: revisedDate } : block,
            ),
          };
        }
      }
      if (changed) snapshot.page = changed;
      const { activeBotId: _, ...fields } = run;
      snapshot.latestRun = { ...fields, status: "completed", endedAt: now() };
      publish("run.completed", { run: snapshot.latestRun, page: changed });
      save();
    }, delay - 500);
  }

  async function submit(request: Request) {
    const parsed = httpEndpoints.submitRun.request.body.safeParse(
      await request.json().catch(() => null),
    );
    if (!parsed.success) return error("invalid_request", 400);
    const body = parsed.data;
    const prior = receipts.get(body.submissionId);
    if (prior)
      return JSON.stringify(body) === JSON.stringify(prior.request)
        ? json(prior.response)
        : error("submission_conflict", 409);
    const latest = snapshot.latestRun;
    if (latest?.status === "running") return error("thread_busy", 409);
    let input: UserMessage;
    let botIds: BotOrder;
    if ("retryRunId" in body) {
      if (latest?.id !== body.retryRunId) return error("run_not_found", 404);
      if (latest.status !== "failed") return error("run_not_failed", 409);
      const previous = snapshot.messages.find((msg) => msg.id === latest.inputMessageId);
      if (previous?.author !== "user") return error("internal_error", 500);
      input = previous;
      botIds = latest.botIds;
    } else {
      const order = new Set<BotId>();
      for (const [mention] of body.text.matchAll(/@[\p{L}\p{N}_-]+/gu)) {
        const bot = bots.find((item) => item.mention === mention);
        if (!bot) return error("unknown_mention", 422);
        order.add(bot.id);
      }
      const [first, second] = order;
      if (!first) return error("missing_mention", 422);
      botIds = second ? [first, second] : [first];
      input = { author: "user", id: uid(), text: body.text, createdAt: now() };
      snapshot.messages.push(input);
    }
    const run: RunningRun = {
      id: uid(),
      inputMessageId: input.id,
      botIds,
      startedAt: now(),
      status: "running",
      activeBotId: null,
    };
    const response = { run, input };
    receipts.set(body.submissionId, { request: body, response });
    play(run, input, latest === null);
    return json(response, 202);
  }

  return async (input, init) => {
    const target = typeof input === "string" ? new URL(input, "http://fixture.local") : input;
    const request = new Request(target, init);
    request.signal.throwIfAborted();
    const path = new URL(request.url).pathname;
    const matches = (endpoint: { method: string; path: string }) =>
      request.method === endpoint.method && path === endpoint.path.replace(":threadId", threadId);
    if (matches(httpEndpoints.workspace))
      return json({ defaultThreadId: threadId, bots, groups: [group] });
    if (matches(httpEndpoints.thread)) return json(snapshot);
    if (matches(httpEndpoints.submitRun)) return submit(request);
    if (matches(httpEndpoints.events)) return subscribe(request);
    return error("thread_not_found", 404);
  };
}
