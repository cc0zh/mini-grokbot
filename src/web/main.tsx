import { useState } from "react";
import { createRoot } from "react-dom/client";
import { httpEndpoints } from "../contracts/index.js";
import { AccessEntry } from "./access-entry.js";
import { CommandDeskApp } from "./desk-app.js";
import { deskStorage } from "./state/parsers.js";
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
          if (canSendCredential(token)) {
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

const root = document.getElementById("root");
if (root) {
  initTheme();
  createRoot(root).render(<Access />);
}
