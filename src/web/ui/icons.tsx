"use client";

import type { CSSProperties } from "react";

export type IconName =
  | "inbox"
  | "clock"
  | "plus"
  | "folder"
  | "folder-open"
  | "file"
  | "settings"
  | "chevron-right"
  | "chevron-down"
  | "chevron-up"
  | "arrow-up"
  | "arrow-left"
  | "arrow-right"
  | "arrow-up-right"
  | "lock"
  | "check"
  | "check-circle"
  | "x"
  | "x-circle"
  | "search"
  | "refresh"
  | "pause"
  | "play"
  | "stop"
  | "trash"
  | "pin"
  | "edit"
  | "book"
  | "branch"
  | "rewind"
  | "history"
  | "external"
  | "send"
  | "alert"
  | "shield"
  | "sun"
  | "moon"
  | "panel-left"
  | "panel-right"
  | "terminal"
  | "sparkles"
  | "archive"
  | "copy"
  | "image";

export interface IconProps {
  readonly name: IconName;
  readonly size?: number | undefined;
  readonly strokeWidth?: number | undefined;
  readonly className?: string | undefined;
  readonly style?: CSSProperties | undefined;
}

const ICON_PATHS: Readonly<Record<IconName, readonly string[]>> = {
  inbox: [
    "M3.5 12.5h4.2l1.6 2.2h5.4l1.6-2.2h4.2",
    "M5.2 4.5h13.6l2.2 8v5.5a1.5 1.5 0 0 1-1.5 1.5H4.5A1.5 1.5 0 0 1 3 18v-5.5l2.2-8Z",
  ],
  clock: ["M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18Z", "M12 7.2V12l3.2 2"],
  plus: ["M12 5v14", "M5 12h14"],
  folder: [
    "M3 6.8A1.8 1.8 0 0 1 4.8 5h4.1l2 2.1h8.3A1.8 1.8 0 0 1 21 8.9v8.3A1.8 1.8 0 0 1 19.2 19H4.8A1.8 1.8 0 0 1 3 17.2V6.8Z",
  ],
  "folder-open": [
    "M3.5 18.5h15.6a1.6 1.6 0 0 0 1.5-1.1l1.7-5.4a1.2 1.2 0 0 0-1.1-1.6H6.4a1.6 1.6 0 0 0-1.5 1.1L3.5 17",
    "M3.5 17V6.6A1.6 1.6 0 0 1 5.1 5h3.8l1.9 2h7.6A1.6 1.6 0 0 1 20 8.6v1.8",
  ],
  file: [
    "M6.5 3.5h7.3l4.2 4.2v11.3a1.5 1.5 0 0 1-1.5 1.5h-10A1.5 1.5 0 0 1 5 19V5a1.5 1.5 0 0 1 1.5-1.5Z",
    "M13.5 3.6V8H18",
  ],
  settings: [
    "M12 8.8a3.2 3.2 0 1 0 0 6.4 3.2 3.2 0 0 0 0-6.4Z",
    "M19.4 15a1.7 1.7 0 0 0 .3 1.8l.1.1a2 2 0 1 1-2.8 2.8l-.1-.1a1.7 1.7 0 0 0-1.8-.3 1.7 1.7 0 0 0-1 1.5V21a2 2 0 1 1-4 0v-.2a1.7 1.7 0 0 0-1-1.5 1.7 1.7 0 0 0-1.8.3l-.1.1a2 2 0 1 1-2.8-2.8l.1-.1a1.7 1.7 0 0 0 .3-1.8 1.7 1.7 0 0 0-1.5-1H3a2 2 0 1 1 0-4h.2a1.7 1.7 0 0 0 1.5-1 1.7 1.7 0 0 0-.3-1.8l-.1-.1a2 2 0 1 1 2.8-2.8l.1.1a1.7 1.7 0 0 0 1.8.3h.1a1.7 1.7 0 0 0 1-1.5V3a2 2 0 1 1 4 0v.2a1.7 1.7 0 0 0 1 1.5 1.7 1.7 0 0 0 1.8-.3l.1-.1a2 2 0 1 1 2.8 2.8l-.1.1a1.7 1.7 0 0 0-.3 1.8v.1a1.7 1.7 0 0 0 1.5 1H21a2 2 0 1 1 0 4h-.2a1.7 1.7 0 0 0-1.4 1Z",
  ],
  "chevron-right": ["M9.5 6.5 15 12l-5.5 5.5"],
  "chevron-down": ["M6.5 9.5 12 15l5.5-5.5"],
  "chevron-up": ["M6.5 14.5 12 9l5.5 5.5"],
  "arrow-up": ["M12 19V5", "m6.5 10.5 5.5-5.5 5.5 5.5"],
  "arrow-left": ["M19 12H5", "m10.5 6.5-5.5 5.5 5.5 5.5"],
  "arrow-right": ["M5 12h14", "m13.5 6.5 5.5 5.5-5.5 5.5"],
  "arrow-up-right": ["M7 17 17 7", "M8.5 7H17v8.5"],
  lock: [
    "M6.5 10.5h11a1.5 1.5 0 0 1 1.5 1.5v6.5a1.5 1.5 0 0 1-1.5 1.5h-11A1.5 1.5 0 0 1 5 18.5V12a1.5 1.5 0 0 1 1.5-1.5Z",
    "M8.5 10.5V7.8a3.5 3.5 0 0 1 7 0v2.7",
  ],
  check: ["m5 12.5 4.5 4.5L19 7.5"],
  "check-circle": ["M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18Z", "m8.5 12.3 2.4 2.4 4.8-5.1"],
  x: ["M6.5 6.5 17.5 17.5", "M17.5 6.5 6.5 17.5"],
  "x-circle": ["M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18Z", "m9.2 9.2 5.6 5.6", "m14.8 9.2-5.6 5.6"],
  search: ["M11 4a7 7 0 1 0 0 14 7 7 0 0 0 0-14Z", "m16.2 16.2 3.8 3.8"],
  refresh: [
    "M20 11a8 8 0 0 0-14.5-4.6L4 8",
    "M4 4v4h4",
    "M4 13a8 8 0 0 0 14.5 4.6L20 16",
    "M20 20v-4h-4",
  ],
  pause: ["M8.5 5.5v13", "M15.5 5.5v13"],
  play: ["m7.5 5.5 11 6.5-11 6.5V5.5Z"],
  stop: ["M6.5 6.5h11v11h-11Z"],
  trash: [
    "M4.5 6.5h15",
    "M9.5 6.5V4.8c0-.7.6-1.3 1.3-1.3h2.4c.7 0 1.3.6 1.3 1.3v1.7",
    "M6.8 6.5l.8 12.2c.1.9.8 1.6 1.7 1.6h5.4c.9 0 1.6-.7 1.7-1.6l.8-12.2",
  ],
  pin: ["m14.5 4.5 5 5-3.2 1.8-2.5 5.2-7.3-7.3 5.2-2.5 2.8-2.2Z", "M5 19l4.8-4.8"],
  edit: [
    "M4 20h4.2L18.8 9.4a1.5 1.5 0 0 0 0-2.1l-2.1-2.1a1.5 1.5 0 0 0-2.1 0L4 15.8V20Z",
    "m13.2 6.8 4 4",
  ],
  book: ["M5 4.5h11.5A2.5 2.5 0 0 1 19 7v12.5H6.8A1.8 1.8 0 0 1 5 17.7V4.5Z", "M5 16.5h14"],
  branch: [
    "M7 5a2 2 0 1 0 0 4 2 2 0 0 0 0-4Z",
    "M7 15a2 2 0 1 0 0 4 2 2 0 0 0 0-4Z",
    "M17 7a2 2 0 1 0 0 4 2 2 0 0 0 0-4Z",
    "M7 9v6",
    "M17 11c0 3-2.5 4-10 4",
  ],
  rewind: ["M3.8 11a8.2 8.2 0 1 0 2.3-5.7L3.8 7.5", "M3.8 3.8v3.7h3.7"],
  history: ["M3.8 12a8.2 8.2 0 1 0 2.4-5.8L3.8 8.5", "M3.8 4.5v4h4", "M12 7.8V12l2.8 1.8"],
  external: [
    "M14 4.5h5.5V10",
    "M19.5 4.5 11 13",
    "M17.5 13.5v4.5a1.5 1.5 0 0 1-1.5 1.5H6a1.5 1.5 0 0 1-1.5-1.5V8A1.5 1.5 0 0 1 6 6.5h4.5",
  ],
  send: ["M12 18.5V5.5", "m6.5 11 5.5-5.5 5.5 5.5"],
  alert: ["M12 4.2 3.2 19h17.6L12 4.2Z", "M12 9.8v4.2", "M12 16.6h.01"],
  shield: [
    "M12 3.2 4.8 6.4v5.3c0 4.5 3.1 8.6 7.2 9.8 4.1-1.2 7.2-5.3 7.2-9.8V6.4L12 3.2Z",
    "M12 8.8v4",
    "M12 15.6h.01",
  ],
  sun: [
    "M12 8a4 4 0 1 0 0 8 4 4 0 0 0 0-8Z",
    "M12 2.8v2.1",
    "M12 19.1v2.1",
    "M4.9 4.9l1.5 1.5",
    "M17.6 17.6l1.5 1.5",
    "M2.8 12h2.1",
    "M19.1 12h2.1",
    "M4.9 19.1l1.5-1.5",
    "M17.6 6.4l1.5-1.5",
  ],
  moon: ["M19.5 14.5A7.8 7.8 0 0 1 9.5 4.5a8 8 0 1 0 10 10Z"],
  "panel-left": [
    "M4 5h16a1 1 0 0 1 1 1v12a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V6a1 1 0 0 1 1-1Z",
    "M9 5v14",
  ],
  "panel-right": [
    "M4 5h16a1 1 0 0 1 1 1v12a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V6a1 1 0 0 1 1-1Z",
    "M15 5v14",
  ],
  terminal: ["m6.5 8.5 3.8 3.5-3.8 3.5", "M12.5 15.5h5"],
  sparkles: [
    "m12 3.5 1.8 4.7 4.7 1.8-4.7 1.8L12 16.5l-1.8-4.7-4.7-1.8 4.7-1.8L12 3.5Z",
    "m18.5 15.5.8 2 2 .8-2 .8-.8 2-.8-2-2-.8 2-.8.8-2Z",
  ],
  archive: [
    "M3.8 5.2h16.4v3.3H3.8V5.2Z",
    "M5.2 8.5v9.8a1.2 1.2 0 0 0 1.2 1.2h11.2a1.2 1.2 0 0 0 1.2-1.2V8.5",
    "M9.8 12.2h4.4",
  ],
  copy: [
    "M8.5 8.5h9a1.5 1.5 0 0 1 1.5 1.5v8a1.5 1.5 0 0 1-1.5 1.5h-9A1.5 1.5 0 0 1 7 18v-8a1.5 1.5 0 0 1 1.5-1.5Z",
    "M5 15.5V6A1.5 1.5 0 0 1 6.5 4.5h9",
  ],
  image: [
    "M4.5 5.5h15A1.5 1.5 0 0 1 21 7v10a1.5 1.5 0 0 1-1.5 1.5h-15A1.5 1.5 0 0 1 3 17V7a1.5 1.5 0 0 1 1.5-1.5Z",
    "M8.5 10.2a1.2 1.2 0 1 0 0-2.4 1.2 1.2 0 0 0 0 2.4Z",
    "m21 15.5-4.8-4.5L7 18.5",
  ],
};

export function Icon({ name, size = 15, strokeWidth = 1.65, className, style }: IconProps) {
  const paths = ICON_PATHS[name];
  const resolvedSize = size > 0 ? size : 15;
  const resolvedStroke = strokeWidth > 0 ? strokeWidth : 1.65;
  return (
    <svg
      width={resolvedSize}
      height={resolvedSize}
      viewBox="0 0 24 24"
      fill={name === "stop" ? "currentColor" : "none"}
      stroke="currentColor"
      strokeWidth={resolvedStroke}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      className={className}
      style={{ flexShrink: 0, ...style }}
    >
      {paths.map((d) => (
        <path key={d} d={d} />
      ))}
    </svg>
  );
}
