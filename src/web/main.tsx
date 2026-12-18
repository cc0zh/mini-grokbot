import { useEffect, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import { httpEndpoints } from "../shared/http.js";
import { CommandDeskApp } from "./desk-app.js";
import { deskStorage } from "./stores/parsers.js";
import { Button } from "./ui/controls.js";
import { Icon } from "./ui/icons.js";
import "./tokens.css";

const tokenKey = "mini-grokbot.access-token";

function storedCredential(): string {
  try {
    return localStorage.getItem(tokenKey) ?? "";
  } catch {
    return "";
  }
}

function rememberCredential(token: string): void {
  try {
    if (token) localStorage.setItem(tokenKey, token);
    else localStorage.removeItem(tokenKey);
  } catch {
    // Session credential remains in memory when storage is unavailable.
  }
}

function canSendCredential(token: string): boolean {
  const authorization = `Bearer ${token}`;
  if (!httpEndpoints.deskSnapshot.request.headers.safeParse({ authorization }).success) {
    return false;
  }
  try {
    new Headers({ authorization });
    return true;
  } catch {
    return false;
  }
}

function extractHashToken(): string {
  try {
    const hash = location.hash;
    if (!hash.startsWith("#")) return "";
    const token = new URLSearchParams(hash.slice(1)).get("token") ?? "";
    if (token) {
      history.replaceState(null, "", `${location.pathname}${location.search}`);
    }
    return token;
  } catch {
    return "";
  }
}

function initTheme(): void {
  deskStorage.applyThemeMode(deskStorage.readThemeMode());
  if (typeof window !== "undefined" && typeof window.matchMedia === "function") {
    const mq = window.matchMedia("(prefers-color-scheme: dark)");
    mq.addEventListener("change", () => {
      if (deskStorage.readThemeMode() === "system") deskStorage.applyThemeMode("system");
    });
  }
}

function AccessEntry({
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
        {accessEntryCss}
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

function Access() {
  const [{ credential, denied }, setAccess] = useState(() => {
    const fromHash = extractHashToken();
    if (fromHash && canSendCredential(fromHash)) {
      rememberCredential(fromHash);
      return { credential: fromHash, denied: false };
    }
    const saved = storedCredential();
    if (!saved || canSendCredential(saved)) return { credential: saved, denied: false };
    rememberCredential("");
    return { credential: "", denied: true };
  });

  if (!credential) {
    return (
      <AccessEntry
        denied={denied}
        onSubmit={(token) => {
          const valid = canSendCredential(token);
          if (valid) {
            rememberCredential(token);
            setAccess({ credential: token, denied: false });
          } else {
            setAccess({ credential: "", denied: true });
          }
        }}
      />
    );
  }

  const request: typeof fetch = async (input, init) => {
    const response = await fetch(input, init);
    if (response.status === 401) {
      if (storedCredential() === credential) rememberCredential("");
      setAccess((state) =>
        state.credential === credential ? { credential: "", denied: true } : state,
      );
    }
    return response;
  };

  return <CommandDeskApp request={request} credential={credential} />;
}

const accessEntryCss = /* css */ `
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

const root = document.getElementById("root");
if (root) {
  initTheme();
  createRoot(root).render(<Access />);
}
