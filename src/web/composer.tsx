// Adapted from elie222/rakazo@903a9e3 apps/web/src/pages/shell/composer/
// {composer,composer-parts,composer-mentions}.tsx (Apache-2.0).
// Keep its three-column composer bar, overflow field, recipient-pill styling and
// circle send action; limit the mention suggestions to the current group's roster.
// Changes for T4: adapt composer-parts.tsx's adjacent outlined Square stop button
// to the workbench tokens and keep the draft editable while the Run is active.
// T4.5 adapts apps/web/src/lib/composer/composer-enter-to-send-pref.ts (Apache-2.0):
// use the primary-pointer default without adding settings; mention selection takes priority.
import { ArrowUp, Check, Plus, Sparkles, Square } from "lucide-react";
import { useId, useLayoutEffect, useRef, useState } from "react";
import { type Bot, type BotId, botNameKey } from "../contracts.js";
import { BotAvatar } from "./bot-avatar.js";

const circle = "flex size-11 shrink-0 items-center justify-center rounded-full sm:size-9";
const mentionAtCaret = /(?<![\p{Script=Latin}\p{N}_@-])@([\p{L}\p{N}\p{M}_-]*)$/u;

export function Composer({
  bots,
  selected,
  material,
  hasMaterial,
  locked,
  running,
  stopping,
  hasPage,
  showExample,
  note,
  onChange,
  onToggle,
  onExample,
  onSend,
  onStop,
}: {
  bots: readonly Bot[];
  selected: readonly BotId[];
  material: string;
  hasMaterial: boolean;
  locked: boolean;
  running: boolean;
  stopping: boolean;
  hasPage: boolean;
  showExample: boolean;
  note: string;
  onChange: (text: string) => void;
  onToggle: (id: BotId) => void;
  onExample: () => void;
  onSend: () => void;
  onStop: () => void;
}) {
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const wasRunning = useRef(running);
  const roleTrigger = useRef<HTMLButtonElement>(null);
  const firstRole = useRef<HTMLButtonElement>(null);
  const [rolesOpen, setRolesOpen] = useState(true);
  const [caret, setCaret] = useState<number>();
  const [dismissed, setDismissed] = useState(false);
  const [highlight, setHighlight] = useState(0);
  const nextCaret = useRef<number>(undefined);
  const listId = useId();
  const rolesId = useId();
  const token =
    caret === undefined || dismissed ? null : mentionAtCaret.exec(material.slice(0, caret));
  const matches = token
    ? bots.filter(({ name }) => botNameKey(name).startsWith(botNameKey(token[1] ?? "")))
    : [];
  const active = Math.min(highlight, matches.length - 1);
  const expanded = material.includes("\n");
  const canSend = !locked && bots.length > 0 && hasMaterial;

  useLayoutEffect(() => {
    if (rolesOpen && document.activeElement === roleTrigger.current) firstRole.current?.focus();
  }, [rolesOpen]);

  useLayoutEffect(() => {
    if (wasRunning.current && !running && document.activeElement === document.body) {
      textareaRef.current?.focus({ preventScroll: true });
    }
    wasRunning.current = running;
  }, [running]);

  useLayoutEffect(() => {
    if (nextCaret.current === undefined) return;
    textareaRef.current?.focus();
    textareaRef.current?.setSelectionRange(nextCaret.current, nextCaret.current);
    nextCaret.current = undefined;
  });

  function choose(bot: Bot) {
    if (!token || caret === undefined) return;
    const before = material.slice(0, token.index);
    const after = material.slice(caret);
    const inserted = `${before}@${bot.name} `;
    nextCaret.current = inserted.length;
    setCaret(undefined);
    onChange(inserted + (after.startsWith(" ") ? after.slice(1) : after));
  }

  return (
    <form
      className="mx-auto w-full max-w-[60rem] px-3 pb-3 sm:px-6 sm:pb-6"
      onSubmit={(event) => {
        event.preventDefault();
        if (!canSend) return;
        textareaRef.current?.focus({ preventScroll: true });
        onSend();
      }}
    >
      {bots.length > 0 ? (
        <div className="mb-2 flex min-w-0 flex-wrap items-center justify-between gap-x-2 gap-y-1 px-1">
          <fieldset id={rolesId} className="min-w-0" hidden={!rolesOpen}>
            <legend className="sr-only">收件岗位</legend>
            <div className="flex flex-wrap items-center gap-1.5">
              {bots.map((bot, index) => (
                <button
                  key={bot.id}
                  ref={index === 0 ? firstRole : null}
                  type="button"
                  aria-label={bot.name}
                  aria-pressed={selected.includes(bot.id)}
                  onClick={() => onToggle(bot.id)}
                  className="inline-flex min-h-11 max-w-full items-center gap-1 rounded-full border border-border px-2 py-0.5 text-body-sm text-muted-foreground hover:bg-accent aria-pressed:bg-accent aria-pressed:text-foreground sm:min-h-8"
                >
                  <BotAvatar bot={bot} size={17} />
                  <span dir="auto" className="truncate">
                    {bot.name}
                  </span>
                  <Check
                    size={12}
                    aria-hidden="true"
                    className={selected.includes(bot.id) ? "shrink-0" : "invisible shrink-0"}
                  />
                </button>
              ))}
            </div>
          </fieldset>
          {showExample ? (
            <button
              type="button"
              disabled={locked}
              className="ms-auto inline-flex min-h-11 shrink-0 items-center gap-1.5 rounded-full px-2 text-body-sm text-muted-foreground hover:bg-accent hover:text-foreground disabled:opacity-60 sm:min-h-8"
              onClick={() => {
                onExample();
                textareaRef.current?.focus();
              }}
            >
              <Sparkles size={14} /> 用示例试一次
            </button>
          ) : null}
        </div>
      ) : null}
      {note ? (
        <p className="mb-2 px-2 text-body-sm text-warning" role="status">
          {note}
        </p>
      ) : null}
      <div
        className={`relative grid grid-cols-[auto_minmax(0,1fr)_auto] content-end items-end rounded-[26px] border border-border bg-card pe-2.5 ps-3 motion-safe:transition-colors focus-within:border-input ${
          expanded ? "gap-x-2 gap-y-2 pt-3 pb-[9px]" : "gap-x-2.5 py-[7px] sm:gap-x-3.5 sm:py-[9px]"
        }`}
      >
        <button
          ref={roleTrigger}
          type="button"
          aria-label="选择收件岗位"
          aria-controls={bots.length ? rolesId : undefined}
          aria-expanded={rolesOpen}
          disabled={!bots.length}
          onClick={() => setRolesOpen(!rolesOpen)}
          className={`${circle} col-start-1 border border-border text-muted-foreground hover:bg-accent hover:text-foreground ${expanded ? "row-start-2" : ""}`}
        >
          <Plus size={16} strokeWidth={2} aria-hidden="true" />
        </button>
        {matches.length ? (
          <div className="absolute inset-x-0 bottom-full z-20 mb-2 rounded-xl border border-border bg-popover p-2 shadow-lg">
            <p className="px-2 py-1 text-label text-muted-foreground">提及群组成员</p>
            <div
              id={listId}
              role="listbox"
              aria-label="群组成员"
              className="rk-scroll max-h-[min(16rem,32dvh)] overflow-y-auto p-0.5"
            >
              {matches.map((bot, index) => (
                <button
                  type="button"
                  role="option"
                  id={`${listId}-${index}`}
                  tabIndex={-1}
                  key={bot.id}
                  aria-selected={active === index}
                  onPointerDown={(event) => event.preventDefault()}
                  onClick={() => choose(bot)}
                  className="flex min-h-11 w-full min-w-0 items-center gap-2 rounded-lg px-2 text-start text-body-sm hover:bg-accent aria-selected:bg-accent"
                >
                  <BotAvatar bot={bot} size={22} />
                  <span dir="auto" className="truncate">
                    @{bot.name}
                  </span>
                </button>
              ))}
            </div>
          </div>
        ) : null}
        <div
          className={`flex min-w-0 self-center ${expanded ? "col-span-3 row-start-1 px-1.5" : "col-start-2"}`}
        >
          <textarea
            ref={textareaRef}
            name="chat-message"
            aria-label="工作材料"
            placeholder={
              !bots.length
                ? "先在群组设置中添加成员"
                : running
                  ? "接力进行中，可直接插话补充…"
                  : hasPage
                    ? "告诉简报整理，只改哪一处…"
                    : "贴上会议纪要、排期或几条进展…"
            }
            rows={1}
            autoComplete="off"
            dir="auto"
            value={material}
            disabled={!bots.length}
            aria-haspopup="listbox"
            aria-controls={matches.length ? listId : undefined}
            aria-activedescendant={active >= 0 ? `${listId}-${active}` : undefined}
            onBlur={() => setCaret(undefined)}
            onSelect={(event) => {
              const position = event.currentTarget.selectionStart;
              if (position !== caret) {
                setCaret(position);
                setDismissed(false);
              }
            }}
            onChange={(event) => {
              setCaret(event.currentTarget.selectionStart);
              setDismissed(false);
              setHighlight(0);
              onChange(event.currentTarget.value);
            }}
            onKeyDown={(event) => {
              if (event.nativeEvent.isComposing || event.keyCode === 229) return;
              if (matches.length && (event.key === "ArrowDown" || event.key === "ArrowUp")) {
                event.preventDefault();
                const delta = event.key === "ArrowDown" ? 1 : -1;
                const next = (active + delta + matches.length) % matches.length;
                setHighlight(next);
                document.getElementById(`${listId}-${next}`)?.scrollIntoView({ block: "nearest" });
              } else if (
                event.key === "Enter" &&
                !event.shiftKey &&
                !event.altKey &&
                !event.metaKey &&
                !event.ctrlKey
              ) {
                const bot = matches[active];
                if (bot) {
                  event.preventDefault();
                  choose(bot);
                } else if (!window.matchMedia("(pointer: coarse)").matches) {
                  event.preventDefault();
                  if (canSend) event.currentTarget.form?.requestSubmit();
                }
              } else if (matches.length && event.key === "Escape") {
                event.preventDefault();
                setDismissed(true);
              }
            }}
            className="block field-sizing-content max-h-[min(7.5rem,25dvh)] min-h-7 w-full resize-none overflow-y-auto rounded-md bg-transparent text-body-lg wrap-anywhere caret-foreground placeholder:text-muted-foreground selection:bg-ring/30"
          />
        </div>
        <div
          className={`col-start-3 flex shrink-0 items-center gap-2 justify-self-end ${expanded ? "row-start-2" : ""}`}
        >
          <button
            type="submit"
            aria-label="发送"
            disabled={!canSend}
            className={`${circle} bg-primary text-primary-foreground motion-safe:transition-transform hover:bg-primary-hover motion-safe:active:scale-95 disabled:bg-primary-disabled disabled:text-foreground/30`}
          >
            <ArrowUp size={16} strokeWidth={2.2} />
          </button>
          {running ? (
            <button
              type="button"
              aria-label="停止接力"
              title="停止接力"
              disabled={stopping}
              onClick={onStop}
              className={`${circle} border border-border bg-muted text-foreground/80 shadow-sm motion-safe:transition-colors hover:bg-accent hover:text-foreground disabled:opacity-60`}
            >
              <Square size={11} strokeWidth={0} fill="currentColor" aria-hidden="true" />
            </button>
          ) : null}
        </div>
      </div>
    </form>
  );
}
