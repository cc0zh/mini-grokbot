import {
  type Bot,
  type BotId,
  type BotOrder,
  botNameKey,
  type FailedRun,
  groupSchema,
  httpEndpoints,
  type Page,
  RUN_TIMEOUT_MS,
  type RunningRun,
  type SseEvent,
  type SteeredRun,
  type SteerRun,
  type SubmitRun,
  type SubmittedRun,
  type ThreadSnapshot,
  threadBotSchema,
  threadSnapshotSchema,
  type UserMessage,
} from "../contracts/index.js";
import { resolveBotOrder } from "../contracts/mentions.js";

const SAMPLE_TEXT =
  "灰度已覆盖首批客户，回滚演练通过、演练结果已留档。客服已拿到排查清单，更新说明只发首批客户。\n联调：周会记 6 月 16 日，排期写 6 月 17 日，负责人未定。";
const PRESETS = [
  {
    id: "default",
    name: "简报团队",
    bots: [
      {
        id: "chief-of-staff",
        name: "统筹",
        color: "blue",
        roleSummary: "梳理进展、标记冲突与缺口，并将整理任务交棒给合适成员。",
        instructions:
          "梳理同一线程内已提交的工作记录，指出已确认的进展、信息缺口和下一步。标记冲突与待确认事项；不猜测日期、负责人或结果。需要整理成 Page 时，用 handoff_to_bot 交给简报整理并说明交接内容；自己不写 Page。",
        allowedTools: ["write_memory", "handoff_to_bot"],
      },
      {
        id: "briefing-analyst",
        name: "简报整理",
        color: "teal",
        roleSummary: "按已确认事实创建与局部修订右侧文档 Page。",
        instructions:
          "根据同一线程内已提交的内容整理纯文本简报，把已确认进展与待确认事项分开。保留相互冲突的记录，不猜测负责人。用 write_page 创建文档；修订时只替换或增删用户指定的区块，保留其他区块的原文与顺序。不明确时先说明需要确认什么，不写 Page。",
        allowedTools: ["write_page", "write_memory", "handoff_to_bot"],
      },
    ],
  },
] as const satisfies readonly { id: string; name: string; bots: readonly Bot[] }[];

export const REVISION_TEXT = "只把联调日期改为 6 月 18 日。";

const sampleBlocks = [
  "已确认\n1. 灰度覆盖：首批客户已纳入本轮灰度范围。对团队同步时可以写首批覆盖完成，不等同于已全量发布。\n2. 回滚准备：回滚演练已通过，演练结果已留档，后续可据此复核。\n3. 客服交接：客服已收到本轮灰度的排查清单。如果首批客户反馈问题，客服可以先用这份清单核对。\n4. 客户沟通：更新说明已发给首批客户，发送对象与本轮灰度覆盖范围一致，暂未扩大到其他客户。",
  "待确认\n联调日期：周会记为 6 月 16 日，排期表写的是 6 月 17 日，尚待核实。",
  "待确认\n联调负责人尚未指定。",
];
const revisedDate = "已确认\n联调日期：6 月 18 日。";
const now = () => new Date().toISOString();
const uid = () => crypto.randomUUID();
const preset = PRESETS[0];
const json = (value: unknown, status = 200) => Response.json(value, { status });
const error = (code: string, status: number) => json({ error: { code } }, status);

function withoutRecipients(text: string, bots: readonly Bot[]) {
  const line = /^([^\r\n]+)\r?\n/.exec(text);
  if (!line?.[1]?.split(/\s+/).every((word) => bots.some(({ name }) => `@${name}` === word))) {
    return text;
  }
  return text.slice(line[0].length);
}

type Payload = { [E in SseEvent as E["event"]]: E["data"] };
type Listener = { send: (frame: string) => void; close: () => void; drop: () => void };

/** A fixture Run's clock is independent of individual HTTP streams. */
function createMockThread(scenario: string, threadId: string) {
  const storageKey = `weekly-workspace.fixture.v2.${scenario}.${threadId}`;
  let snapshot: ThreadSnapshot = {
    thread: { id: threadId, createdAt: now() },
    name: preset.name,
    memberIds: [],
    bots: [],
    messages: [],
    latestRun: null,
    drafts: [],
    eventCursor: 0,
    eventEpoch: "mock",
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
  const steerReceipts = new Map<
    string,
    { chainId: string; request: SteerRun; response: SteeredRun }
  >();
  const encoder = new TextEncoder();
  const timers = new Set<ReturnType<typeof setTimeout>>();
  let interruption: "none" | "one-empty" | "empty-until-end" = "none";

  function publish<N extends keyof Payload>(event: N, data: Payload[N]) {
    const id = ++snapshot.eventCursor;
    const frame = `id: mock:${id}\nevent: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
    frames.push({ id, frame });
    for (const listener of listeners) listener.send(frame);
  }

  function subscribe(request: Request) {
    const parsed = httpEndpoints.events.request.headers.shape["last-event-id"].safeParse(
      request.headers.get("last-event-id") ?? undefined,
    );
    if (!parsed.success) return error("invalid_event_cursor", 400);
    const match = parsed.data?.match(/^mock:(\d+)$/);
    if (parsed.data && !match) return error("event_cursor_reset", 409);
    const cursor = match ? Number(match[1]) : 0;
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

  function fail(run: RunningRun, reason: FailedRun["reason"]) {
    for (const timer of timers) clearTimeout(timer);
    timers.clear();
    const { activeBotId: _, ...fields } = run;
    const failed: FailedRun = { ...fields, status: "failed", endedAt: now(), reason };
    snapshot.latestRun = failed;
    snapshot.drafts = [];
    interruption = "none";
    publish("run.failed", failed);
    save();
    return failed;
  }

  function play(run: RunningRun, input: UserMessage, members: readonly Bot[], first: boolean) {
    const [botId] = run.botIds;
    if (!botId) return;
    const mode = first ? scenario : "success";
    const text = withoutRecipients(input.text, members);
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
    if (run.hop === 0) publish("run.accepted", { run, input });

    function later(action: () => void, delay: number) {
      const timer = setTimeout(() => {
        timers.delete(timer);
        action();
      }, delay);
      timers.add(timer);
    }

    function start(botId: BotId) {
      snapshot.latestRun = { ...run, activeBotId: botId };
      snapshot.drafts = [{ runId: run.id, botId, text: "" }];
      publish("run.bot_started", { runId: run.id, botId });
    }
    start(botId);
    if (mode === "stale") interruption = "one-empty";
    if (mode === "reconnect" || mode === "exhausted") {
      later(() => {
        if (mode === "exhausted") interruption = "empty-until-end";
        for (const listener of listeners) listener.drop();
      }, 1_200);
    }
    if (mode === "timeout" || mode === "exhausted") {
      later(() => fail(run, "timeout"), RUN_TIMEOUT_MS);
      return;
    }

    let delay = mode === "reconnect" ? 3_600 : mode === "stale" ? 400 : 1_000;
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
          ? ["**只更新了联调日期：6 月 18 日。**\n\n", "> 灰度发布和待确认的联调负责人都保持原样。"]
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
      later(() => {
        const draft = snapshot.drafts[0];
        if (draft) draft.text += chunk;
        publish("run.text_delta", { runId: run.id, botId, text: chunk });
      }, delay);
      // Give snapshot recovery a stable partial draft in the stale-cursor scenario.
      delay += mode === "stale" && delay === 400 ? 8_000 : 380;
    }
    later(() => {
      const endedAt = now();
      const message = {
        id: uid(),
        author: "bot" as const,
        botId,
        runId: run.id,
        text: chunks.join(""),
        createdAt: endedAt,
      };
      let changed: Page | null = null;
      if (botId === "briefing-analyst") {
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
            updatedByRunId: run.id,
            blocks: blocks.map((value) => ({ id: uid(), text: value })),
          };
        } else if (revision) {
          changed = {
            ...page,
            version: page.version + 1,
            updatedAt: now(),
            updatedByRunId: run.id,
            blocks: page.blocks.map((block, index) =>
              index === 1 ? { ...block, text: revisedDate } : block,
            ),
          };
        }
      }
      if (changed) snapshot.page = changed;
      const { activeBotId: _, ...fields } = run;
      const completed = { ...fields, status: "completed" as const, endedAt };
      const nextRun: RunningRun | null =
        sample && botId === "chief-of-staff" && members.some(({ id }) => id === "briefing-analyst")
          ? {
              ...run,
              id: uid(),
              hop: run.hop + 1,
              botIds: ["briefing-analyst"],
              activeBotId: null,
              startedAt: endedAt,
            }
          : null;
      snapshot.messages.push(message);
      snapshot.drafts = [];
      snapshot.latestRun = nextRun ?? completed;
      publish("message.committed", message);
      publish("run.completed", { run: completed, page: changed, nextRun });
      save();
      if (nextRun) play(nextRun, input, members, false);
    }, delay);
  }

  function submit(body: SubmitRun, members: readonly Bot[]) {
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
      if (latest.reason === "model_config") return error("run_not_retryable", 409);
      if (latest.botIds.length !== 1) return error("legacy_run_requires_resubmit", 409);
      const previous = snapshot.messages.find((msg) => msg.id === latest.inputMessageId);
      if (previous?.author !== "user") return error("internal_error", 500);
      input = previous;
      botIds = latest.botIds;
      if (botIds.some((id) => !members.some((bot) => bot.id === id))) {
        return error("bot_unavailable", 409);
      }
    } else {
      const order = resolveBotOrder(body.text, members);
      if (typeof order === "string") return error(order, 422);
      botIds = order;
      input = { author: "user", id: uid(), text: body.text, createdAt: now() };
      snapshot.messages.push(input);
    }
    const runId = uid();
    const run: RunningRun = {
      id: runId,
      handoffChainId: runId,
      hop: 0,
      inputMessageId: input.id,
      botIds,
      startedAt: now(),
      status: "running",
      activeBotId: null,
    };
    const response = { run, input };
    receipts.set(body.submissionId, { request: body, response });
    play(run, input, members, latest === null);
    return json(response, 202);
  }

  function cancel(runId: string) {
    const latest = snapshot.latestRun;
    if (latest?.handoffChainId === runId && latest.status === "running") {
      return json(httpEndpoints.cancelRun.json[200].parse(fail(latest, "interrupted")));
    }
    const exists =
      latest?.id === runId ||
      [...receipts.values()].some(({ response }) => response.run.id === runId);
    return exists ? error("run_not_running", 409) : error("run_not_found", 404);
  }

  function steer(runId: string, body: SteerRun) {
    const latest = snapshot.latestRun;
    const known =
      latest?.id === runId ||
      latest?.handoffChainId === runId ||
      [...receipts.values()].some(({ response }) => response.run.id === runId);
    if (!known) return error("run_not_found", 404);
    const prior = steerReceipts.get(body.submissionId);
    if (prior) {
      return prior.chainId === latest?.handoffChainId && prior.request.text === body.text
        ? json(prior.response)
        : error("submission_conflict", 409);
    }
    if (latest?.status !== "running" || (latest.handoffChainId !== runId && latest.id !== runId)) {
      return error("run_not_running", 409);
    }
    const message: UserMessage = { author: "user", id: uid(), text: body.text, createdAt: now() };
    snapshot.messages.push(message);
    publish("message.committed", message);
    save();
    const response: SteeredRun = { run: latest, message };
    steerReceipts.set(body.submissionId, {
      chainId: latest.handoffChainId,
      request: body,
      response,
    });
    return json(response, 200);
  }

  return { getSnapshot: () => snapshot, submit, cancel, steer, subscribe };
}

/** Mock CRUD uses the same schemas, routes and mention rules as the HTTP service. */
export function createMockFetch(scenario: string): typeof fetch {
  const storageKey = `weekly-workspace.roster.v2.${scenario}`;
  const {
    workspace,
    thread,
    submitRun,
    cancelRun,
    steerRun,
    events,
    createBot,
    updateBot,
    deleteBot,
    createGroup,
    updateGroup,
  } = httpEndpoints;
  let bots = threadBotSchema.array().parse(preset.bots);
  let groups = groupSchema
    .array()
    .parse([{ id: preset.id, name: preset.name, botIds: bots.map(({ id }) => id) }]);
  const threads = new Map<string, ReturnType<typeof createMockThread>>();

  function loadRoster() {
    try {
      const saved = localStorage.getItem(storageKey);
      if (!saved) return;
      const stored = JSON.parse(saved);
      const nextGroups = groupSchema.array().min(1).parse(stored.groups);
      const nextBots = threadBotSchema.array().parse(stored.bots);
      groups = nextGroups;
      bots = nextBots;
    } catch {
      // Unavailable storage does not prevent the in-memory demo.
    }
  }

  function saveRoster() {
    try {
      localStorage.setItem(storageKey, JSON.stringify({ groups, bots }));
    } catch {
      // Unavailable storage does not prevent the in-memory demo.
    }
  }

  return async (input, init) => {
    const target = typeof input === "string" ? new URL(input, "http://fixture.local") : input;
    const request = new Request(target, init);
    request.signal.throwIfAborted();
    const path = new URL(request.url).pathname;
    const body: unknown = request.body ? await request.json().catch(() => null) : null;
    loadRoster();
    const matches = (endpoint: { method: string; path: string }, params?: Record<string, string>) =>
      request.method === endpoint.method &&
      path ===
        endpoint.path.replace(/:(\w+)/g, (_, key) => encodeURIComponent(params?.[key] ?? ""));
    const entityId = decodeURIComponent(path.split("/")[4] ?? "");
    const available = bots.flatMap(({ removed, ...bot }) => (removed ? [] : [bot]));
    const isAvailable = (id: string) => available.some((bot) => bot.id === id);
    const nameTaken = (name: string, except?: string) =>
      available.some((bot) => bot.id !== except && botNameKey(bot.name) === botNameKey(name));

    if (matches(workspace)) {
      return json(workspace.json[200].parse({ bots: available, groups }));
    }
    if (matches(createBot)) {
      const parsed = createBot.request.body.safeParse(body);
      if (!parsed.success) return error("invalid_request", 400);
      if (nameTaken(parsed.data.name)) return error("bot_name_taken", 409);
      const bot = createBot.json[201].parse({ ...parsed.data, id: uid() });
      bots.push(bot);
      saveRoster();
      return json(bot, 201);
    }
    if (matches(updateBot, { botId: entityId })) {
      const parsed = updateBot.request.body.safeParse(body);
      if (!parsed.success) return error("invalid_request", 400);
      const existing = available.find(({ id }) => id === entityId);
      if (!existing) return error("bot_not_found", 404);
      const bot = updateBot.json[200].parse({ ...existing, ...parsed.data });
      if (nameTaken(bot.name, entityId)) return error("bot_name_taken", 409);
      bots = bots.map((item) => (item.id === entityId ? bot : item));
      saveRoster();
      return json(bot);
    }
    if (matches(deleteBot, { botId: entityId })) {
      if (!isAvailable(entityId)) return error("bot_not_found", 404);
      for (const item of threads.values()) {
        const run = item.getSnapshot().latestRun;
        if (run?.status === "running" && run.botIds.includes(entityId))
          return error("bot_busy", 409);
      }
      bots = bots.map((bot) => (bot.id === entityId ? { ...bot, removed: true } : bot));
      groups = groups.map((group) => ({
        ...group,
        botIds: group.botIds.filter((id) => id !== entityId),
      }));
      saveRoster();
      return json(deleteBot.json[200].parse({ id: entityId }));
    }
    if (matches(createGroup)) {
      const parsed = createGroup.request.body.safeParse(body);
      if (!parsed.success) return error("invalid_request", 400);
      if (!parsed.data.botIds.every(isAvailable)) return error("bot_unavailable", 409);
      const group = createGroup.json[201].parse({ ...parsed.data, id: uid() });
      groups.push(group);
      saveRoster();
      return json(group, 201);
    }
    const group = groups.find(({ id }) => id === entityId);
    if (matches(updateGroup, { groupId: entityId })) {
      const parsed = updateGroup.request.body.safeParse(body);
      if (!parsed.success) return error("invalid_request", 400);
      if (!group) return error("group_not_found", 404);
      if (
        parsed.data.botIds &&
        threads.get(group.id)?.getSnapshot().latestRun?.status === "running"
      ) {
        return error("thread_busy", 409);
      }
      if (parsed.data.botIds && !parsed.data.botIds.every(isAvailable))
        return error("bot_unavailable", 409);
      const updated = updateGroup.json[200].parse({ ...group, ...parsed.data });
      groups = groups.map((item) => (item.id === group.id ? updated : item));
      saveRoster();
      return json(updated);
    }
    if (!group) return error("thread_not_found", 404);
    let state = threads.get(group.id);
    if (!state) {
      state = createMockThread(scenario, group.id);
      threads.set(group.id, state);
    }
    const members = group.botIds.flatMap((id) => available.filter((bot) => bot.id === id));
    const params = { threadId: group.id };
    if (matches(thread, params)) {
      const snapshot = state.getSnapshot();
      const authors = new Set(
        snapshot.messages.flatMap((message) => (message.author === "bot" ? [message.botId] : [])),
      );
      return json(
        thread.json[200].parse({
          ...snapshot,
          name: group.name,
          memberIds: group.botIds,
          bots: [
            ...members,
            ...bots.filter((bot) => authors.has(bot.id) && !group.botIds.includes(bot.id)),
          ],
        }),
      );
    }
    if (matches(submitRun, params)) {
      const parsed = submitRun.request.body.safeParse(body);
      return parsed.success ? state.submit(parsed.data, members) : error("invalid_request", 400);
    }
    const runId = decodeURIComponent(path.split("/")[6] ?? "");
    if (matches(cancelRun, { ...params, runId })) return state.cancel(runId);
    if (matches(steerRun, { ...params, runId })) {
      const parsed = steerRun.request.body.safeParse(body);
      return parsed.success ? state.steer(runId, parsed.data) : error("invalid_request", 400);
    }
    if (matches(events, params)) return state.subscribe(request);
    return error("thread_not_found", 404);
  };
}
