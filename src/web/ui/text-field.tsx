"use client";

import { type ComponentPropsWithRef, type ReactNode, useId, useRef, useState } from "react";

export type TextFieldProps = Omit<ComponentPropsWithRef<"input">, "size" | "prefix"> & {
  readonly label?: ReactNode | undefined;
  readonly hint?: ReactNode | undefined;
  readonly error?: ReactNode | undefined;
  readonly prefix?: ReactNode | undefined;
  readonly suffix?: ReactNode | undefined;
  readonly size?: "sm" | "md" | "lg" | undefined;
  readonly clearable?: boolean | undefined;
  readonly onClear?: (() => void) | undefined;
  readonly inputClassName?: string | undefined;
  readonly inputTestId?: string | undefined;
};

function hasNodeText(v: ReactNode | undefined): boolean {
  return v != null && typeof v !== "boolean" && v !== "";
}

function resolveFieldState(params: {
  readonly type: string;
  readonly revealed: boolean;
  readonly error: ReactNode | undefined;
  readonly hint: ReactNode | undefined;
  readonly clearable: boolean;
  readonly disabled: boolean | undefined;
  readonly readOnly: boolean | undefined;
  readonly textLen: number;
}) {
  const isPassword = params.type === "password";
  const effectiveType = isPassword && params.revealed ? "text" : params.type;
  const hasError = hasNodeText(params.error);
  const msgNode = hasError ? params.error : hasNodeText(params.hint) ? params.hint : null;
  const canClear = params.clearable && !params.disabled && !params.readOnly && params.textLen > 0;
  const showPasswordToggle = isPassword && !params.disabled;
  return { effectiveType, hasError, msgNode, canClear, showPasswordToggle };
}

export function TextField({
  label,
  hint,
  error,
  prefix,
  suffix,
  size = "md",
  clearable = false,
  onClear,
  className,
  inputClassName,
  inputTestId,
  id,
  type = "text",
  value,
  defaultValue,
  onChange,
  disabled,
  readOnly,
  ...rest
}: TextFieldProps) {
  const autoId = useId();
  const inputId = id ?? `${autoId}-input`;
  const msgId = `${autoId}-msg`;
  const inputRef = useRef<HTMLInputElement | null>(null);
  const [uncontrolled, setUncontrolled] = useState(() => String(defaultValue ?? ""));
  const [revealed, setRevealed] = useState(false);

  const currentText = value !== undefined ? String(value) : uncontrolled;
  const st = resolveFieldState({
    type,
    revealed,
    error,
    hint,
    clearable,
    disabled,
    readOnly,
    textLen: currentText.length,
  });

  const handleClear = () => {
    const el = inputRef.current;
    if (!el) return;
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
    setter?.call(el, "");
    el.dispatchEvent(new Event("input", { bubbles: true }));
    el.focus();
    onClear?.();
  };

  return (
    <div
      className={["ui-tfc", className].filter(Boolean).join(" ")}
      data-size={size}
      data-invalid={st.hasError ? "" : undefined}
      data-disabled={disabled ? "" : undefined}
    >
      <style href="ui-text-field-clean" precedence="default">
        {css}
      </style>
      {label != null ? (
        <label className="ui-tfc__label" htmlFor={inputId}>
          {label}
        </label>
      ) : null}
      <div className="ui-tfc__box">
        {prefix != null ? <span className="ui-tfc__affix">{prefix}</span> : null}
        <input
          {...rest}
          ref={inputRef}
          id={inputId}
          data-testid={inputTestId}
          type={st.effectiveType}
          value={value}
          defaultValue={defaultValue}
          disabled={disabled}
          readOnly={readOnly}
          aria-invalid={st.hasError ? true : undefined}
          aria-describedby={st.msgNode ? msgId : undefined}
          onChange={(e) => {
            if (value === undefined) setUncontrolled(e.target.value);
            onChange?.(e);
          }}
          className={["ui-tfc__input", inputClassName].filter(Boolean).join(" ")}
        />
        {suffix != null ? <span className="ui-tfc__affix">{suffix}</span> : null}
        {st.canClear ? (
          <button
            type="button"
            className="ui-tfc__action"
            aria-label="清空输入"
            onClick={handleClear}
          >
            ×
          </button>
        ) : null}
        {st.showPasswordToggle ? (
          <button
            type="button"
            className="ui-tfc__action"
            aria-label={revealed ? "隐藏口令" : "显示口令"}
            onClick={() => setRevealed((r) => !r)}
          >
            {revealed ? "隐" : "显"}
          </button>
        ) : null}
      </div>
      {st.msgNode ? (
        <p id={msgId} className="ui-tfc__msg">
          {st.msgNode}
        </p>
      ) : null}
    </div>
  );
}

const css = /* css */ `
.ui-tfc { --h: 32px; --px: 10px; display: flex; flex-direction: column; gap: 5px; min-width: 0; }
.ui-tfc[data-size="sm"] { --h: 28px; --px: 8.5px; }
.ui-tfc[data-size="lg"] { --h: 36px; --px: 12px; }
.ui-tfc[data-disabled] { opacity: 0.55; }
.ui-tfc__label { font-size: 12px; font-weight: 500; color: var(--aui-muted); }
.ui-tfc__box { display: flex; align-items: center; gap: 6px; height: var(--h); padding: 0 var(--px); border-radius: var(--aui-radius, 7px); background: var(--aui-surface, #ffffff); box-shadow: 0 0 0 0.5px var(--aui-border-strong, rgba(0, 0, 0, 0.14)), 0 1px 2px rgba(0, 0, 0, 0.04); transition: box-shadow 140ms ease; }
.ui-tfc__box:focus-within { box-shadow: 0 0 0 1px var(--aui-ink, rgba(0, 0, 0, 0.42)), 0 1px 2px rgba(0, 0, 0, 0.06); }
.ui-tfc[data-invalid] .ui-tfc__box { box-shadow: 0 0 0 1px var(--aui-danger, #c4320a); }
.ui-tfc__input { flex: 1; min-width: 0; height: 100%; margin: 0; padding: 0; border: 0; outline: 0; background: transparent; font: inherit; font-size: 13px; color: var(--aui-ink); }
.ui-tfc__input::placeholder { color: var(--aui-placeholder); }
.ui-tfc__affix { display: inline-flex; align-items: center; color: var(--aui-muted); flex: none; }
.ui-tfc__action { display: inline-grid; place-items: center; width: 20px; height: 20px; padding: 0; margin: 0; border: 0; border-radius: 4px; background: transparent; color: var(--aui-muted); font-size: 12px; cursor: pointer; }
.ui-tfc__action:hover { background: var(--aui-subtle); color: var(--aui-ink); }
.ui-tfc__msg { margin: 0; font-size: 11.5px; line-height: 1.45; color: var(--aui-muted); }
.ui-tfc[data-invalid] .ui-tfc__msg { color: var(--aui-danger); }
`;
