"use client";

import { type ComponentPropsWithRef, useSyncExternalStore } from "react";

export type KbdPlatform = "mac" | "other";

export type KbdProps = ComponentPropsWithRef<"kbd"> & {
  readonly keys?: string | readonly string[] | undefined;
  readonly size?: "sm" | "md" | undefined;
  readonly platform?: KbdPlatform | undefined;
};

type KeyDesc = {
  readonly id: string;
  readonly label: string;
  readonly spoken: string;
  readonly glyph: boolean;
};

const NAMED_KEYS: Readonly<
  Record<string, { mac: string; other: string; spoken: [string, string]; glyph?: boolean }>
> = {
  mod: { mac: "⌘", other: "Ctrl", spoken: ["Command", "Control"], glyph: true },
  cmd: { mac: "⌘", other: "⌘", spoken: ["Command", "Command"], glyph: true },
  ctrl: { mac: "⌃", other: "Ctrl", spoken: ["Control", "Control"], glyph: true },
  alt: { mac: "⌥", other: "Alt", spoken: ["Option", "Alt"], glyph: true },
  shift: { mac: "⇧", other: "Shift", spoken: ["Shift", "Shift"], glyph: true },
  enter: { mac: "↵", other: "Enter", spoken: ["Return", "Enter"], glyph: true },
  esc: { mac: "Esc", other: "Esc", spoken: ["Escape", "Escape"] },
};

const subscribeNoop = () => () => {};

function detectMacPlatform(): boolean {
  if (typeof navigator === "undefined") return false;
  const nav = navigator as Navigator & { userAgentData?: { platform?: string } };
  const raw = nav.userAgentData?.platform || nav.platform || nav.userAgent || "";
  return /mac|iphone|ipad|ipod/i.test(raw);
}

function describeKey(raw: string, os: KbdPlatform, index: number): KeyDesc {
  const trimmed = raw.trim();
  const named = NAMED_KEYS[trimmed.toLowerCase()];
  if (named) {
    const isMac = os === "mac";
    const label = isMac ? named.mac : named.other;
    return {
      id: `${index}:${trimmed}`,
      label,
      spoken: isMac ? named.spoken[0] : named.spoken[1],
      glyph: Boolean(named.glyph) && label.length === 1,
    };
  }
  const label = trimmed.length === 1 ? trimmed.toUpperCase() : trimmed;
  return { id: `${index}:${label}`, label, spoken: label, glyph: false };
}

export function Kbd({ keys, size = "sm", platform, className, children, ...rest }: KbdProps) {
  const isMac = useSyncExternalStore(subscribeNoop, detectMacPlatform, () => false);
  const os: KbdPlatform = platform ?? (isMac ? "mac" : "other");
  const rawList =
    keys == null ? [] : typeof keys === "string" ? [keys] : keys.filter((k) => k.trim().length > 0);
  const parts = rawList.map((k, idx) => describeKey(k, os, idx));
  if (parts.length === 0 && children == null) return null;

  return (
    <>
      <style href="ui-kbd-clean" precedence="default">
        {css}
      </style>
      <kbd
        className={["ui-kbdc", className].filter(Boolean).join(" ")}
        data-size={size === "md" ? "md" : "sm"}
        data-os={os}
        {...rest}
      >
        {parts.length > 0 ? (
          <span className="ui-kbdc__keys" title={parts.map((p) => p.spoken).join(" ")}>
            {parts.map((p) => (
              <span key={p.id} className="ui-kbdc__key" data-glyph={p.glyph ? "" : undefined}>
                {p.label}
              </span>
            ))}
          </span>
        ) : (
          children
        )}
      </kbd>
    </>
  );
}

const css = /* css */ `
.ui-kbdc {
  --ui-kbdc-bg: color-mix(in srgb, currentColor 7%, transparent);
  --ui-kbdc-edge: color-mix(in srgb, currentColor 9%, transparent);
  --h: 17px;
  --pad: 4.5px;

  display: inline-flex;
  flex: none;
  align-items: center;
  justify-content: center;
  min-width: var(--h);
  height: var(--h);
  margin: 0;
  padding: 0 var(--pad);
  border-radius: calc(var(--aui-radius-sm, 5px) - 1px);
  background: var(--ui-kbdc-bg);
  box-shadow: inset 0 0 0 0.5px var(--ui-kbdc-edge);
  font-family: var(--aui-font);
  font-size: 10.5px;
  font-weight: 500;
  font-style: normal;
  line-height: 1;
  white-space: nowrap;
  font-variant-numeric: tabular-nums;
  user-select: none;
}
.ui-kbdc[data-size="md"] {
  --h: 20px;
  --pad: 5.5px;
  font-size: 11.5px;
}
.ui-kbdc__keys {
  display: inline-flex;
  align-items: center;
  gap: 1.5px;
  direction: ltr;
}
.ui-kbdc[data-os="other"] .ui-kbdc__keys {
  gap: 3px;
}
.ui-kbdc__key[data-glyph] {
  font-size: 1.08em;
}
`;
