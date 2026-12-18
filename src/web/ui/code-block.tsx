"use client";

import { useEffect, useMemo, useRef, useState } from "react";

export function CodeBlock({
  code,
  filename,
  showLineNumbers = true,
  maxHeight,
  highlightLine,
  highlightEndLine,
  highlightNonce,
  testId,
  className,
}: {
  readonly code: string;
  readonly filename?: string | undefined;
  readonly showLineNumbers?: boolean | undefined;
  readonly maxHeight?: number | undefined;
  readonly highlightLine?: number | undefined;
  readonly highlightEndLine?: number | undefined;
  readonly highlightNonce?: number | undefined;
  readonly testId?: string | undefined;
  readonly className?: string | undefined;
}) {
  const [copied, setCopied] = useState(false);
  const bodyRef = useRef<HTMLDivElement | null>(null);
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const lines = useMemo(() => {
    const raw = code.split("\n");
    return raw.map((text, idx) => ({ num: idx + 1, text }));
  }, [code]);

  useEffect(() => {
    return () => {
      if (copyTimerRef.current !== null) clearTimeout(copyTimerRef.current);
    };
  }, []);

  useEffect(() => {
    if (!highlightLine || !bodyRef.current) return;
    const el = bodyRef.current.querySelector<HTMLElement>(`[data-line-number="${highlightLine}"]`);
    el?.scrollIntoView({ block: "center", behavior: "smooth" });
  }, [highlightLine, highlightNonce, code]);

  const handleCopy = () => {
    void navigator.clipboard?.writeText(code).then(() => {
      setCopied(true);
      if (copyTimerRef.current !== null) clearTimeout(copyTimerRef.current);
      copyTimerRef.current = setTimeout(() => {
        copyTimerRef.current = null;
        setCopied(false);
      }, 1300);
    });
  };

  return (
    <div data-testid={testId} className={["ui-cbkc", className].filter(Boolean).join(" ")}>
      <style href="ui-code-block-clean" precedence="default">
        {codeBlockCss}
      </style>
      <div className="ui-cbkc__head">
        <span className="ui-cbkc__file">{filename ?? "源码"}</span>
        <button type="button" onClick={handleCopy} className="ui-cbkc__copy">
          {copied ? "已复制" : "复制"}
        </button>
      </div>
      <div
        ref={bodyRef}
        data-quote-zone="file"
        data-quote-path={filename}
        className="ui-cbkc__body desk-scroll"
        style={maxHeight != null ? { maxHeight: `${maxHeight}px` } : undefined}
      >
        {lines.map((line) => {
          const rangeEnd = highlightEndLine ?? highlightLine;
          const isHl = Boolean(
            highlightLine && line.num >= highlightLine && line.num <= (rangeEnd ?? highlightLine),
          );
          return (
            <div
              key={line.num}
              data-line-number={line.num}
              data-highlighted-line={isHl ? "" : undefined}
              className="ui-cbkc__line"
            >
              {showLineNumbers ? (
                <span className="ui-cbkc__num tabular-nums">{line.num}</span>
              ) : null}
              <span className="ui-cbkc__text">{line.text || " "}</span>
            </div>
          );
        })}
      </div>
    </div>
  );
}

const codeBlockCss = /* css */ `
.ui-cbkc {
  border-radius: var(--aui-radius-lg, 10px);
  background: var(--surface-1);
  box-shadow: inset 0 0 0 0.5px var(--aui-border-strong);
  overflow: hidden;
  font-family: var(--aui-font-mono);
  font-size: 11.5px;
  line-height: 1.55;
}
.ui-cbkc__head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 6px 10px;
  border-bottom: 0.5px solid var(--aui-border);
  background: var(--aui-subtle);
}
.ui-cbkc__file {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-size: 11px;
  color: var(--aui-muted);
}
.ui-cbkc__copy {
  padding: 1px 7px;
  margin: 0;
  border: 0;
  border-radius: 4px;
  background: transparent;
  color: var(--aui-muted);
  font-family: var(--aui-font);
  font-size: 11px;
  cursor: pointer;
}
.ui-cbkc__copy:hover {
  background: var(--aui-subtle-strong);
  color: var(--aui-ink);
}
.ui-cbkc__body {
  padding: 8px 0;
  overflow: auto;
}
.ui-cbkc__line {
  display: flex;
  padding: 0 10px;
}
.ui-cbkc__line[data-highlighted-line] {
  background: var(--aui-blue-soft);
  box-shadow: inset 2px 0 0 var(--aui-blue);
}
.ui-cbkc__num {
  flex: none;
  width: 34px;
  padding-inline-end: 10px;
  text-align: right;
  color: var(--aui-placeholder);
  user-select: none;
}
.ui-cbkc__text {
  flex: 1;
  min-width: 0;
  white-space: pre-wrap;
  overflow-wrap: anywhere;
  color: var(--aui-ink);
}
`;
