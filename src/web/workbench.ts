import {
  type BotId,
  RUN_TIMEOUT_MS,
  type SubmitRun,
  type ThreadSnapshot,
  type Workspace,
} from "../contracts.js";
import { applyEvent, applyReceipt, createClient, RequestError, readEvents } from "./client.js";
import { createMockFetch, SAMPLE_TEXT } from "./mock.js";

const backoff = [1200, 2000, 3200, 5000];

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

// The existing transport loop keeps ownership of the connection and pending receipt.
// React subscribes to published view snapshots rather than owning the SSE lifecycle.
export function createWorkbench(fixture: string) {
  const client = createClient(createMockFetch(fixture));
  let connection: Connection = "loading";
  let workspace: Workspace | undefined;
  let snapshot: ThreadSnapshot | undefined;
  let pending: SubmitRun | undefined;
  let note = "";
  let material = "";
  let scrollRequest = 0;
  let selected: BotId[] = [];
  const listeners = new Set<() => void>();

  function readView() {
    const run = snapshot?.latestRun;
    const activeId = run?.status === "running" ? (run.activeBotId ?? run.botIds[0]) : undefined;
    const active = workspace?.bots.find(({ id }) => id === activeId);
    const last =
      run && snapshot?.messages.filter((entry) => entry.author === "bot" && entry.runId === run.id);
    const turn =
      run?.status === "running" && run.activeBotId === null && last?.length ? undefined : active;
    const draft = snapshot?.drafts.find(
      ({ runId, botId }) => runId === run?.id && botId === turn?.id,
    );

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
      notice.action = ["重试", () => void open()];
    } else if (connection === "sending") notice.title = "正在交给收件岗位";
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
      notice.action = ["核对发送", () => void submit()];
    } else if (run?.status === "failed") {
      notice.title = "这次没完成";
      notice.detail =
        run.reason === "timeout"
          ? "等了 90 秒，接力还没结束。材料已保留。"
          : "接力提前停下了。材料已保留。";
      notice.style = "failed";
      const runId = run.id;
      notice.action = [
        "重试",
        () => {
          pending = { submissionId: crypto.randomUUID(), retryRunId: runId };
          void submit();
        },
      ];
    } else if (run?.status === "completed") {
      notice.title = "接力完成";
      notice.style = "completed";
    } else if (turn && !draft?.text) notice.title = `${turn.name}正在思考`;
    else if (run?.status === "running" && !turn) {
      notice.title = last?.length === run.botIds.length ? "正在保存结果" : "正在交接";
    }

    return {
      bots: workspace?.bots,
      snapshot,
      turn,
      draft,
      notice,
      material,
      selected,
      note,
      locked: connection !== "ready" || run?.status === "running" || Boolean(pending),
      scrollRequest,
    };
  }

  let view = readView();
  function render() {
    view = readView();
    for (const listener of listeners) listener();
  }

  async function open() {
    connection = "loading";
    render();
    try {
      workspace = await client.workspace();
      selected = workspace.bots.map(({ id }) => id);
      snapshot = await client.snapshot(workspace.defaultThreadId);
      connection = "ready";
      render();
      if (snapshot.latestRun?.status === "running") void follow();
    } catch {
      connection = "offline";
      render();
    }
  }

  async function submit() {
    if (!workspace || !snapshot || !pending || connection !== "ready") return;
    connection = "sending";
    note = "";
    scrollRequest += 1;
    render();
    let sent = false;
    let busy = false;
    try {
      const receipt = await client.submit(workspace.defaultThreadId, pending);
      snapshot = applyReceipt(snapshot, receipt);
      if ("text" in pending) material = "";
      pending = undefined;
      sent = true;
    } catch (error) {
      if (error instanceof RequestError && error.status < 500) {
        pending = undefined;
        busy = error.status === 409;
        note =
          error.status === 422
            ? "材料里有无法识别的岗位提及。收件岗位可以直接在下方点选。"
            : busy
              ? "这条线程已有新进度，正在核对。"
              : "材料没有送达，已为你保留。";
      }
    }
    connection = "ready";
    render();
    if (sent || busy) void follow(true);
  }

  async function resume() {
    if (connection !== "lost") return;
    connection = "recovering";
    render();
    await follow(true);
  }

  async function follow(refresh = false) {
    if (!workspace || !snapshot) return;
    const threadId = workspace.defaultThreadId;
    const observationWindow = AbortSignal.timeout(RUN_TIMEOUT_MS + 10_000);
    let cursorExpired = false;
    for (let attempt = 0; attempt <= backoff.length; attempt += 1) {
      const controller = new AbortController();
      let deadline: number | undefined;
      const touch = () => {
        window.clearTimeout(deadline);
        deadline = window.setTimeout(() => controller.abort(), 24_000);
      };
      try {
        if (refresh) {
          snapshot = await client.snapshot(threadId);
          refresh = false;
          if (note === "这条线程已有新进度，正在核对。") note = "";
          render();
        }
        if (snapshot.latestRun?.status !== "running") {
          connection = "ready";
          render();
          if (cursorExpired) {
            // Use the refreshed cursor even when the snapshot already contains the result.
            // Failure to open that stream does not hide a committed terminal state.
            touch();
            const response = await client
              .events(threadId, snapshot.eventCursor, controller.signal)
              .catch(() => null);
            await response?.body?.cancel().catch(() => undefined);
          }
          return;
        }

        touch();
        const response = await client.events(
          threadId,
          snapshot.eventCursor,
          AbortSignal.any([controller.signal, observationWindow]),
        );
        const count = await readEvents(
          response,
          (event) => {
            if (!snapshot) return false;
            if (event.id <= snapshot.eventCursor) return true;
            snapshot = applyEvent(snapshot, event);
            connection = "ready";
            render();
            return snapshot.latestRun?.status === "running";
          },
          touch,
        );
        if (snapshot.latestRun?.status !== "running") return;
        cursorExpired = count === 0;
      } catch {
        // A broken transport may have lost the final event across a service restart.
        // Check the snapshot even when the break was not an expired cursor.
      } finally {
        window.clearTimeout(deadline);
        controller.abort();
      }
      const wait = backoff[attempt];
      if (wait === undefined) break;
      refresh = true;
      connection = cursorExpired ? "recovering" : "reconnecting";
      render();
      await new Promise((resolve) => window.setTimeout(resolve, wait));
    }
    connection = "lost";
    render();
  }

  function edit(text: string) {
    material = text;
    note = "";
    render();
  }

  function toggle(id: BotId) {
    if (view.locked) return;
    if (selected.includes(id) && selected.length === 1) note = "至少保留一位收件岗位。";
    else {
      selected = selected.includes(id) ? selected.filter((bot) => bot !== id) : [...selected, id];
      note = "";
    }
    render();
  }

  function send() {
    if (view.locked || !workspace || !material.trim()) return;
    const mentions = workspace.bots
      .filter(({ id }) => selected.includes(id))
      .map(({ mention }) => mention);
    if (!mentions.length) return;
    pending = { submissionId: crypto.randomUUID(), text: `${mentions.join(" ")}\n${material}` };
    void submit();
  }

  return {
    open,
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
    useExample: () => edit(SAMPLE_TEXT),
  };
}
