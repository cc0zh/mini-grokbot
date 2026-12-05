/**
 * Generic live document (Page) view: back to chat at the top left, a centred title pill,
 * and committed blocks rendered in order with adjacent-version change highlights and
 * deletion notices.
 */
import { ArrowLeft } from "lucide-react";
import { useRef, useState } from "react";
import type { Page, PageBlock } from "../contracts/index.js";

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

const PROSE = "m-0 text-body-lg text-foreground/90 whitespace-pre-wrap [overflow-wrap:anywhere]";
const updatedAt = new Intl.DateTimeFormat("zh-CN", {
  month: "numeric",
  day: "numeric",
  weekday: "short",
  hour: "2-digit",
  minute: "2-digit",
  hourCycle: "h23",
});

function PageBlockView({ block, changed }: { block: PageBlock; changed: ReadonlySet<string> }) {
  const isChanged = changed.has(block.id) || undefined;
  // Format complete sequential plain-text numbered lists; keep all other blocks literal.
  const items = block.text
    .split(/\r?\n/)
    .map((line) => /^(\d+)\. (.{1,32}?[：:])(.+)$/u.exec(line));
  if (items.length >= 2 && items.every((item, index) => item?.[1] === String(index + 1))) {
    return (
      <ol
        data-block-id={block.id}
        data-block-changed={isChanged}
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
  return (
    <p data-block-id={block.id} data-block-changed={isChanged} dir="auto" className={PROSE}>
      {block.text}
    </p>
  );
}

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
  const title = groupName ? `${groupName} · 文档` : "共享文档";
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
                  版本 v{page.version} · 更新于{" "}
                  <time dateTime={page.updatedAt}>
                    {updatedAt.format(new Date(page.updatedAt))}
                  </time>
                </>
              ) : (
                "协作形成的书面成果会沉淀在这一页。"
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
          {page ? (
            <div className="flex min-w-0 flex-col gap-5">
              {page.blocks.map((block) => (
                <PageBlockView key={block.id} block={block} changed={changed} />
              ))}
            </div>
          ) : (
            <p className="m-0 text-body-lg text-foreground/60">
              尚未创建文档。发送任务后，具备文档写入权限的 Bot 可创建、局部修订或增删区块。
            </p>
          )}
          {page ? (
            <p className="m-0 border-t border-border pt-4 text-body-sm text-muted-foreground">
              在对话中直接发送，或用 @ 指定具备文档权限的 Bot 修订此页。
            </p>
          ) : null}
        </article>
      </section>
    </div>
  );
}
