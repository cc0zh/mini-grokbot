import { GlobalWindow } from "happy-dom";

interface MinimalEnvironment {
  name: string;
  viteEnvironment: string;
  setup(global: Record<PropertyKey, unknown>): Promise<{ teardown(): Promise<void> }>;
}

const SKIP_KEYS = new Set<string>([
  "fetch",
  "undefined",
  "NaN",
  "Infinity",
  "eval",
  "global",
  "globalThis",
  "process",
  "Buffer",
  "console",
  "setTimeout",
  "clearTimeout",
  "setInterval",
  "clearInterval",
  "setImmediate",
  "clearImmediate",
  "queueMicrotask",
  "structuredClone",
  "AbortController",
  "AbortSignal",
  "TextEncoder",
  "TextDecoder",
  "URL",
  "URLSearchParams",
  "Headers",
  "Request",
  "Response",
  "FormData",
  "Blob",
  "File",
]);

function isNonConfigurable(obj: object, key: PropertyKey): boolean {
  const desc = Object.getOwnPropertyDescriptor(obj, key);
  return desc !== undefined && desc.configurable === false;
}

const happyDomFixture: MinimalEnvironment = {
  name: "happy-dom-fixture",
  viteEnvironment: "client",
  async setup(global) {
    const win = new GlobalWindow({
      url: "http://localhost:3000/",
      settings: {
        disableCSSFileLoading: true,
        disableJavaScriptFileLoading: true,
        disableComputedStyleRendering: false,
      },
    });

    const saved = new Map<PropertyKey, PropertyDescriptor | undefined>();
    const installedKeys: PropertyKey[] = [];

    const setGlobal = (key: PropertyKey, value: unknown) => {
      if (typeof key !== "string") return;
      if (SKIP_KEYS.has(key)) return;
      if (isNonConfigurable(global, key)) return;
      saved.set(key, Object.getOwnPropertyDescriptor(global, key));
      Object.defineProperty(global, key, {
        configurable: true,
        writable: true,
        value,
      });
      installedKeys.push(key);
    };

    const domNames = [
      "window",
      "self",
      "document",
      "navigator",
      "localStorage",
      "sessionStorage",
      "location",
      "history",
      "HTMLElement",
      "HTMLInputElement",
      "HTMLTextAreaElement",
      "HTMLSelectElement",
      "HTMLButtonElement",
      "HTMLFormElement",
      "HTMLDivElement",
      "HTMLImageElement",
      "HTMLDetailsElement",
      "SVGElement",
      "Element",
      "Node",
      "Document",
      "DocumentFragment",
      "Event",
      "CustomEvent",
      "MouseEvent",
      "KeyboardEvent",
      "InputEvent",
      "ClipboardEvent",
      "DragEvent",
      "EventTarget",
      "MutationObserver",
      "ResizeObserver",
      "DOMParser",
      "XMLSerializer",
      "Range",
      "Selection",
      "CSSStyleDeclaration",
    ];

    for (const key of domNames) {
      if (key === "window" || key === "self") {
        setGlobal(key, win);
      } else {
        const val = (win as unknown as Record<string, unknown>)[key];
        if (val !== undefined) {
          setGlobal(key, val);
        }
      }
    }

    setGlobal("getComputedStyle", win.getComputedStyle.bind(win));
    setGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => win.requestAnimationFrame(cb));
    setGlobal("cancelAnimationFrame", (id: unknown) =>
      win.cancelAnimationFrame(id as Parameters<typeof win.cancelAnimationFrame>[0]),
    );

    return {
      async teardown() {
        await win.happyDOM.close();
        for (const key of installedKeys.reverse()) {
          // Never delete non-configurable globals such as vitest-setup's globalThis.fetch guard.
          if (isNonConfigurable(global, key)) continue;
          const prev = saved.get(key);
          if (prev) {
            Object.defineProperty(global, key, prev);
          } else {
            delete (global as Record<PropertyKey, unknown>)[key];
          }
        }
      },
    };
  },
};

export default happyDomFixture;
