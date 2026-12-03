// The chat shell adapts elie222/rakazo@903a9e3 apps/web/src/pages/shell/chat/
// {chat-column,chat-header}.tsx (Apache-2.0): keep the floating center pill,
// scroll-under transcript and bottom composer, now bound to the selected group.
import { Check, CircleAlert, FileText, PanelLeft, Radio, Settings, Sparkles } from "lucide-react";
import { useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from "react";
import { createRoot } from "react-dom/client";
import { type Bot, type Group, httpEndpoints } from "../contracts.js";
import { AccessEntry } from "./access-entry.js";
import { ApiError, createApi } from "./api.js";
import { BotAvatar, GroupAvatar } from "./bot-avatar.js";
import { BriefingPage } from "./briefing-page.js";
import { Composer } from "./composer.js";
import { BotDialog, GroupDialog, GroupsSidebar } from "./groups-ui.js";
import { MessageView } from "./message-view.js";
import { createWorkbench, type RunNotice } from "./workbench.js";
import "./workbench.css";

const tokenKey = "mini-grokbot.access-token";

function storedCredential() {
  try {
    return localStorage.getItem(tokenKey) ?? "";
  } catch {
    return "";
  }
}

function rememberCredential(token: string) {
  try {
    if (token) localStorage.setItem(tokenKey, token);
    else localStorage.removeItem(tokenKey);
  } catch {
    // Browser storage can be unavailable; this session can still use the credential.
  }
}

function canSendCredential(token: string) {
  const authorization = `Bearer ${token}`;
  if (!httpEndpoints.workspace.request.headers.safeParse({ authorization }).success) return false;
  try {
    new Headers({ authorization });
    return true;
  } catch {
    return false;
  }
}

const problems: Record<string, string> = {
  bot_name_taken: "这个 Bot 名字已被使用，请换一个。",
  bot_not_found: "这个 Bot 已不在工作区。",
  bot_busy: "这个 Bot 正在接力，结束后再移除。",
  bot_unavailable: "选中的 Bot 已不可用，请重新选择成员。",
  thread_busy: "群组正在接力，结束后再修改成员。",
  group_not_found: "这个群组已不在工作区。",
};

type Overlay = { kind: "bot"; bot?: Bot } | { kind: "group"; group?: Group };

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
          <BotAvatar bot={turn} />
        ) : (
          <Icon size={18} aria-hidden="true" className={`mt-px shrink-0 ${color}`} />
        )}
        <div className="min-w-0 wrap-anywhere">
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

function Workbench({ request, credential }: { request: typeof fetch; credential?: string }) {
  const [{ api, workbench }] = useState(() => {
    const api = createApi(request, credential);
    return { api, workbench: createWorkbench(api) };
  });
  const view = useSyncExternalStore(workbench.subscribe, workbench.getSnapshot);
  const { snapshot, bots, group, groups, members, isDefault, notice, turn, draft } = view;
  const thread = useRef<HTMLElement>(null);
  const dialog = useRef<HTMLDialogElement>(null);
  const drawer = useRef<HTMLDialogElement>(null);
  const [overlay, setOverlay] = useState<Overlay>();
  const tail = useRef(true);
  const lastScrollRequest = useRef(0);
  const hasMessages = Boolean(snapshot?.messages.length);
  const hasSnapshot = Boolean(snapshot);

  useEffect(() => {
    void workbench.open();
    return workbench.close;
  }, [workbench]);
  useEffect(() => {
    if (credential && hasSnapshot) rememberCredential(credential);
  }, [credential, hasSnapshot]);

  async function save(change: () => Promise<string | undefined>) {
    let id: string | undefined;
    try {
      id = await change();
    } catch (error) {
      throw new Error(
        (error instanceof ApiError && problems[error.code]) || "未能保存更改，请稍后再试。",
      );
    }
    await workbench.open(id ?? workbench.getSnapshot().group?.id);
  }

  // Any commit can change the tail height (including composer growth during editing).
  useLayoutEffect(() => {
    const region = thread.current;
    if (region && (tail.current || lastScrollRequest.current !== view.scrollRequest)) {
      region.scrollTop = region.scrollHeight;
      tail.current = true;
    }
    lastScrollRequest.current = view.scrollRequest;
  });

  if (!groups.length) {
    return (
      <main className="grid min-h-full place-items-center bg-background p-4">
        <Status notice={notice} turn={undefined} />
      </main>
    );
  }

  return (
    <div className="flex h-full min-w-0">
      <GroupsSidebar
        groups={groups}
        bots={bots}
        activeId={group?.id}
        drawerRef={drawer}
        onSelect={(id) => {
          if (id !== group?.id) void workbench.select(id);
        }}
        onCreateGroup={() => setOverlay({ kind: "group" })}
        onCreateBot={() => setOverlay({ kind: "bot" })}
        onEditBot={(bot) => setOverlay({ kind: "bot", bot })}
      />
      <main className="relative isolate flex h-full min-h-0 min-w-0 flex-1 flex-col bg-background">
        <div
          aria-hidden="true"
          className="chat-top-fade pointer-events-none absolute inset-x-0 top-0 z-[5]"
        />
        <header className="pointer-events-none absolute inset-x-0 top-0 z-10 grid grid-cols-[minmax(36px,1fr)_minmax(0,auto)_minmax(36px,1fr)] items-center gap-2 px-3 pt-3 pb-3 md:grid-cols-[minmax(0,1fr)_minmax(0,50%)_minmax(0,1fr)] md:px-[22px]">
          <button
            type="button"
            aria-haspopup="dialog"
            aria-label="打开群组侧栏"
            onClick={() => drawer.current?.showModal()}
            className="pointer-events-auto col-start-1 row-start-1 grid size-9 place-items-center rounded-full border border-border bg-background text-foreground hover:bg-accent md:hidden"
          >
            <PanelLeft size={17} aria-hidden="true" />
          </button>
          <button
            type="button"
            aria-haspopup="dialog"
            aria-label={group ? `群组设置：${group.name}` : "群组设置"}
            disabled={!snapshot || !group}
            title={group ? `${group.name} · 群组设置` : undefined}
            onClick={() => group && setOverlay({ kind: "group", group })}
            className="pointer-events-auto col-start-2 row-start-1 inline-flex min-h-9 min-w-0 max-w-full items-center justify-self-center gap-1.5 rounded-full bg-muted px-2 py-1 text-body-lg font-medium hover:bg-accent sm:min-h-10 sm:gap-2 sm:px-3"
          >
            <GroupAvatar members={members} />
            <span className="truncate" dir="auto">
              {group?.name ?? "接力对话"}
            </span>
            {group ? (
              <Settings size={14} aria-hidden="true" className="shrink-0 text-muted-foreground" />
            ) : null}
          </button>
          <button
            type="button"
            aria-haspopup="dialog"
            aria-label="我的简报"
            title="我的简报"
            onClick={() => dialog.current?.showModal()}
            className="pointer-events-auto col-start-3 row-start-1 flex min-h-9 min-w-9 items-center justify-center gap-1.5 justify-self-end rounded-full border border-border bg-background px-2 text-foreground hover:bg-accent sm:px-3"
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
                    text={entry.text}
                    botId={entry.author === "bot" ? entry.botId : undefined}
                    bot={
                      entry.author === "bot"
                        ? snapshot.bots.find(({ id }) => id === entry.botId)
                        : undefined
                    }
                  />
                ))}
                {draft?.text && turn ? (
                  <MessageView
                    key={draft.botId}
                    text={draft.text}
                    botId={draft.botId}
                    bot={turn}
                    streaming
                  />
                ) : null}
              </ol>
            ) : snapshot ? (
              <div className="m-auto w-full max-w-[30rem] py-6 text-center">
                <div className="mb-6 flex items-center justify-center gap-3" aria-hidden="true">
                  {isDefault && members.length > 0 && members.length <= 3 ? (
                    members.map((bot) => <BotAvatar key={bot.id} bot={bot} size={54} />)
                  ) : (
                    <GroupAvatar members={members} size={64} />
                  )}
                </div>
                <h1
                  dir="auto"
                  className="text-heading1 font-semibold wrap-anywhere sm:text-display"
                >
                  {isDefault ? "把工作进展整理成一页" : snapshot.name}
                </h1>
                <p className="mx-auto mt-3 max-w-[24rem] px-1 text-body-lg text-muted-foreground">
                  {!members.length
                    ? "这个群组还没有成员，可以在群组设置中添加。"
                    : isDefault
                      ? "贴入手头的记录。统筹先理清进展，简报整理再区分已确认和待确认。"
                      : "输入 @ 选择要回复的 Bot，只有被提及的成员会参与接力。"}
                </p>
              </div>
            ) : null}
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
          key={group?.id}
          bots={members}
          material={view.material}
          selected={view.selected}
          note={view.note}
          locked={view.locked}
          running={view.running}
          stopping={view.stopping}
          hasPage={Boolean(snapshot?.page)}
          showExample={isDefault && members.length > 0 && !hasMessages && !view.material}
          defaultRecipients={isDefault}
          onChange={workbench.edit}
          onToggle={workbench.toggle}
          onExample={workbench.useExample}
          onSend={workbench.send}
          onStop={workbench.stop}
        />
        <dialog
          ref={dialog}
          aria-label="我的简报"
          className="fixed inset-0 m-0 h-dvh max-h-none w-full max-w-none bg-card text-foreground"
        >
          <BriefingPage
            page={snapshot?.page ?? null}
            groupName={isDefault ? undefined : group?.name}
            onClose={() => dialog.current?.close()}
          />
        </dialog>
      </main>
      {overlay?.kind === "group" ? (
        <GroupDialog
          {...(overlay.group ? { group: overlay.group } : {})}
          bots={bots}
          onClose={() => setOverlay(undefined)}
          onSave={(body) =>
            save(
              async () =>
                (
                  await (overlay.group
                    ? api.updateGroup(overlay.group.id, body)
                    : api.createGroup(body))
                ).id,
            )
          }
        />
      ) : overlay?.kind === "bot" ? (
        <BotDialog
          {...(overlay.bot ? { bot: overlay.bot } : {})}
          onClose={() => setOverlay(undefined)}
          onSave={(body) =>
            save(async () => {
              if (overlay.bot) await api.updateBot(overlay.bot.id, body);
              else await api.createBot(body);
              return undefined;
            })
          }
          {...(overlay.bot
            ? {
                onDelete: () =>
                  save(async () => {
                    if (overlay.bot) await api.deleteBot(overlay.bot.id);
                    return undefined;
                  }),
              }
            : {})}
        />
      ) : null}
    </div>
  );
}

function Access() {
  const [{ credential, denied }, setAccess] = useState(() => {
    const saved = storedCredential();
    if (!saved || canSendCredential(saved)) return { credential: saved, denied: false };
    rememberCredential("");
    return { credential: "", denied: true };
  });
  if (!credential) {
    return (
      <AccessEntry
        denied={denied}
        onSubmit={(token) => {
          setAccess(
            canSendCredential(token)
              ? { credential: token, denied: false }
              : { credential: "", denied: true },
          );
        }}
      />
    );
  }
  const request: typeof fetch = async (input, init) => {
    const response = await fetch(input, init);
    if (response.status === 401) {
      if (storedCredential() === credential) rememberCredential("");
      setAccess((state) =>
        state.credential === credential ? { credential: "", denied: true } : state,
      );
    }
    return response;
  };
  return <Workbench request={request} credential={credential} />;
}

const root = document.getElementById("root");
if (root) {
  const system = matchMedia("(prefers-color-scheme: light)");
  const applyTheme = () => {
    document.documentElement.dataset.theme = system.matches ? "light" : "dark";
  };
  applyTheme();
  system.addEventListener("change", applyTheme);
  const app = createRoot(root);
  const fixture = new URLSearchParams(location.search).get("fixture");
  if (import.meta.env.DEV && fixture) {
    void import("./mock.js").then(({ createMockFetch }) => {
      app.render(<Workbench request={createMockFetch(fixture)} />);
    });
  } else app.render(<Access />);
}
