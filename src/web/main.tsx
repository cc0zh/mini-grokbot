import { useState } from "react";
import { createRoot } from "react-dom/client";
import { AccessEntry } from "./access-entry.js";
import { CommandDeskApp } from "./desk-app.js";
import "./tokens.css";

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
    // ignore storage errors
  }
}

function canSendCredential(token: string) {
  if (!token.trim()) return false;
  try {
    new Headers({ authorization: `Bearer ${token}` });
    return true;
  } catch {
    return false;
  }
}

function Access() {
  const [{ credential, denied }, setAccess] = useState(() => {
    const saved = storedCredential();
    return saved && canSendCredential(saved)
      ? { credential: saved, denied: false }
      : { credential: "", denied: false };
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
      setAccess({ credential: "", denied: true });
    }
    return response;
  };

  return <CommandDeskApp request={request} credential={credential} />;
}

const root = document.getElementById("root");
if (root) {
  createRoot(root).render(<Access />);
}
