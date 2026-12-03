// Adapted from elie222/rakazo@903a9e3 apps/web/src/pages/shell/composer/
// {composer,composer-parts,composer-mentions}.tsx (Apache-2.0).
// Keep its three-column composer bar, overflow field, recipient-pill styling and
// circle send action; replace attachments, voice and tools with local role chips.
import { ArrowUp, Check, Plus, Sparkles } from "lucide-react";
import { useLayoutEffect, useRef, useState } from "react";
import type { BotId, Workspace } from "../contracts.js";
import { BotAvatar } from "./bot-avatar.js";

const circle = "flex size-9 shrink-0 items-center justify-center rounded-full";

export function Composer({
  bots,
  selected,
  material,
  locked,
  hasPage,
  showExample,
  note,
  onChange,
  onToggle,
  onExample,
  onSend,
}: {
  bots: Workspace["bots"] | undefined;
  selected: readonly BotId[];
  material: string;
  locked: boolean;
  hasPage: boolean;
  showExample: boolean;
  note: string;
  onChange: (text: string) => void;
  onToggle: (id: BotId) => void;
  onExample: () => void;
  onSend: () => void;
}) {
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const roleTrigger = useRef<HTMLButtonElement>(null);
  const firstRole = useRef<HTMLButtonElement>(null);
  const [rolesOpen, setRolesOpen] = useState(true);
  const expanded = material.includes("\n");

  useLayoutEffect(() => {
    if (rolesOpen && document.activeElement === roleTrigger.current) firstRole.current?.focus();
  }, [rolesOpen]);

  return (
    <form
      className="mx-auto w-full max-w-[60rem] px-3 pb-3 sm:px-6 sm:pb-6"
      onSubmit={(event) => {
        event.preventDefault();
        onSend();
      }}
    >
      <div className="mb-2 flex min-w-0 flex-wrap items-center justify-between gap-x-2 gap-y-1 px-1">
        <fieldset id="composer-roles" className="min-w-0" hidden={!rolesOpen}>
          <legend className="sr-only">收件岗位</legend>
          <div className="flex flex-wrap items-center gap-1.5">
            {bots?.map(({ id, name }, index) => (
              <button
                key={id}
                ref={index === 0 ? firstRole : null}
                type="button"
                aria-label={name}
                aria-pressed={selected.includes(id)}
                disabled={locked}
                onClick={() => onToggle(id)}
                className="inline-flex min-h-8 max-w-full items-center gap-1 rounded-full border border-border px-2 py-0.5 text-body-sm text-muted-foreground hover:bg-accent aria-pressed:bg-accent aria-pressed:text-foreground"
              >
                <BotAvatar id={id} size={17} />
                <span dir="auto">{name}</span>
                <Check
                  size={12}
                  aria-hidden="true"
                  className={selected.includes(id) ? "" : "invisible"}
                />
              </button>
            ))}
          </div>
        </fieldset>
        {showExample ? (
          <button
            type="button"
            disabled={locked}
            className="ms-auto inline-flex min-h-8 shrink-0 items-center gap-1.5 rounded-full px-2 text-body-sm text-muted-foreground hover:bg-accent hover:text-foreground disabled:opacity-60"
            onClick={() => {
              onExample();
              textareaRef.current?.focus();
            }}
          >
            <Sparkles size={14} /> 用示例试一次
          </button>
        ) : null}
      </div>
      {note ? (
        <p className="mb-2 px-2 text-body-sm text-warning" role="status">
          {note}
        </p>
      ) : null}
      <div
        className={`grid grid-cols-[auto_minmax(0,1fr)_auto] content-end items-end rounded-[26px] border border-border bg-card pe-2.5 ps-3 transition-colors focus-within:border-input ${
          expanded ? "gap-x-2 gap-y-2 pt-3 pb-[9px]" : "gap-x-2.5 py-[7px] sm:gap-x-3.5 sm:py-[9px]"
        }`}
      >
        <button
          ref={roleTrigger}
          type="button"
          aria-label="选择收件岗位"
          aria-controls="composer-roles"
          aria-expanded={rolesOpen}
          disabled={locked}
          onClick={() => setRolesOpen(!rolesOpen)}
          className={`${circle} col-start-1 border border-border text-muted-foreground hover:bg-accent hover:text-foreground ${expanded ? "row-start-2" : ""}`}
        >
          <Plus size={16} strokeWidth={2} />
        </button>
        <div
          className={`flex min-w-0 self-center ${expanded ? "col-span-3 row-start-1 px-1.5" : "col-start-2"}`}
        >
          <textarea
            ref={textareaRef}
            name="chat-message"
            aria-label="工作材料"
            placeholder={hasPage ? "告诉简报整理，只改哪一处…" : "贴上会议纪要、排期或几条进展…"}
            rows={1}
            autoComplete="off"
            dir="auto"
            value={material}
            disabled={locked}
            onChange={(event) => onChange(event.currentTarget.value)}
            className="block field-sizing-content max-h-[min(7.5rem,25dvh)] min-h-7 w-full resize-none overflow-y-auto rounded-md bg-transparent text-body-lg wrap-anywhere caret-foreground placeholder:text-muted-foreground selection:bg-ring/30"
          />
        </div>
        <div
          className={`col-start-3 flex shrink-0 items-center gap-2 justify-self-end ${expanded ? "row-start-2" : ""}`}
        >
          <button
            type="submit"
            aria-label="发送"
            disabled={locked || !material.trim()}
            className={`${circle} bg-primary text-primary-foreground transition-transform hover:bg-primary-hover active:scale-95 disabled:bg-primary-disabled disabled:text-foreground/30`}
          >
            <ArrowUp size={16} strokeWidth={2.2} />
          </button>
        </div>
      </div>
    </form>
  );
}
