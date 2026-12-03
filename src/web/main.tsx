// The chat shell adapts elie222/rakazo@903a9e3 apps/web/src/pages/shell/chat/
// {chat-column,chat-header}.tsx (Apache-2.0): keep the floating center pill,
// scroll-under transcript and bottom composer, with only two roles and one Page.
import { Check, CircleAlert, FileText, Radio, Sparkles } from "lucide-react";
import { useLayoutEffect, useRef, useSyncExternalStore } from "react";
import { createRoot } from "react-dom/client";
import type { Bot, Workspace } from "../contracts.js";
import { BotAvatar, GroupAvatar } from "./bot-avatar.js";
import { BriefingPage } from "./briefing-page.js";
import { Composer } from "./composer.js";
import { MessageView } from "./message-view.js";
import { createWorkbench, type RunNotice } from "./workbench.js";
import "./workbench.css";

const workbench = createWorkbench(new URLSearchParams(location.search).get("fixture") ?? "success");

function originalText(text: string, bots: Workspace["bots"] | undefined) {
  const end = text.indexOf("\n");
  if (end < 0 || !bots) return text;
  const [first, second] = bots;
  if (!first || !second) return text;
  return [first.mention, second.mention, `${first.mention} ${second.mention}`].includes(
    text.slice(0, end),
  )
    ? text.slice(end + 1)
    : text;
}

function Status({ notice, turn }: { notice: RunNotice; turn: Bot | undefined }) {
  if (!notice.title) return null;
  const { title, detail, style, action } = notice;
  const Icon =
    style === "completed"
      ? Check
      : style === "failed"
        ? CircleAlert
        : style === "connection"
          ? Radio
          : Sparkles;
  const color =
    style === "completed"
      ? "text-success"
      : style === "failed"
        ? "text-warning"
        : "text-status-working";
  return (
    <div
      data-run-status={style}
      className={`flex w-fit max-w-full flex-wrap items-center gap-x-3 gap-y-2 rounded-2xl px-3 py-2 text-body-sm ${detail ? "bg-muted" : ""}`}
    >
      <div className="flex min-w-0 items-start gap-2">
        {style === "waiting" && turn ? (
          <BotAvatar id={turn.id} />
        ) : (
          <Icon size={18} aria-hidden="true" className={`mt-px shrink-0 ${color}`} />
        )}
        <div>
          <strong className={`font-semibold ${style === "completed" ? color : ""}`}>{title}</strong>
          {detail ? <p className="mt-0.5 text-muted-foreground">{detail}</p> : null}
        </div>
      </div>
      {action ? (
        <button
          type="button"
          onClick={action[1]}
          className="rounded-full border border-input px-3 py-1.5 text-foreground hover:bg-accent"
        >
          {action[0]}
        </button>
      ) : null}
    </div>
  );
}

function Workbench() {
  const view = useSyncExternalStore(workbench.subscribe, workbench.getSnapshot);
  const { snapshot, bots, notice, turn, draft } = view;
  const thread = useRef<HTMLElement>(null);
  const dialog = useRef<HTMLDialogElement>(null);
  const tail = useRef(true);
  const lastScrollRequest = useRef(0);
  const hasMessages = Boolean(snapshot?.messages.length);

  // Any commit can change the tail height (including composer growth during editing).
  useLayoutEffect(() => {
    const region = thread.current;
    if (region && (tail.current || lastScrollRequest.current !== view.scrollRequest)) {
      region.scrollTop = region.scrollHeight;
      tail.current = true;
    }
    lastScrollRequest.current = view.scrollRequest;
  });

  return (
    <main className="relative isolate flex h-full min-h-0 min-w-0 flex-col bg-background">
      <div
        aria-hidden="true"
        className="chat-top-fade pointer-events-none absolute inset-x-0 top-0 z-[5]"
      />
      <header className="pointer-events-none absolute inset-x-0 top-0 z-10 grid grid-cols-[1fr_minmax(0,auto)_1fr] items-center gap-2 px-3 pt-3 pb-3 md:px-[22px]">
        <span className="col-start-2 inline-flex min-h-9 min-w-0 items-center gap-2 rounded-full bg-muted py-1 ps-1.5 pe-3.5 text-body-lg font-medium sm:min-h-10">
          <GroupAvatar /> 接力对话
        </span>
        <button
          type="button"
          aria-haspopup="dialog"
          aria-label="我的简报"
          title="我的简报"
          onClick={() => dialog.current?.showModal()}
          className="pointer-events-auto col-start-3 flex min-h-9 min-w-9 items-center justify-center gap-1.5 justify-self-end rounded-full border border-border bg-background px-2 text-foreground hover:bg-accent sm:px-3"
        >
          <FileText size={17} strokeWidth={1.7} aria-hidden="true" />
          <span className="hidden text-body-sm sm:inline">我的简报</span>
        </button>
      </header>

      <section
        ref={thread}
        aria-label="对话记录"
        className="rk-scroll min-h-0 flex-1 overflow-y-auto overscroll-contain pt-[var(--chat-top-clearance)]"
        onScroll={(event) => {
          const { scrollHeight, clientHeight, scrollTop } = event.currentTarget;
          tail.current = scrollHeight - clientHeight - scrollTop < 75;
        }}
      >
        <div className="mx-auto flex min-h-full w-full max-w-[60rem] flex-col px-3 pb-4 sm:px-6 sm:pb-6">
          {hasMessages ? (
            <ol aria-label="消息" className="flex min-w-0 flex-col gap-4 sm:gap-5">
              {snapshot?.messages.map((entry) => (
                <MessageView
                  key={entry.id}
                  text={entry.author === "user" ? originalText(entry.text, bots) : entry.text}
                  bot={
                    entry.author === "bot" ? bots?.find(({ id }) => id === entry.botId) : undefined
                  }
                />
              ))}
              {draft?.text && turn ? (
                <MessageView key={draft.botId} text={draft.text} bot={turn} streaming />
              ) : null}
            </ol>
          ) : (
            <div className="m-auto w-full max-w-[30rem] py-6 text-center">
              <div className="mb-6 flex items-center justify-center gap-3" aria-hidden="true">
                <BotAvatar id="chief-of-staff" size={54} />
                <BotAvatar id="briefing-analyst" size={54} />
              </div>
              <h1 className="text-heading1 font-semibold sm:text-display">把工作进展整理成一页</h1>
              <p className="mx-auto mt-3 max-w-[24rem] px-1 text-body-lg text-muted-foreground">
                贴入手头的记录。统筹先理清进展，简报整理再区分已确认和待确认。
              </p>
            </div>
          )}
          <div className={hasMessages ? "mt-4" : "self-center"}>
            <Status notice={notice} turn={turn} />
          </div>
        </div>
      </section>

      <p className="sr-only" role="status">
        {[notice.title || (draft?.text && turn ? `${turn.name}正在回复` : ""), notice.detail]
          .filter(Boolean)
          .join("。 ")}
      </p>
      <Composer
        bots={bots}
        material={view.material}
        selected={view.selected}
        note={view.note}
        locked={view.locked}
        hasPage={Boolean(snapshot?.page)}
        showExample={!hasMessages && !view.material}
        onChange={workbench.edit}
        onToggle={workbench.toggle}
        onExample={workbench.useExample}
        onSend={workbench.send}
      />
      <dialog
        ref={dialog}
        aria-label="我的简报"
        className="fixed inset-0 m-0 h-dvh max-h-none w-full max-w-none bg-card text-foreground"
      >
        <BriefingPage page={snapshot?.page ?? null} onClose={() => dialog.current?.close()} />
      </dialog>
    </main>
  );
}

const root = document.getElementById("root");
if (root) {
  const system = matchMedia("(prefers-color-scheme: light)");
  const applyTheme = () => {
    document.documentElement.dataset.theme = system.matches ? "light" : "dark";
  };
  applyTheme();
  system.addEventListener("change", applyTheme);
  createRoot(root).render(<Workbench />);
  void workbench.open();
}
