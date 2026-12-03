import { useEffect, useRef, useState } from "react";

export function AccessEntry({
  denied,
  onSubmit,
}: {
  denied: boolean;
  onSubmit: (credential: string) => void;
}) {
  const [credential, setCredential] = useState("");
  const input = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (denied) input.current?.focus();
  }, [denied]);

  return (
    <main className="grid min-h-full place-items-center bg-background p-4">
      <form
        className="w-full max-w-sm rounded-2xl border border-border bg-card p-6"
        onSubmit={(event) => {
          event.preventDefault();
          if (credential.trim()) onSubmit(credential.trim());
        }}
      >
        <h1 className="mb-5 text-heading1 font-semibold">打开工作台</h1>
        <label htmlFor="access-token" className="text-body-sm font-medium">
          访问凭证
        </label>
        <input
          ref={input}
          id="access-token"
          type="password"
          autoComplete="off"
          value={credential}
          required
          aria-invalid={denied || undefined}
          aria-describedby={denied ? "access-error" : undefined}
          onChange={(event) => setCredential(event.currentTarget.value)}
          className="mt-2 block w-full rounded-lg border border-input bg-background px-3 py-2"
        />
        {denied ? (
          <p id="access-error" className="mt-2 text-body-sm text-warning" role="alert">
            访问凭证不对，请重新输入。
          </p>
        ) : null}
        <button
          type="submit"
          disabled={!credential.trim()}
          className="mt-4 w-full rounded-full bg-primary px-4 py-2 text-primary-foreground hover:bg-primary-hover disabled:bg-primary-disabled disabled:text-muted-foreground"
        >
          进入工作台
        </button>
      </form>
    </main>
  );
}
