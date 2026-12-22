import { useState } from "react";

export interface AuthGateProps {
  initialToken: string;
  authError: string | null;
  onSubmitToken: (token: string) => void;
}

export function AuthGate({ initialToken, authError, onSubmitToken }: AuthGateProps) {
  const [tokenDraft, setTokenDraft] = useState(initialToken);

  return (
    <div className="modal-backdrop">
      <form
        className="modal"
        onSubmit={(e) => {
          e.preventDefault();
          const clean = tokenDraft.trim();
          if (!clean) return;
          onSubmitToken(clean);
        }}
      >
        <h3 style={{ marginTop: 0 }}>FP Core 工作台登录</h3>
        <p style={{ color: "var(--muted)" }}>请输入服务端 `ACCESS_TOKEN`。</p>
        {authError ? <p style={{ color: "var(--danger)" }}>{authError}</p> : null}
        <input
          type="password"
          value={tokenDraft}
          onChange={(e) => setTokenDraft(e.target.value)}
          placeholder="Bearer Token"
          data-testid="token-input"
          style={{ width: "100%", padding: "8px", marginBottom: 10 }}
        />
        <button type="submit" className="primary" data-testid="token-submit">
          进入工作台
        </button>
      </form>
    </div>
  );
}
