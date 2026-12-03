// Adapted from elie222/rakazo@903a9e3 packages/core/src/messages/time-separators.ts
// (Apache-2.0). Keep local-day and 15-minute boundaries; use fixed zh-CN
// date/time formatters and omit native-platform fallbacks and inverted-list IDs.
const day = (date: Date) => Date.UTC(date.getFullYear(), date.getMonth(), date.getDate());

export function needsTimeSeparator(current: string, previous?: string) {
  const date = new Date(current);
  if (!previous) return true;
  const before = new Date(previous);
  return day(date) !== day(before) || date.getTime() - before.getTime() >= 15 * 60_000;
}

const clock = new Intl.DateTimeFormat("zh-CN", {
  hour: "numeric",
  minute: "2-digit",
  hourCycle: "h23",
});
const dateFormat = new Intl.DateTimeFormat("zh-CN", { month: "long", day: "numeric" });
const yearFormat = new Intl.DateTimeFormat("zh-CN", {
  year: "numeric",
  month: "long",
  day: "numeric",
});

export function formatTimeSeparator(timestamp: string, now = new Date()) {
  const date = new Date(timestamp);
  const daysAgo = (day(now) - day(date)) / 86_400_000;
  const label =
    daysAgo === 0
      ? "今天"
      : daysAgo === 1
        ? "昨天"
        : (date.getFullYear() === now.getFullYear() ? dateFormat : yearFormat).format(date);
  return `${label} ${clock.format(date)}`;
}
