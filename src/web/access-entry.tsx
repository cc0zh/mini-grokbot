"use client";

import { useEffect, useRef, useState } from "react";
import { Button } from "./ui/button.js";
import { Icon } from "./ui/icons.js";

export function AccessEntry({
  denied,
  onSubmit,
}: {
  readonly denied: boolean;
  readonly onSubmit: (credential: string) => void;
}) {
  const [credential, setCredential] = useState("");
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (denied) inputRef.current?.focus();
  }, [denied]);

  return (
    <main className="desk-auth">
      <style href="ui-desk-access-entry" precedence="default">
        {css}
      </style>
      <form
        className="desk-auth__card"
        onSubmit={(event) => {
          event.preventDefault();
          if (credential.trim()) onSubmit(credential.trim());
        }}
      >
        <div className="desk-auth__head">
          <div className="desk-auth__icon">
            <Icon name="lock" size={17} />
          </div>
          <h1 className="desk-auth__title">打开 AI 指挥台</h1>
          <p className="desk-auth__sub">本地私有会话 · 输入访问凭证以解锁</p>
        </div>

        <label htmlFor="access-token" className="desk-auth__label">
          访问凭证
        </label>
        <input
          ref={inputRef}
          id="access-token"
          type="password"
          autoComplete="off"
          placeholder="输入访问口令"
          value={credential}
          required
          aria-invalid={denied || undefined}
          aria-describedby={denied ? "access-error" : undefined}
          onChange={(event) => setCredential(event.currentTarget.value)}
          className="desk-auth__input"
        />

        {denied ? (
          <p id="access-error" role="alert" className="desk-auth__error">
            访问凭证不对，请重新输入。
          </p>
        ) : null}

        <Button
          type="submit"
          variant="primary"
          size="md"
          disabled={!credential.trim()}
          className="desk-auth__submit"
        >
          <span>进入工作台</span>
          <Icon name="arrow-right" size={14} />
        </Button>
      </form>
    </main>
  );
}

const css = /* css */ `
.desk-auth { display: grid; min-height: 100%; place-items: center; padding: 24px; background: var(--aui-canvas); color: var(--aui-ink); }
.desk-auth__card { width: 100%; max-width: 348px; padding: 26px 24px 22px; border-radius: 14px; background: var(--aui-surface); box-shadow: var(--aui-shadow-popover); display: flex; flex-direction: column; }
.desk-auth__head { display: flex; flex-direction: column; align-items: center; text-align: center; margin-bottom: 20px; }
.desk-auth__icon { display: grid; place-items: center; width: 40px; height: 40px; margin-bottom: 12px; border-radius: 11px; background: var(--surface-2); color: var(--aui-ink-strong); }
.desk-auth__title { margin: 0; font-size: 17px; font-weight: 600; color: var(--aui-ink-strong); }
.desk-auth__sub { margin: 5px 0 0; font-size: 12.5px; color: var(--aui-muted); }
.desk-auth__label { font-size: 12px; font-weight: 500; color: var(--aui-muted); margin-bottom: 6px; }
.desk-auth__input { width: 100%; height: 36px; padding: 0 11px; border: 0; border-radius: 8px; background: var(--surface-1); box-shadow: inset 0 0 0 0.5px var(--aui-border-strong); color: var(--aui-ink); font: inherit; font-size: 13px; outline: none; }
.desk-auth__input:focus { box-shadow: inset 0 0 0 1px var(--aui-ink); }
.desk-auth__error { margin: 8px 0 0; font-size: 12px; font-weight: 500; color: var(--aui-danger); }
.desk-auth__submit { margin-top: 18px; width: 100%; }
`;
