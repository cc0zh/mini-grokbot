// Adapted from elie222/rakazo@903a9e3 apps/web/src/components/pages/PageCard.tsx
// (Apache-2.0). Keep the icon/title/update footer as a native button; omit
// the live document frame and sharing metadata. Open the existing briefing dialog.
import { ArrowUpRight, FileText } from "lucide-react";

const updatedAtFormat = new Intl.DateTimeFormat("zh-CN", {
  month: "numeric",
  day: "numeric",
  hour: "numeric",
  minute: "2-digit",
  hourCycle: "h23",
});

export function PageCard({
  title,
  updatedAt,
  onOpen,
}: {
  title: string;
  updatedAt: string;
  onOpen: () => void;
}) {
  return (
    <li>
      <button
        type="button"
        aria-haspopup="dialog"
        aria-label={`打开${title}`}
        aria-describedby="page-card-updated"
        onClick={onOpen}
        className="flex min-h-11 w-full max-w-sm items-center gap-3 rounded-2xl border border-border bg-card px-3 py-3 text-start hover:bg-accent"
      >
        <span className="grid size-10 shrink-0 place-items-center rounded-xl bg-muted text-status-working">
          <FileText size={21} aria-hidden="true" />
        </span>
        <span className="flex min-w-0 flex-1 flex-col gap-0.5">
          <strong className="wrap-anywhere text-body-lg font-semibold">{title}</strong>
          <span id="page-card-updated" className="text-body-sm text-muted-foreground">
            更新于 <time dateTime={updatedAt}>{updatedAtFormat.format(new Date(updatedAt))}</time>
          </span>
        </span>
        <ArrowUpRight size={17} className="shrink-0 text-muted-foreground" aria-hidden="true" />
      </button>
    </li>
  );
}
