import { ArrowRight, Lock } from "lucide-react";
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
    <main className="grid min-h-full place-items-center bg-background p-6">
      <form
        className="apple-vibrancy-sheet apple-fade-in w-full max-w-[22rem] rounded-2xl border border-border p-7"
        onSubmit={(event) => {
          event.preventDefault();
          if (credential.trim()) onSubmit(credential.trim());
        }}
      >
        <div className="mb-6 flex flex-col items-center text-center">
          <div className="mb-3.5 grid size-11 place-items-center rounded-2xl bg-secondary text-foreground">
            <Lock size={18} strokeWidth={1.8} />
          </div>
          <h1 className="text-title font-semibold tracking-[-0.02em] text-foreground">
            打开 AI 指挥台
          </h1>
          <p className="mt-1 text-caption text-muted-foreground">
            本地私有会话 · 输入访问凭证以解锁
          </p>
        </div>

        <label
          htmlFor="access-token"
          className="block text-caption font-medium text-muted-foreground"
        >
          访问凭证
        </label>
        <input
          ref={input}
          id="access-token"
          type="password"
          autoComplete="off"
          placeholder="输入 ACCESS_TOKEN"
          value={credential}
          required
          aria-invalid={denied || undefined}
          aria-describedby={denied ? "access-error" : undefined}
          onChange={(event) => setCredential(event.currentTarget.value)}
          className="mt-1.5 block w-full rounded-xl border border-input bg-background/80 px-3.5 py-2.5 text-body-sm text-foreground placeholder:text-faint-foreground transition focus:border-primary focus:outline-none focus:ring-2 focus:ring-primary/20"
        />

        {denied ? (
          <p
            id="access-error"
            className="mt-2 text-caption font-medium text-destructive"
            role="alert"
          >
            访问凭证不对，请重新输入。
          </p>
        ) : null}

        <button
          type="submit"
          disabled={!credential.trim()}
          className="apple-press mt-5 inline-flex w-full items-center justify-center gap-1.5 rounded-xl bg-primary px-4 py-2.5 text-body-sm font-medium text-primary-foreground hover:bg-primary-hover disabled:bg-primary-disabled disabled:text-muted-foreground"
        >
          <span>进入工作台</span>
          <ArrowRight size={15} />
        </button>
      </form>
    </main>
  );
}
