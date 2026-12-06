// The chat shell adapts elie222/rakazo@903a9e3 apps/web/src/pages/shell/chat/
// {chat-column,chat-header}.tsx (Apache-2.0): keep the floating center pill,
// scroll-under transcript and bottom composer, now bound to the selected group.
// T4.5 adapts shell/chat/transcript.tsx and components/ai/CollaborationMarker.tsx:
// use a native jump button with the existing tail threshold and a breathing glyph
// instead of the upstream overlay transition and text shimmer (Apache-2.0).
import { useState } from "react";
import { createRoot } from "react-dom/client";
import { httpEndpoints } from "../contracts/index.js";
import { AccessEntry } from "./access-entry.js";
import { CommandDeskApp } from "./desk-app.js";
import "./workbench.css";

const tokenKey = "mini-grokbot.access-token";

function storedCredential() {
  try {
    return localStorage.getItem(tokenKey) ?? "";
  } catch {
    return "";
  }
}

function rememberCredential(token: string) {
  try {
    if (token) localStorage.setItem(tokenKey, token);
    else localStorage.removeItem(tokenKey);
  } catch {
    // Browser storage can be unavailable; this session can still use the credential.
  }
}

function canSendCredential(token: string) {
  const authorization = `Bearer ${token}`;
  if (!httpEndpoints.deskSnapshot.request.headers.safeParse({ authorization }).success)
    return false;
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
  const system = matchMedia("(prefers-color-scheme: light)");
  const applyTheme = () => {
    document.documentElement.dataset.theme = system.matches ? "light" : "dark";
  };
  applyTheme();
  system.addEventListener("change", applyTheme);
  const app = createRoot(root);
  app.render(<Access />);
}
