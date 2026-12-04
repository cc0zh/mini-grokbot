/**
 * The briefing page, full height: back to chat at the top left, a centred title pill, and the
 * page itself scrolling under that row.
 *
 * Adapted from elie222/rakazo@903a9e3 (Apache-2.0), with these sources:
 * - `apps/web/src/components/pages/PageView.tsx`: the page shell — the round close control inset
 *   at the top left, the centred title pill with its page icon, and the page in a labelled
 *   section below the top row.
 * - `packages/page-kit/src/kit/layout.tsx`: the `Page` header, `Section` (heading then blocks)
 *   and `Callout` structure, including its `warning` tone icon path.
 * - `packages/page-kit/src/kit/styles.ts` and `packages/page-kit/src/kit/text.tsx`: the
 *   `rk-page` / `rk-title` / `rk-summary` / `rk-heading` / `rk-text` / `rk-callout` type,
 *   spacing and tone treatment, written here as Tailwind utilities.
 * - `packages/chat-ui/src/page-icon.ts` and `packages/chat-ui/src/markdown.web.tsx`
 *   (`PageIcon`): the folded page icon drawn in the title pill.
 *
 * Changes: no rename, Download PDF, sharing, drawing sandbox, desktop window chrome, docked
 * composer or print rules; the dialog, overlay, focus and keyboard handling stay with the caller,
 * so this is a plain `h-full` component that owns only its own vertical scroll. Page content is
 * this service's committed text blocks. Recognise the existing plain-text section labels and
 * lay out numbered plain-text key points while preserving block order; no HTML or Markdown
 * interpretation. The pending section uses the kit's `warning` callout. The centred reading
 * column follows the kit's bounded document layout with this app's Chinese type scale.
 * T4.5: mark changed committed blocks without decorating unchanged content.
 */
import { ArrowLeft } from "lucide-react";
import { useRef, useState } from "react";
import type { Page, PageBlock } from "../contracts.js";

/** Optional plain-text section labels; all other text is literal, with no inferred claims. */
const SECTION_LABEL = /^(已确认(?:进展)?|待确认(?:事项)?)(?:[：:][ \t]*|[ \t]*\r?\n)/u;

type Heading = "已确认" | "待确认" | undefined;
type Group = { heading: Heading; blocks: PageBlock[] };

/** Committed block order and `renderPage`'s grouping: a label opens a section, the rest follow. */
function group(blocks: readonly PageBlock[]): Group[] {
  const groups: Group[] = [];
  let current: Group | undefined;
  for (const block of blocks) {
    const label = SECTION_LABEL.exec(block.text);
    const heading: Heading = label?.[1]?.startsWith("已确认")
      ? "已确认"
      : label
        ? "待确认"
        : undefined;
    if (!current || heading !== current.heading) {
      current = { heading, blocks: [] };
      groups.push(current);
    }
    current.blocks.push({
      id: block.id,
      text: label ? block.text.slice(label[0].length) : block.text,
    });
  }
  return groups;
}

/** The folded page icon of `PAGE_ICON`, sized by its container. */
function PageIcon({ className }: { className?: string }) {
  const width = 33;
  const height = 41;
  const radius = 5.5;
  const foldX = 20.5;
  const foldY = 12;
  const inner = radius - 0.25;
  const lines = [
    { x: 5.5, y: 7.5, width: 12, height: 2.5, fill: "var(--page-icon-line, #6f6f71)" },
    { x: 5.5, y: 14, width: 14.5, height: 2.5, fill: "var(--page-icon-line-soft, #616163)" },
  ];
  const barWidth = 3.5;
  const bars = [
    { x: 5.5, y: 27.5, height: 7.5, fill: "#489d61" },
    { x: 11.5, y: 25.5, height: 9.5, fill: "#e7712e" },
    { x: 18, y: 22.5, height: 12, fill: "#bc3b3d" },
    { x: 24, y: 20, height: 15, fill: "#3e82f3" },
  ];
  return (
    <svg aria-hidden="true" viewBox={`0 0 ${width} ${height}`} className={className}>
      <path
        d={`M${radius} 0.25H${foldX}L${width - 0.25} ${foldY}V${height - radius}A${inner} ${inner} 0 0 1 ${width - radius} ${height - 0.25}H${radius}A${inner} ${inner} 0 0 1 0.25 ${height - radius}V${radius}A${inner} ${inner} 0 0 1 ${radius} 0.25Z`}
        fill="var(--page-icon-sheet, #2c2c2e)"
        stroke="var(--page-icon-edge, #363638)"
        strokeWidth="0.5"
      />
      <path
        d={`M${foldX} 0.25L${width - 0.25} ${foldY}H${foldX + 2}A2 2 0 0 1 ${foldX} ${foldY - 2}Z`}
        fill="var(--page-icon-fold, #3c3c3e)"
      />
      {lines.map((line) => (
        <rect
          key={line.y}
          x={line.x}
          y={line.y}
          width={line.width}
          height={line.height}
          rx={line.height / 2}
          fill={line.fill}
        />
      ))}
      {bars.map((bar) => (
        <rect
          key={bar.x}
          x={bar.x}
          y={bar.y}
          width={barWidth}
          height={bar.height}
          rx={barWidth / 2}
          fill={bar.fill}
        />
      ))}
    </svg>
  );
}

/** The kit's `warning` tone icon, drawn on a 16px grid so it sits on the lead's first line. */
function WarningIcon() {
  return (
    <svg
      width="16"
      height="16"
      viewBox="0 0 16 16"
      aria-hidden="true"
      className="mt-1 shrink-0 fill-none stroke-warning stroke-[1.5] [stroke-linecap:round] [stroke-linejoin:round]"
    >
      <path d="M7.13 2.5a1 1 0 011.74 0l5.5 9.75a1 1 0 01-.87 1.5H2.5a1 1 0 01-.87-1.5z" />
      <path d="M8 6.25v3M8 11.5v.01" />
    </svg>
  );
}

const PROSE = "m-0 text-body-lg text-foreground/90 whitespace-pre-wrap [overflow-wrap:anywhere]";
const HEADING = "m-0 text-heading2 font-medium text-foreground";
const updatedAt = new Intl.DateTimeFormat("zh-CN", {
  month: "numeric",
  day: "numeric",
  weekday: "short",
  hour: "2-digit",
  minute: "2-digit",
  hourCycle: "h23",
});

function Blocks({
  blocks,
  changed,
}: {
  blocks: readonly PageBlock[];
  changed: ReadonlySet<string>;
}) {
  return (
    <>
      {blocks.map((block) => (
        <p
          key={block.id}
          data-block-id={block.id}
          data-block-changed={changed.has(block.id) || undefined}
          dir="auto"
          className={PROSE}
        >
          {block.text}
        </p>
      ))}
    </>
  );
}

/** Blocks under 待确认: a headed section holding the kit's warning callout. */
function Pending({
  blocks,
  changed,
}: {
  blocks: readonly PageBlock[];
  changed: ReadonlySet<string>;
}) {
  return (
    <section className="flex min-w-0 flex-col gap-3" data-headed>
      <h2 className={HEADING}>待确认</h2>
      <div
        role="note"
        data-tone="warning"
        className="flex gap-2.5 rounded-xl bg-warning/[0.14] px-4 py-3.5"
      >
        <WarningIcon />
        <div className="flex min-w-0 flex-col gap-2">
          <Blocks blocks={blocks} changed={changed} />
        </div>
      </div>
    </section>
  );
}

function Confirmed({ heading, blocks, changed }: Group & { changed: ReadonlySet<string> }) {
  return (
    <section className="flex min-w-0 flex-col gap-3" data-headed={heading ? true : undefined}>
      {heading ? <h2 className={HEADING}>{heading}</h2> : null}
      {heading === "已确认" ? (
        blocks.map((block) => <ConfirmedBlock key={block.id} block={block} changed={changed} />)
      ) : (
        <Blocks blocks={blocks} changed={changed} />
      )}
    </section>
  );
}

function ConfirmedBlock({ block, changed }: { block: PageBlock; changed: ReadonlySet<string> }) {
  // Only complete, sequential plain-text lists qualify; other blocks stay literal.
  const items = block.text
    .split(/\r?\n/)
    .map((line) => /^(\d+)\. (.{1,32}?[：:])(.+)$/u.exec(line));
  if (items.length < 2 || !items.every((item, index) => item?.[1] === String(index + 1))) {
    return <Blocks blocks={[block]} changed={changed} />;
  }
  return (
    <ol
      data-block-id={block.id}
      data-block-changed={changed.has(block.id) || undefined}
      className="list-none space-y-3 text-body-lg sm:space-y-5"
    >
      {items.map((item) => (
        <li key={item?.[1]} className="ps-1 text-foreground/90 wrap-anywhere whitespace-pre-wrap">
          <span aria-hidden="true" className="inline-block pe-2 text-muted-foreground">
            {item?.[1]}.
          </span>
          <strong className="font-semibold text-foreground">{item?.[2]}</strong>
          {item?.[3]}
        </li>
      ))}
    </ol>
  );
}

/** What the page says before the first relay result lands. */
const PLACEHOLDERS = [
  ["已确认", "有依据的进展留在这里。"],
  ["待确认", "还缺的信息和冲突日期另列。"],
] as const;

export function BriefingPage({
  page,
  groupName,
  changedBlockIds,
  deletedBlockCount,
  onClose,
}: {
  page: Page | null;
  groupName?: string | undefined;
  changedBlockIds?: readonly string[] | undefined;
  deletedBlockCount?: number | undefined;
  onClose: () => void;
}) {
  const title = groupName ? `${groupName} · 简报` : "本周简报";
  const revision = page ? `${page.id}:${page.version}` : "";
  const [dismissed, setDismissed] = useState("");
  const close = useRef<HTMLButtonElement>(null);
  const activeRevision = revision !== dismissed;
  const changed = new Set(activeRevision ? changedBlockIds : undefined);
  const deletedCount = activeRevision ? (deletedBlockCount ?? 0) : 0;
  return (
    <div className="flex h-full w-full min-w-0 flex-col overflow-hidden bg-card text-foreground">
      <header className="relative flex h-14 shrink-0 items-center justify-center px-[100px]">
        <button
          ref={close}
          type="button"
          onClick={onClose}
          className="absolute start-2 inline-flex min-h-11 items-center gap-1 rounded-full border border-input bg-muted px-2 text-body-sm font-medium text-foreground hover:bg-accent sm:start-4 sm:gap-2 sm:px-3"
        >
          <ArrowLeft size={16} strokeWidth={1.7} aria-hidden="true" />
          返回对话
        </button>
        <p className="m-0 flex h-11 min-w-0 max-w-full items-center gap-2 rounded-full bg-card pr-[15px] pl-[11px] text-body font-medium text-foreground ring-[0.5px] ring-foreground/[0.06] sm:gap-3">
          <PageIcon className="h-5 w-4 shrink-0" />
          <span className="truncate">{title}</span>
        </p>
      </header>
      <section
        aria-label={title}
        className="rk-scroll min-h-0 flex-1 overflow-y-auto overscroll-contain"
      >
        <article
          data-page-id={page?.id}
          data-version={page ? String(page.version) : undefined}
          className="mx-auto flex w-full max-w-[48rem] min-w-0 flex-col gap-6 px-4 pt-5 pb-10 sm:gap-8 sm:px-6 sm:pt-9 sm:pb-12"
        >
          <header className="flex flex-col gap-2 border-b border-border pb-5 sm:gap-3 sm:pb-6">
            <h1 className="m-0 text-display font-semibold [overflow-wrap:anywhere]">{title}</h1>
            <p className="m-0 text-body-sm text-muted-foreground sm:text-body-lg">
              {page ? (
                <>
                  整理自对话里的工作记录 · 更新于{" "}
                  <time dateTime={page.updatedAt}>
                    {updatedAt.format(new Date(page.updatedAt))}
                  </time>
                </>
              ) : (
                "接力结束后，成果会留在这一页。"
              )}
            </p>
            {changed.size || deletedCount ? (
              <div className="flex flex-wrap items-center gap-x-2 text-body-sm text-muted-foreground">
                <span>
                  {changed.size && deletedCount
                    ? `已高亮本次改动（${changed.size} 处），删除了 ${deletedCount} 块`
                    : changed.size
                      ? `已高亮本次改动（${changed.size} 处）`
                      : `本次删除了 ${deletedCount} 块`}
                </span>
                <button
                  type="button"
                  className="min-h-11 rounded-lg px-2 text-foreground underline underline-offset-4 hover:bg-accent"
                  onClick={() => {
                    close.current?.focus({ preventScroll: true });
                    setDismissed(revision);
                  }}
                >
                  {changed.size ? "清除高亮" : "清除提示"}
                </button>
              </div>
            ) : null}
          </header>
          {page
            ? group(page.blocks).map((section) =>
                section.heading === "待确认" ? (
                  <Pending key={section.blocks[0]?.id} blocks={section.blocks} changed={changed} />
                ) : (
                  <Confirmed
                    key={section.blocks[0]?.id}
                    heading={section.heading}
                    blocks={section.blocks}
                    changed={changed}
                  />
                ),
              )
            : PLACEHOLDERS.map(([heading, text]) => (
                <section key={heading} className="flex min-w-0 flex-col gap-3">
                  <h2 className={HEADING}>{heading}</h2>
                  <p className="m-0 text-body-lg text-foreground/60">{text}</p>
                </section>
              ))}
          {page ? (
            <p className="m-0 border-t border-border pt-4 text-body-sm text-muted-foreground">
              {groupName
                ? "在对话中直接发送，或用 @ 指定要修改简报的 Bot。"
                : "在对话中告诉简报整理，只改你指定的内容。"}
            </p>
          ) : null}
        </article>
      </section>
    </div>
  );
}
