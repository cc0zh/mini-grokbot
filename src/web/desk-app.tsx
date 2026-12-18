"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ContextInspector } from "./desk/ContextInspector.js";
import { DeskComposer } from "./desk/DeskComposer.js";
import { DeskDialogs } from "./desk/DeskDialogs.js";
import { DeskTopbar, SidebarNav } from "./desk/DeskNavigation.js";
import { StreamTimeline } from "./desk/StreamTimeline.js";
import {
  createDeskStores,
  DeskStoresContext,
  markDeskRender,
  type SelectionQuoteDraft,
  useStoreSlice,
} from "./stores/desk-stores.js";
import { deskStorage } from "./stores/parsers.js";
import { Icon } from "./ui/icons.js";
import { ResizableThreeColumnShell } from "./ui/resizable.js";

type FloatingQuoteState = {
  readonly top: number;
  readonly left: number;
  readonly draft: SelectionQuoteDraft;
};

function readNodeElement(node: Node | null): Element | null {
  if (!node) return null;
  return node instanceof Element ? node : node.parentElement;
}

function isEditableSelection(el: Element | null): boolean {
  if (!el) return false;
  return Boolean(el.closest("input, textarea, [contenteditable='true']"));
}

function findLineNumber(node: Node | null): number | undefined {
  const host = readNodeElement(node)?.closest("[data-line-number]");
  const raw = host?.getAttribute("data-line-number");
  if (!raw) return undefined;
  const num = Number.parseInt(raw, 10);
  return Number.isFinite(num) && num > 0 ? num : undefined;
}

function resolveLineSpan(range: Range): {
  readonly startLine?: number | undefined;
  readonly endLine?: number | undefined;
} {
  const a = findLineNumber(range.startContainer);
  const b = findLineNumber(range.endContainer);
  if (a === undefined && b === undefined) return {};
  const lo = a !== undefined && b !== undefined ? Math.min(a, b) : (a ?? b);
  const hi = a !== undefined && b !== undefined ? Math.max(a, b) : (b ?? a);
  return {
    ...(lo !== undefined ? { startLine: lo } : {}),
    ...(hi !== undefined ? { endLine: hi } : {}),
  };
}

function formatQuoteLabel(
  source: "stream" | "file" | "diff",
  filePath: string | undefined,
  startLine?: number,
  endLine?: number,
): string {
  if (source === "stream" || !filePath) {
    return source === "stream" ? "对话引用" : "代码引用";
  }
  if (!startLine) return filePath;
  return endLine && endLine !== startLine
    ? `${filePath}:${startLine}-${endLine}`
    : `${filePath}:${startLine}`;
}

function resolveQuoteZoneSource(zoneEl: HTMLElement): "stream" | "file" | "diff" {
  const raw = zoneEl.getAttribute("data-quote-zone");
  if (raw === "file") return "file";
  if (raw === "diff") return "diff";
  return "stream";
}

function measureVisibleRangeRect(range: Range, zoneEl: HTMLElement): DOMRect | null {
  let rect = range.getBoundingClientRect();
  if (rect.width === 0 && rect.height === 0) {
    const first = range.getClientRects()[0];
    if (!first) return null;
    rect = first;
  }
  const scroller = zoneEl.closest<HTMLElement>(".desk-scroll");
  if (scroller) {
    const sRect = scroller.getBoundingClientRect();
    if (rect.bottom <= sRect.top + 4 || rect.top >= sRect.bottom - 4) return null;
  }
  if (rect.bottom <= 48 || rect.top >= window.innerHeight - 92) return null;
  return rect;
}

function readActiveQuoteTarget(): {
  readonly state: FloatingQuoteState;
  readonly scroller: HTMLElement | null;
} | null {
  const sel = window.getSelection();
  if (!sel || sel.rangeCount === 0 || sel.isCollapsed) return null;
  const rawText = sel.toString().replace(/\r\n/g, "\n").trim();
  if (rawText.length < 2) return null;

  const range = sel.getRangeAt(0);
  const startEl = readNodeElement(range.startContainer);
  if (!startEl || isEditableSelection(startEl)) return null;

  const zoneEl = startEl.closest<HTMLElement>("[data-quote-zone]");
  if (!zoneEl) return null;
  const rect = measureVisibleRangeRect(range, zoneEl);
  if (!rect) return null;

  const source = resolveQuoteZoneSource(zoneEl);
  const filePath = zoneEl.getAttribute("data-quote-path") ?? undefined;
  const span = source === "stream" ? {} : resolveLineSpan(range);
  const excerpt = rawText.length > 360 ? `${rawText.slice(0, 359)}…` : rawText;
  const top = rect.top >= 88 ? rect.top - 34 : Math.min(window.innerHeight - 122, rect.bottom + 8);
  const left = Math.min(Math.max(rect.left + rect.width / 2, 72), window.innerWidth - 72);

  return {
    scroller: zoneEl.closest<HTMLElement>(".desk-scroll"),
    state: {
      top,
      left,
      draft: {
        source,
        label: formatQuoteLabel(source, filePath, span.startLine, span.endLine),
        excerpt,
        ...(filePath ? { filePath } : {}),
        ...(span.startLine !== undefined ? { startLine: span.startLine } : {}),
        ...(span.endLine !== undefined ? { endLine: span.endLine } : {}),
      },
    },
  };
}

function SelectionQuotePopover({
  onQuote,
}: {
  readonly onQuote: (draft: SelectionQuoteDraft) => void;
}) {
  const [floating, setFloating] = useState<FloatingQuoteState | null>(null);
  const latchMetaRef = useRef<{
    scroller: HTMLElement | null;
    scrollTop: number;
    lastUserWheelAt: number;
  }>({ scroller: null, scrollTop: 0, lastUserWheelAt: 0 });

  const captureSelection = useCallback(() => {
    const active = readActiveQuoteTarget();
    if (!active) return;
    latchMetaRef.current = {
      scroller: active.scroller,
      scrollTop: active.scroller?.scrollTop ?? window.scrollY,
      lastUserWheelAt: latchMetaRef.current.lastUserWheelAt,
    };
    setFloating(active.state);
  }, []);

  useEffect(() => {
    const hide = () => setFloating(null);
    const onPointerDown = (e: Event) => {
      const target = e.target instanceof Element ? e.target : null;
      if (target?.closest(".ui-sqp")) return;
      setFloating(null);
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") setFloating(null);
    };
    const onUserScrollIntent = () => {
      latchMetaRef.current.lastUserWheelAt = Date.now();
    };
    const onScroll = () => {
      const active = readActiveQuoteTarget();
      if (active) {
        latchMetaRef.current.scroller = active.scroller;
        latchMetaRef.current.scrollTop = active.scroller?.scrollTop ?? window.scrollY;
        setFloating(active.state);
        return;
      }
      const scroller = latchMetaRef.current.scroller;
      if (scroller && !scroller.isConnected) {
        setFloating(null);
        return;
      }
      const curTop = scroller?.scrollTop ?? window.scrollY;
      const delta = Math.abs(curTop - latchMetaRef.current.scrollTop);
      const userScrolled = Date.now() - latchMetaRef.current.lastUserWheelAt < 350;
      if (userScrolled || delta >= 8) {
        setFloating(null);
      }
    };

    document.addEventListener("pointerdown", onPointerDown, true);
    document.addEventListener("mousedown", onPointerDown, true);
    document.addEventListener("mouseup", captureSelection);
    document.addEventListener("keyup", captureSelection);
    document.addEventListener("keydown", onKeyDown);
    document.addEventListener("selectionchange", captureSelection);
    window.addEventListener("wheel", onUserScrollIntent, {
      capture: true,
      passive: true,
    });
    window.addEventListener("touchmove", onUserScrollIntent, {
      capture: true,
      passive: true,
    });
    window.addEventListener("scroll", onScroll, true);
    window.addEventListener("resize", hide);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown, true);
      document.removeEventListener("mousedown", onPointerDown, true);
      document.removeEventListener("mouseup", captureSelection);
      document.removeEventListener("keyup", captureSelection);
      document.removeEventListener("keydown", onKeyDown);
      document.removeEventListener("selectionchange", captureSelection);
      window.removeEventListener("wheel", onUserScrollIntent, true);
      window.removeEventListener("touchmove", onUserScrollIntent, true);
      window.removeEventListener("scroll", onScroll, true);
      window.removeEventListener("resize", hide);
    };
  }, [captureSelection]);

  if (!floating) return null;

  return (
    <>
      <style href="ui-selection-quote" precedence="default">
        {quotePopoverCss}
      </style>
      <button
        type="button"
        data-testid="quote-selection-btn"
        style={{ top: `${floating.top}px`, left: `${floating.left}px` }}
        onMouseDown={(e) => e.preventDefault()}
        onClick={() => {
          onQuote(floating.draft);
          window.getSelection()?.removeAllRanges();
          setFloating(null);
          document
            .querySelector<HTMLTextAreaElement>('[data-testid="chat-composer-input"]')
            ?.focus();
        }}
        className="ui-sqp"
      >
        <Icon name="edit" size={11.5} />
        <span>引用追问</span>
      </button>
    </>
  );
}

export function CommandDeskApp({
  request,
  credential,
}: {
  readonly request: typeof fetch;
  readonly credential: string;
}) {
  markDeskRender("CommandDeskApp");
  const stores = useMemo(() => createDeskStores(request, credential), [request, credential]);
  const sidebarOpen = useStoreSlice(stores.ui, (s) => s.sidebarOpen);
  const inspectorOpen = useStoreSlice(stores.inspector.cell, (s) => s.open);
  const initialRightWidth = useMemo(() => deskStorage.readInspectorWidth(364, 290, 580), []);

  useEffect(stores.start, [stores]);

  useEffect(() => {
    const syncVisibility = () => {
      document.documentElement.dataset.pageHidden = document.hidden ? "true" : "false";
    };
    syncVisibility();
    document.addEventListener("visibilitychange", syncVisibility);
    return () => document.removeEventListener("visibilitychange", syncVisibility);
  }, []);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (!(e.metaKey || e.ctrlKey) || e.altKey) return;
      if (!e.shiftKey && (e.key === "\\" || e.code === "Backslash")) {
        e.preventDefault();
        stores.toggleSidebar();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [stores]);

  return (
    <DeskStoresContext value={stores}>
      <ResizableThreeColumnShell
        data-testid="command-desk-shell"
        leftOpen={sidebarOpen}
        leftWidthPx={236}
        centerTestId="desk-center"
        rightOpen={inspectorOpen}
        rightTestId="desk-right-inspector-pane"
        defaultRightWidthPx={initialRightWidth}
        minRightWidthPx={290}
        maxRightWidthPx={580}
        onRightWidthChange={deskStorage.writeInspectorWidth}
        left={<SidebarNav />}
        center={
          <>
            <DeskTopbar />
            <StreamTimeline />
            <DeskComposer />
          </>
        }
        right={<ContextInspector />}
      />

      <DeskDialogs />
      <SelectionQuotePopover onQuote={stores.addQuote} />
    </DeskStoresContext>
  );
}

const quotePopoverCss = /* css */ `
.ui-sqp { position: fixed; z-index: 45; transform: translateX(-50%); display: inline-flex; align-items: center; gap: 5px; height: 28px; padding: 0 10px; border: 0; border-radius: 999px; background: var(--aui-overlay); color: var(--aui-ink-strong); box-shadow: var(--aui-shadow-popover); font-family: var(--aui-font); font-size: 11.5px; font-weight: 500; cursor: pointer; white-space: nowrap; transition: transform 120ms ease, background-color 120ms ease; }
.ui-sqp:hover { background: var(--aui-surface); color: var(--aui-blue); }
.ui-sqp:active { transform: translateX(-50%) scale(0.97); }
`;
