import {
  type Bot,
  type BotId,
  type Page,
  RUN_TIMEOUT_MS,
  type SubmitRun,
  type ThreadSnapshot,
  type Workspace,
} from "../contracts.js";
import { applyEvent, applyReceipt, createClient, RequestError, readEvents } from "./client.js";
import { createMockFetch, SAMPLE_TEXT } from "./mock.js";

const fixture = new URLSearchParams(location.search).get("fixture") ?? "success";
const client = createClient(createMockFetch(fixture));
const backoff = [1200, 2000, 3200, 5000];

function node<T extends HTMLElement = HTMLElement>(id: string) {
  const element = document.getElementById(id);
  if (!element) throw new Error(`Missing ${id}`);
  return element as T;
}

function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  className = "",
  text = "",
): HTMLElementTagNameMap[K] {
  const element = document.createElement(tag);
  element.className = className;
  if (text) element.textContent = text;
  return element;
}

const thread = node("thread");
const messages = node("messages");
const status = node("run-status");
const composer = node<HTMLFormElement>("composer");
const material = node<HTMLTextAreaElement>("material");
const send = node<HTMLButtonElement>("send");
const example = node<HTMLButtonElement>("example");
const recipients = node<HTMLFieldSetElement>("recipient-field");
const route = node("route");
const announcement = node("announcement");
const composerNote = node("composer-note");

type Connection =
  | "loading"
  | "offline"
  | "ready"
  | "sending"
  | "reconnecting"
  | "recovering"
  | "lost";
let connection: Connection = "loading";
let workspace: Workspace | undefined;
let snapshot: ThreadSnapshot | undefined;
let renderedPage: Page | null | undefined;
let pending: SubmitRun | undefined;
let note = "";
let forceScroll = false;
const selection = new Map<BotId, HTMLInputElement>();

function avatar(bot: Bot) {
  const mark = el("span", `avatar ${bot.id}`, bot.name.slice(0, 1));
  mark.setAttribute("aria-hidden", "true");
  return mark;
}

function initRoles(bots: Workspace["bots"]) {
  route.replaceChildren();
  node("recipients").replaceChildren();
  selection.clear();
  for (const [index, bot] of bots.entries()) {
    const step = el("li", `step ${bot.id}`);
    step.dataset.bot = bot.id;
    if (index) {
      const arrow = el("span", "route-arrow", "→");
      arrow.setAttribute("aria-hidden", "true");
      step.append(arrow);
    }
    step.append(avatar(bot), el("span", "role-name", bot.name));
    route.append(step);

    const chip = el("label", `recipient ${bot.id}`);
    const check = el("input");
    check.type = "checkbox";
    check.checked = true;
    check.addEventListener("change", () => {
      if (![...selection.values()].some(({ checked }) => checked)) {
        check.checked = true;
        note = "至少保留一位收件岗位。";
      } else note = "";
      renderComposer();
    });
    selection.set(bot.id, check);
    chip.append(check, el("span", "recipient-name", bot.name));
    node("recipients").append(chip);
  }
}

function renderComposer() {
  const active = snapshot?.latestRun?.status === "running";
  const hasPage = Boolean(snapshot?.page);
  const locked = connection !== "ready" || active || Boolean(pending);
  material.disabled = locked;
  send.disabled = locked || !material.value.trim();
  recipients.disabled = locked;
  example.disabled = locked;
  example.hidden = Boolean(snapshot?.messages.length) || Boolean(material.value);
  node("material-label").textContent = hasPage ? "补充材料或修改简报" : "工作材料";
  material.placeholder = hasPage ? "告诉简报整理，只改哪一处…" : "贴上会议纪要、排期或几条进展…";
  composerNote.textContent = note;
  composerNote.hidden = !note;
}

function originalText(text: string) {
  const end = text.indexOf("\n");
  if (end < 0 || !workspace) return text;
  const header = text.slice(0, end);
  const [first, second] = workspace.bots;
  return [first.mention, second.mention, `${first.mention} ${second.mention}`].includes(header)
    ? text.slice(end + 1)
    : text;
}

function message(text: string, bot?: Bot, draft = false) {
  const item = el("li", bot ? `message from-bot ${bot.id}` : "message from-user");
  const label = el("div", "message-name");
  if (bot) label.append(avatar(bot));
  label.append(el("span", "", bot?.name ?? "你"));
  if (draft) label.append(el("span", "draft-label", "正在回复"));
  item.append(label, el("div", "message-text", text));
  return item;
}

function renderThread() {
  const followTail =
    forceScroll || thread.scrollHeight - thread.clientHeight - thread.scrollTop < 75;
  forceScroll = false;
  const bots = workspace?.bots;
  const run = snapshot?.latestRun;
  const activeId = run?.status === "running" ? (run.activeBotId ?? run.botIds[0]) : undefined;
  const active = bots?.find(({ id }) => id === activeId);
  const last =
    run && snapshot?.messages.filter((entry) => entry.author === "bot" && entry.runId === run.id);
  const turn =
    run?.status === "running" && run.activeBotId === null && last?.length ? undefined : active;
  const draft = snapshot?.drafts.find(
    ({ runId, botId }) => runId === run?.id && botId === turn?.id,
  );

  if (snapshot?.messages.length) {
    const previousDraft = messages.querySelector<HTMLElement>("[data-draft]")?.dataset.draft;
    node("intro").hidden = true;
    messages.hidden = false;
    messages.replaceChildren(
      ...snapshot.messages.map((entry) =>
        entry.author === "user"
          ? message(originalText(entry.text))
          : message(
              entry.text,
              bots?.find(({ id }) => id === entry.botId),
            ),
      ),
    );
    if (draft?.text && turn) {
      const reply = message(draft.text, turn, true);
      reply.dataset.draft = `${draft.runId}:${turn.id}`;
      reply.toggleAttribute("data-enter", reply.dataset.draft !== previousDraft);
      messages.append(reply);
    }
  } else {
    node("intro").hidden = false;
    messages.hidden = true;
  }

  for (const step of route.querySelectorAll<HTMLLIElement>(".step")) {
    const id = step.dataset.bot;
    step.classList.toggle("current", run?.status === "running" && turn?.id === id);
    step.classList.toggle(
      "done",
      Boolean(last?.some((entry) => entry.author === "bot" && entry.botId === id)),
    );
    if (step.classList.contains("current")) step.setAttribute("aria-current", "step");
    else step.removeAttribute("aria-current");
  }

  let title = "";
  let detail = "";
  let style = "waiting";
  let action: [string, () => void] | undefined;
  if (connection === "loading") title = "正在打开工作台";
  else if (connection === "offline") {
    title = "没能打开工作台";
    detail = "请检查连接后再试。";
    style = "failed";
    action = ["重试", () => void open()];
  } else if (connection === "sending") title = "正在交给收件岗位";
  else if (connection === "reconnecting" || connection === "recovering") {
    title = connection === "recovering" ? "正在找回最新进度" : "正在重新连接";
    detail = `${turn ? `${turn.name}正在处理。` : "接力不会因为断线而停止。"}不用再发一遍。`;
    style = "connection";
  } else if (connection === "lost") {
    title = "这次没完成";
    detail = "暂时看不到最新进度。可以重试连接，不会重复发送。";
    style = "failed";
    action = ["重试连接", () => void resume()];
  } else if (pending) {
    title = "还不能确认是否送达";
    detail = "材料已保留。可以核对刚才的发送，不会重复创建接力。";
    style = "failed";
    action = ["核对发送", () => void submit()];
  } else if (run?.status === "failed") {
    title = "这次没完成";
    detail =
      run.reason === "timeout"
        ? "等了 90 秒，接力还没结束。材料已保留。"
        : "接力提前停下了。材料已保留。";
    style = "failed";
    const runId = run.id;
    action = [
      "重试",
      () => {
        pending = { submissionId: crypto.randomUUID(), retryRunId: runId };
        void submit();
      },
    ];
  } else if (run?.status === "completed") {
    title = "接力完成";
    style = "completed";
  } else if (turn && !draft?.text) title = `${turn.name}正在思考`;
  else if (run?.status === "running" && !turn) {
    title = last?.length === run.botIds.length ? "正在保存结果" : "正在交接";
  }

  const signature = JSON.stringify([title, detail, style, action?.[0], turn?.id]);
  if (status.dataset.signature !== signature) {
    status.dataset.signature = signature;
    status.hidden = !title;
    status.className = `run-status ${style}`;
    const state =
      connection === "ready" && run?.status === "failed" && run.reason === "timeout" && !pending
        ? "timeout"
        : connection;
    status.dataset.state = state;
    const mark = el(
      "span",
      "state-mark",
      style === "completed" ? "✓" : style === "failed" && state !== "timeout" ? "!" : "",
    );
    mark.setAttribute("aria-hidden", "true");
    const copy = el("div", "status-copy");
    copy.append(el("strong", "", title));
    if (detail) copy.append(el("p", "", detail));
    status.replaceChildren(style === "waiting" && turn ? avatar(turn) : mark, copy);
    if (action) {
      const retry = el("button", "retry", action[0]);
      retry.type = "button";
      retry.addEventListener("click", action[1]);
      status.append(retry);
    }
  }
  const spoken = [title || (draft?.text && turn ? `${turn.name}正在回复` : ""), detail]
    .filter(Boolean)
    .join("。 ");
  if (announcement.textContent !== spoken) announcement.textContent = spoken;
  if (followTail) thread.scrollTop = thread.scrollHeight;
}

function renderPage(page: Page | null) {
  if (renderedPage === page) return;
  const previousBlocks = new Map(renderedPage?.blocks.map(({ id, text }) => [id, text]));
  renderedPage = page;
  const paper = node("paper");
  const blocks = node("page-blocks");
  node("page-status").textContent = page ? "已保存" : "尚未生成";
  node("paper-subtitle").textContent = page
    ? "根据此线程的工作材料整理"
    : "接力结束后，成果会留在这一页。";
  node("paper-footer").hidden = !page;
  blocks.replaceChildren();
  if (!page) {
    for (const [heading, text] of [
      ["已确认", "有依据的进展留在这里。"],
      ["待确认", "还缺的信息和冲突日期另列。"],
    ] as const) {
      const section = el("section", "page-section placeholder");
      section.append(
        el("h4", heading === "已确认" ? "confirmed" : "open", heading),
        el("p", "", text),
      );
      blocks.append(section);
    }
    return;
  }

  paper.dataset.pageId = page.id;
  paper.dataset.version = String(page.version);
  let heading: string | undefined;
  let section: HTMLElement | undefined;
  for (const block of page.blocks) {
    // Optional plain-text section labels; all other text is literal, with no inferred claims.
    const label = /^(已确认(?:进展)?|待确认(?:事项)?)(?:[：:][ \t]*|[ \t]*\r?\n)/u.exec(block.text);
    const nextHeading = label?.[1]?.startsWith("已确认") ? "已确认" : label ? "待确认" : undefined;
    if (!section || nextHeading !== heading) {
      heading = nextHeading;
      section = el("section", "page-section");
      if (heading) section.append(el("h4", heading === "已确认" ? "confirmed" : "open", heading));
      blocks.append(section);
    }
    const paragraph = el("p", "page-block", label ? block.text.slice(label[0].length) : block.text);
    paragraph.dataset.blockId = block.id;
    if (previousBlocks.has(block.id) && previousBlocks.get(block.id) !== block.text) {
      paragraph.setAttribute("data-updated", "");
      paragraph.addEventListener("animationend", () => paragraph.removeAttribute("data-updated"), {
        once: true,
      });
    }
    section.append(paragraph);
  }
}

function render() {
  renderThread();
  renderComposer();
  renderPage(snapshot?.page ?? null);
}

async function open() {
  connection = "loading";
  render();
  try {
    workspace = await client.workspace();
    initRoles(workspace.bots);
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
  forceScroll = true;
  render();
  let sent = false;
  let busy = false;
  try {
    const receipt = await client.submit(workspace.defaultThreadId, pending);
    snapshot = applyReceipt(snapshot, receipt);
    if ("text" in pending) material.value = "";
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

material.addEventListener("input", () => {
  note = "";
  renderComposer();
});
example.addEventListener("click", () => {
  material.value = SAMPLE_TEXT;
  renderComposer();
  material.focus();
});
composer.addEventListener("submit", (event) => {
  event.preventDefault();
  if (send.disabled || !workspace) return;
  const mentions = workspace.bots
    .filter(({ id }) => selection.get(id)?.checked)
    .map(({ mention }) => mention);
  if (!mentions.length) return;
  pending = { submissionId: crypto.randomUUID(), text: `${mentions.join(" ")}\n${material.value}` };
  void submit();
});

const shell = document.querySelector<HTMLElement>(".shell");
const views = document.querySelectorAll<HTMLButtonElement>(".mobile-nav button");
for (const button of views) {
  button.addEventListener("click", () => {
    if (!shell) return;
    shell.dataset.view = button.dataset.view;
    for (const view of views) {
      if (view === button) view.setAttribute("aria-current", "true");
      else view.removeAttribute("aria-current");
    }
  });
}

void open();
