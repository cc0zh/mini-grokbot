import {
  type BotId,
  botNameKey,
  type Page,
  RUN_TIMEOUT_MS,
  type SseEvent,
  type SubmitRun,
  type ThreadSnapshot,
  type Workspace,
} from "../contracts.js";
import { resolveBotOrder } from "../runtime/mentions.js";
import { ApiError, type createApi } from "./api.js";
import { applyEvent, applyReceipt, RequestError, readEvents } from "./client.js";
import { readDraft, writeDraft } from "./composer-draft.js";
import { SAMPLE_TEXT } from "./example.js";
import { changedPageBlocks } from "./page-changes.js";

const backoff = [1200, 2000, 3200, 5000];
const busyNote = "这条线程已有新进度，正在核对。";
const unavailableNote = "原收件 Bot 已不在当前群组，请重新选择后发送。";

type Connection =
  | "loading"
  | "offline"
  | "ready"
  | "sending"
  | "reconnecting"
  | "recovering"
  | "lost";

export type RunNotice = {
  title: string;
  detail: string;
  style: "waiting" | "failed" | "connection" | "completed";
  action: [string, () => void] | undefined;
};

type Composition = {
  material: string | null;
  note: string;
  pending: { body: SubmitRun; material?: string } | undefined;
  sending: boolean;
};
type ActiveThread = {
  id: string;
  controller: AbortController;
  snapshot?: ThreadSnapshot;
  stoppingRunId?: string;
  completedRunId?: string;
  toolProgress?: { runId: string; botId: BotId; toolName: string; phrase: string };
  composition: Composition;
};

type Member = Pick<ThreadSnapshot["bots"][number], "id" | "name">;
type PageResult = { page: Page; runId: string | undefined; changedBlockIds: string[] };

function currentMembers(snapshot: ThreadSnapshot) {
  return snapshot.memberIds.flatMap((id) => {
    const bot = snapshot.bots.find((item) => item.id === id && !item.removed);
    return bot ? [bot] : [];
  });
}

function prefixFor(ids: readonly BotId[], members: readonly Member[]) {
  return ids
    .flatMap((id) => {
      const bot = members.find((member) => member.id === id);
      return bot ? [`@${bot.name} `] : [];
    })
    .join("");
}

/** Chips edit the leading recipient list. Mentions in the body stay as typed. */
function splitRecipients(text: string, members: readonly Member[]) {
  const selected: BotId[] = [];
  let end = 0;
  for (const token of text.matchAll(/@([\p{L}\p{N}\p{M}_-]+)(?:\r\n|\s|$)/gu)) {
    if (token.index !== end) break;
    const id = members.find(({ name }) => botNameKey(name) === botNameKey(token[1] ?? ""))?.id;
    if (!id) break;
    if (!selected.includes(id)) selected.push(id);
    end += token[0].length;
  }
  return { selected, body: text.slice(end) };
}

function initialMaterial(snapshot: ThreadSnapshot) {
  const members = currentMembers(snapshot);
  const lastInput = snapshot.messages.findLast((message) => message.author === "user");
  const lastRecipients =
    lastInput &&
    (snapshot.latestRun?.inputMessageId === lastInput.id
      ? snapshot.latestRun.botIds
      : resolveBotOrder(lastInput.text, members));
  return prefixFor(Array.isArray(lastRecipients) ? lastRecipients : snapshot.memberIds, members);
}

function eventBotIds(frame: SseEvent): readonly BotId[] {
  switch (frame.event) {
    case "run.accepted":
    case "run.completed":
      return frame.data.run.botIds;
    case "run.failed":
      return frame.data.botIds;
    default:
      return [frame.data.botId];
  }
}

function waitForRetry(delay: number, signal: AbortSignal) {
  return new Promise<void>((resolve) => {
    if (signal.aborted) return resolve();
    const timer = window.setTimeout(finish, delay);
    signal.addEventListener("abort", finish, { once: true });
    function finish() {
      window.clearTimeout(timer);
      signal.removeEventListener("abort", finish);
      resolve();
    }
  });
}

// The existing transport loop keeps ownership of the connection and pending receipt.
// React subscribes to published view snapshots rather than owning the SSE lifecycle.
export function createWorkbench(client: ReturnType<typeof createApi>) {
  let connection: Connection = "loading";
  let workspace: Workspace | undefined;
  let current: ActiveThread | undefined;
  let navigation = 0;
  let scrollRequest = 0;
  let stream = Promise.resolve();
  const compositions = new Map<string, Composition>();
  const pageResults = new Map<string, PageResult>();
  const listeners = new Set<() => void>();

  function updateSnapshot(scope: ActiveThread, next: ThreadSnapshot, pageRunId?: string) {
    const previousRun = scope.snapshot?.latestRun;
    const run = next.latestRun;
    if (
      run?.status === "completed" &&
      previousRun?.status === "running" &&
      run.id === previousRun.id
    ) {
      scope.completedRunId = run.id;
    }
    const page = next.page;
    if (page) {
      const previous = pageResults.get(scope.id);
      if (previous?.page.id !== page.id || previous.page.version !== page.version) {
        pageResults.set(scope.id, {
          page,
          // A committed Page uses the same timestamp as its completing Run.
          runId:
            pageRunId ??
            (run?.status === "completed" && run.endedAt === page.updatedAt ? run.id : undefined),
          changedBlockIds: changedPageBlocks(previous?.page ?? null, page),
        });
      }
    }
    scope.snapshot = next;
    if (next.latestRun?.status !== "running") delete scope.toolProgress;
  }

  function readView() {
    const snapshot = current?.snapshot;
    const composition = current?.composition;
    const pending = composition?.pending;
    const members = snapshot ? currentMembers(snapshot) : [];
    const groups =
      workspace?.groups.map((group) =>
        group.id === snapshot?.thread.id
          ? {
              ...group,
              name: snapshot.name,
              botIds: snapshot.memberIds,
            }
          : group,
      ) ?? [];
    const group = groups.find(({ id }) => id === current?.id);
    const availableIds = members.map(({ id }) => id);
    const material = composition?.material ?? "";
    const { selected, body } = splitRecipients(material, members);
    const run = snapshot?.latestRun;
    const activeId = run?.status === "running" ? (run.activeBotId ?? run.botIds[0]) : undefined;
    const active = snapshot?.bots.find(({ id }) => id === activeId);
    const last =
      run && snapshot?.messages.filter((entry) => entry.author === "bot" && entry.runId === run.id);
    const turn =
      run?.status === "running" && run.activeBotId === null && last?.length ? undefined : active;
    const draft = snapshot?.drafts.find(
      ({ runId, botId }) => runId === run?.id && botId === turn?.id,
    );
    const toolProgress = current?.toolProgress;

    const notice: RunNotice = {
      title: "",
      detail: "",
      style: "waiting",
      action: undefined,
    };
    if (connection === "loading") notice.title = "正在打开工作台";
    else if (connection === "offline") {
      notice.title = "没能打开工作台";
      notice.detail = "请检查连接后再试。";
      notice.style = "failed";
      notice.action = ["重试", () => void open(current?.id)];
    } else if (connection === "sending" || composition?.sending) notice.title = "正在交给收件岗位";
    else if (connection === "reconnecting" || connection === "recovering") {
      notice.title = connection === "recovering" ? "正在找回最新进度" : "正在重新连接";
      notice.detail = `${turn ? `${turn.name}正在处理。` : "接力不会因为断线而停止。"}不用再发一遍。`;
      notice.style = "connection";
    } else if (connection === "lost") {
      notice.title = "这次没完成";
      notice.detail = "暂时看不到最新进度。可以重试连接，不会重复发送。";
      notice.style = "failed";
      notice.action = ["重试连接", () => void resume()];
    } else if (pending) {
      notice.title = "还不能确认是否送达";
      notice.detail = "材料已保留。可以核对刚才的发送，不会重复创建接力。";
      notice.style = "failed";
      notice.action = ["核对发送", () => current && void submit(current)];
    } else if (run?.status === "failed") {
      notice.title = run.reason === "timeout" ? "接力超时" : "这次没完成";
      notice.detail =
        run.reason === "timeout"
          ? "这次接力未能及时完成。材料已保留，可以重试，也可以把任务拆小再发送。"
          : run.reason === "context_overflow"
            ? "这个对话太长了，装不下这次请求。材料已保留。"
            : run.reason === "model_config"
              ? "模型连不上：请检查 API 地址、密钥和模型名。材料已保留。"
              : run.reason === "model_output_truncated"
                ? "模型提前结束，回复未完成。原材料已保留，可缩小任务范围后再试。"
                : "接力提前停下了。材料已保留。";
      notice.style = "failed";
      const runId = run.id;
      if (run.reason !== "model_config" && run.botIds.every((id) => availableIds.includes(id))) {
        notice.action = [
          "重试",
          () => {
            if (!current || !composition) return;
            composition.pending = {
              body: { submissionId: crypto.randomUUID(), retryRunId: runId },
            };
            void submit(current);
          },
        ];
      }
    } else if (run?.status === "completed" && current?.completedRunId === run.id) {
      notice.title = "接力完成";
      notice.style = "completed";
    } else if (toolProgress && toolProgress.runId === run?.id && turn?.id === toolProgress.botId)
      notice.title = `${turn.name}${toolProgress.phrase}…`;
    else if (turn && !draft?.text) notice.title = `${turn.name}正在思考`;
    else if (run?.status === "running" && !turn) {
      notice.title = last?.length === run.botIds.length ? "正在保存结果" : "正在交接";
    }

    return {
      bots: workspace?.bots ?? [],
      groups,
      group,
      isDefault: !!group && group.id === groups[0]?.id,
      members,
      snapshot,
      turn,
      draft,
      toolProgressActive: Boolean(toolProgress && toolProgress.runId === run?.id),
      notice,
      material,
      hasMaterial: Boolean(body.trim()),
      selected,
      pageResult: current && pageResults.get(current.id),
      note:
        composition?.note ||
        (run?.status === "failed" && run.botIds.some((id) => !availableIds.includes(id))
          ? unavailableNote
          : ""),
      locked:
        connection !== "ready" || run?.status === "running" || !!pending || !!composition?.sending,
      running: run?.status === "running",
      stopping: run?.status === "running" && current?.stoppingRunId === run.id,
      scrollRequest,
    };
  }

  let view = readView();
  function render() {
    view = readView();
    for (const listener of listeners) listener();
  }

  async function open(preferredId?: string) {
    const request = ++navigation;
    current?.controller.abort();
    connection = "loading";
    render();
    try {
      const next = await client.workspace();
      if (request !== navigation) return;
      workspace = next;
      const group = workspace.groups.find(({ id }) => id === preferredId) ?? workspace.groups[0];
      if (!group) throw new Error("Workspace has no groups");
      await select(group.id);
    } catch {
      if (request !== navigation) return;
      connection = "offline";
      render();
    }
  }

  async function select(id: string) {
    navigation += 1;
    current?.controller.abort();
    const composition = compositions.get(id) ?? {
      material: readDraft(id),
      note: "",
      pending: undefined,
      sending: false,
    };
    compositions.set(id, composition);
    const scope: ActiveThread = { id, controller: new AbortController(), composition };
    current = scope;
    connection = "loading";
    scrollRequest += 1;
    render();
    try {
      const snapshot = await client.snapshot(id);
      if (current !== scope) return;
      updateSnapshot(scope, snapshot);
      composition.material ??= initialMaterial(snapshot);
      connection = "ready";
      render();
      if (snapshot.latestRun?.status === "running") watch(scope);
    } catch {
      if (current !== scope) return;
      connection = "offline";
      render();
    }
  }

  async function submit(scope: ActiveThread) {
    const { composition } = scope;
    const request = composition.pending;
    if (
      current !== scope ||
      !scope.snapshot ||
      !request ||
      composition.sending ||
      connection !== "ready"
    )
      return;
    composition.sending = true;
    connection = "sending";
    composition.note = "";
    scrollRequest += 1;
    render();
    let sent = false;
    let busy = false;
    let unavailable = false;
    try {
      const receipt = await client.submit(scope.id, request.body);
      const snapshot = applyReceipt(scope.snapshot, receipt);
      updateSnapshot(scope, snapshot);
      if (composition.material === request.material) {
        composition.material = prefixFor(receipt.run.botIds, currentMembers(snapshot));
        writeDraft(scope.id, null);
      }
      composition.pending = undefined;
      sent = true;
    } catch (error) {
      if (error instanceof RequestError && error.status < 500) {
        composition.pending = undefined;
        const code = error instanceof ApiError ? error.code : undefined;
        busy = error.status === 409 && (!code || code === "thread_busy");
        unavailable = code === "bot_unavailable";
        composition.note =
          error.status === 422
            ? code === "unknown_mention"
              ? "`@名字` 后面请加空格或标点"
              : "请用 @ 选择一位当前群组的 Bot。"
            : unavailable
              ? unavailableNote
              : busy
                ? busyNote
                : "材料没有送达，已为你保留。";
      }
    }
    composition.sending = false;
    if (current !== scope) {
      if (current?.id === scope.id) {
        if (sent || busy || unavailable) void select(scope.id);
        else render();
      }
      return;
    }
    connection = "ready";
    render();
    if (sent || busy || unavailable) watch(scope, !sent);
  }

  async function resume() {
    if (connection !== "lost" || !current) return;
    connection = "recovering";
    render();
    watch(current, true);
  }

  async function stop() {
    const scope = current;
    const run = scope?.snapshot?.latestRun;
    if (!scope || run?.status !== "running" || scope.stoppingRunId === run.id) return;
    scope.stoppingRunId = run.id;
    delete scope.toolProgress;
    scope.composition.note = "";
    render();
    const reconcile = () => {
      // If SSE hasn't delivered the terminal state, replace the reader and recover
      // from a snapshot rather than leaving Send locked on a stalled connection.
      const latest = scope.snapshot?.latestRun;
      if (current === scope && latest?.id === run.id && latest.status === "running") {
        void select(scope.id);
      }
    };
    try {
      await client.cancelRun(scope.id, run.id);
      reconcile();
    } catch (error) {
      if (current === scope && scope.snapshot?.latestRun?.id === run.id) {
        if (error instanceof ApiError && error.code === "run_not_running") reconcile();
        else if (scope.snapshot.latestRun.status === "running") {
          scope.composition.note = "没能确认停止，请再试一次。";
        }
      }
    } finally {
      if (scope.stoppingRunId === run.id) delete scope.stoppingRunId;
      if (current === scope) render();
    }
  }

  function watch(scope: ActiveThread, refresh = false) {
    // The previous reader's finally/cancel must finish before opening a new stream.
    stream = stream.then(() => follow(scope, refresh));
  }

  async function follow(scope: ActiveThread, refresh: boolean) {
    if (scope.controller.signal.aborted || !scope.snapshot) return;
    const threadId = scope.id;
    const switched = scope.controller.signal;
    const observationWindow = AbortSignal.timeout(RUN_TIMEOUT_MS + 10_000);
    let cursorExpired = false;
    const checkedUnknownBots = new Set<BotId>();
    for (let attempt = 0; attempt <= backoff.length; attempt += 1) {
      if (switched.aborted) return;
      const controller = new AbortController();
      const signal = AbortSignal.any([controller.signal, observationWindow, switched]);
      let deadline: number | undefined;
      const touch = () => {
        window.clearTimeout(deadline);
        deadline = window.setTimeout(() => controller.abort(), 24_000);
      };
      try {
        if (refresh) {
          const snapshot = await client.snapshot(threadId);
          if (switched.aborted) return;
          delete scope.toolProgress;
          updateSnapshot(scope, snapshot);
          refresh = false;
          if (scope.composition.note === busyNote) scope.composition.note = "";
          render();
        }
        if (scope.snapshot.latestRun?.status !== "running") {
          connection = "ready";
          render();
          if (cursorExpired) {
            // Use the refreshed cursor even when the snapshot already contains the result.
            // Failure to open that stream does not hide a committed terminal state.
            touch();
            const response = await client
              .events(threadId, scope.snapshot.eventCursor, signal)
              .catch(() => null);
            await response?.body?.cancel().catch(() => undefined);
          }
          return;
        }

        touch();
        const response = await client.events(threadId, scope.snapshot.eventCursor, signal);
        const count = await readEvents(
          response,
          (event) => {
            const snapshot = scope.snapshot;
            if (switched.aborted || !snapshot) return false;
            if (event.id <= snapshot.eventCursor) return true;
            const missing = eventBotIds(event).filter(
              (id) => !checkedUnknownBots.has(id) && !snapshot.bots.some((bot) => bot.id === id),
            );
            if (missing.length) {
              for (const id of missing) checkedUnknownBots.add(id);
              refresh = true;
              return false;
            }
            if (event.event === "run.tool_started" && event.data.runId === snapshot.latestRun?.id) {
              scope.toolProgress = event.data;
            } else if (
              event.event === "run.tool_finished" &&
              scope.toolProgress?.runId === event.data.runId &&
              scope.toolProgress.toolName === event.data.toolName
            ) {
              delete scope.toolProgress;
            }
            const next = applyEvent(snapshot, event);
            updateSnapshot(
              scope,
              next,
              event.event === "run.completed" && event.data.page ? event.data.run.id : undefined,
            );
            connection = "ready";
            render();
            return next.latestRun?.status === "running";
          },
          touch,
        );
        if (switched.aborted) return;
        if (refresh) {
          // Reopen from the new snapshot immediately; this is metadata invalidation,
          // not a transport retry and does not use the reconnect budget.
          attempt -= 1;
          continue;
        }
        if (scope.snapshot.latestRun?.status !== "running") return;
        cursorExpired = count === 0;
      } catch {
        // A broken transport may have lost the final event across a service restart.
        // Check the snapshot even when the break was not an expired cursor.
      } finally {
        window.clearTimeout(deadline);
        controller.abort();
      }
      if (switched.aborted) return;
      const wait = backoff[attempt];
      if (wait === undefined) break;
      refresh = true;
      connection = cursorExpired ? "recovering" : "reconnecting";
      render();
      await waitForRetry(wait, switched);
    }
    connection = "lost";
    render();
  }

  function edit(text: string) {
    if (!current?.snapshot) return;
    current.composition.material = text;
    writeDraft(current.id, text);
    current.composition.note = "";
    render();
  }

  function toggle(id: BotId) {
    if (!current?.snapshot) return;
    const { material, members } = view;
    const { selected, body } = splitRecipients(material, members);
    const next = selected.includes(id) ? selected.filter((bot) => bot !== id) : [...selected, id];
    edit(prefixFor(next, members) + body);
  }

  function send() {
    if (view.locked || !current || !view.hasMaterial || !view.members.length) return;
    const { material } = view;
    current.composition.pending = {
      body: { submissionId: crypto.randomUUID(), text: material },
      material,
    };
    void submit(current);
  }

  return {
    open,
    close() {
      navigation += 1;
      current?.controller.abort();
      current = undefined;
    },
    select,
    getSnapshot: () => view,
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    edit,
    toggle,
    send,
    stop,
    useExample: () =>
      edit(
        prefixFor(
          view.selected.length ? view.selected : view.members.map(({ id }) => id),
          view.members,
        ) + SAMPLE_TEXT,
      ),
  };
}
