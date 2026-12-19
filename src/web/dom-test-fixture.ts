import { imageSize } from "image-size";
import { act, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";

type DomControlElement = HTMLElement & {
  value: string;
  disabled: boolean;
  type: string;
  checked: boolean;
  files: FileList | File[] | null;
};

type HappyDomWindowHost = Window & {
  happyDOM?: { settings: { device: { prefersColorScheme: string } } };
};

function setNativeControlValue(el: HTMLElement, next: string): void {
  const proto =
    el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
  const setter = Object.getOwnPropertyDescriptor(proto, "value")?.set;
  if (setter) {
    setter.call(el, next);
  } else {
    (el as HTMLInputElement).value = next;
  }
}

function findTextNodeContaining(root: Node, needle: string): { node: Node; offset: number } {
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  let current = walker.nextNode();
  while (current) {
    const idx = (current.nodeValue ?? "").indexOf(needle);
    if (idx >= 0) return { node: current, offset: idx };
    current = walker.nextNode();
  }
  return { node: root.firstChild ?? root, offset: 0 };
}

export type DomHarness = {
  readonly doc: Document;
  readonly win: Window & typeof globalThis;
  readonly clipboardWrites: string[];
  readonly getByTestId: (testId: string) => DomControlElement;
  readonly queryByTestId: (testId: string) => DomControlElement | null;
  readonly queryAllByTestId: (testId: string) => DomControlElement[];
  readonly click: (target: Element | string) => Promise<void>;
  readonly dblClick: (target: Element | string) => Promise<void>;
  readonly inputText: (target: Element | string, value: string) => Promise<void>;
  readonly changeFiles: (target: Element | string, files: File[]) => Promise<void>;
  readonly pasteFiles: (
    target: Element | string,
    files: File[],
    plainText?: string,
  ) => Promise<void>;
  readonly keyDown: (
    target: EventTarget | string,
    key: string,
    extra?: KeyboardEventInit & { readonly keyCode?: number | undefined },
  ) => Promise<KeyboardEvent>;
  readonly mouseDown: (target: EventTarget | string, extra?: MouseEventInit) => Promise<MouseEvent>;
  readonly pointerDown: (
    target: EventTarget | string,
    extra?: PointerEventInit,
  ) => Promise<PointerEvent>;
  readonly pointerMove: (
    target: EventTarget | string,
    extra?: PointerEventInit,
  ) => Promise<PointerEvent>;
  readonly pointerUp: (
    target: EventTarget | string,
    extra?: PointerEventInit,
  ) => Promise<PointerEvent>;
  readonly selectTextInElement: (target: Element | string, text: string) => Promise<void>;
  readonly flush: (rounds?: number) => Promise<void>;
  readonly cleanup: () => Promise<void>;
};

export async function mountDom(
  element: ReactElement,
  options?: { readonly prefersDark?: boolean; readonly initialNav?: Record<string, unknown> },
): Promise<DomHarness> {
  const globals = globalThis as Record<string, unknown>;
  const win = window;
  const doc = document;
  const deviceSettings = (win as HappyDomWindowHost).happyDOM?.settings.device;
  const prevColorScheme = deviceSettings?.prefersColorScheme ?? "light";
  const originalClipboardWrite = navigator.clipboard.writeText;
  const restore = (target: object, key: string) => {
    const descriptor = Object.getOwnPropertyDescriptor(target, key);
    return () => {
      if (descriptor) Object.defineProperty(target, key, descriptor);
      else Reflect.deleteProperty(target, key);
    };
  };
  const restoreWindow = [
    restore(globals, "IS_REACT_ACT_ENVIRONMENT"),
    restore(globals, "createImageBitmap"),
    restore(win, "innerWidth"),
    restore(win, "innerHeight"),
    restore(navigator.clipboard, "writeText"),
    restore(HTMLCanvasElement.prototype, "getContext"),
    restore(HTMLCanvasElement.prototype, "toBlob"),
  ];
  globals.IS_REACT_ACT_ENVIRONMENT = true;
  Object.defineProperty(win, "innerWidth", { value: 1280, configurable: true, writable: true });
  Object.defineProperty(win, "innerHeight", { value: 800, configurable: true, writable: true });

  win.sessionStorage.clear();
  win.localStorage.clear();
  if (options?.initialNav) {
    const nav = JSON.stringify(options.initialNav);
    win.localStorage.setItem("desk.nav.v3", nav);
    win.sessionStorage.setItem("desk.nav.v3", nav);
  }
  if (deviceSettings) {
    deviceSettings.prefersColorScheme = options?.prefersDark ? "dark" : "light";
  }

  const clipboardWrites: string[] = [];
  navigator.clipboard.writeText = async (txt: string) => {
    clipboardWrites.push(txt);
    await originalClipboardWrite.call(navigator.clipboard, txt);
  };

  globals.createImageBitmap = async (file: Blob) => {
    const { width, height } = imageSize(new Uint8Array(await file.arrayBuffer()));
    return { width, height, close: () => {} };
  };

  HTMLCanvasElement.prototype.getContext = ((contextId: string) => {
    if (contextId !== "2d") return null;
    return {
      drawImage: () => {},
      getImageData: (_x: number, _y: number, w: number, h: number) => ({
        data: new Uint8ClampedArray(Math.max(4, w * h * 4)).fill(255),
      }),
    } as unknown as CanvasRenderingContext2D;
  }) as typeof HTMLCanvasElement.prototype.getContext;
  HTMLCanvasElement.prototype.toBlob = (cb: BlobCallback) => cb(null);

  const container = doc.createElement("div");
  doc.body.appendChild(container);
  const root: Root = createRoot(container);

  const flush = async (rounds = 3) => {
    await act(async () => {
      for (let i = 0; i < rounds; i += 1) {
        await new Promise<void>((resolve) => {
          const channel = new MessageChannel();
          channel.port1.onmessage = () => {
            channel.port1.close();
            channel.port2.close();
            resolve();
          };
          channel.port2.postMessage(null);
        });
      }
    });
  };

  let cleaned = false;
  const cleanup = async () => {
    if (cleaned) return;
    cleaned = true;
    try {
      win.getSelection()?.removeAllRanges();
      await act(async () => root.unmount());
    } finally {
      container.remove();
      doc.documentElement.removeAttribute("data-theme");
      doc.documentElement.className = "";
      win.sessionStorage.clear();
      win.localStorage.clear();
      if (deviceSettings) deviceSettings.prefersColorScheme = prevColorScheme;
      for (const undo of restoreWindow) undo();
    }
  };

  try {
    await act(async () => root.render(element));
    await flush(2);
  } catch (error) {
    await cleanup();
    throw error;
  }

  const resolveEl = (target: Element | string): DomControlElement => {
    if (typeof target !== "string") return target as DomControlElement;
    const byTestId = doc.querySelector(`[data-testid="${target}"]`);
    if (byTestId) return byTestId as DomControlElement;
    const bySelector = doc.querySelector(target);
    if (!bySelector) throw new Error(`Element not found for "${target}"`);
    return bySelector as DomControlElement;
  };

  const resolveTarget = (target: EventTarget | string): EventTarget =>
    typeof target === "string" ? resolveEl(target) : target;

  return {
    doc,
    win,
    clipboardWrites,
    getByTestId: (testId: string) => {
      const el = doc.querySelector(`[data-testid="${testId}"]`);
      if (!el) throw new Error(`Missing [data-testid="${testId}"]`);
      return el as DomControlElement;
    },
    queryByTestId: (testId: string) =>
      doc.querySelector(`[data-testid="${testId}"]`) as DomControlElement | null,
    queryAllByTestId: (testId: string) =>
      Array.from(doc.querySelectorAll(`[data-testid="${testId}"]`)) as DomControlElement[],
    click: async (target) => {
      const el = resolveEl(target);
      await act(async () => {
        el.click();
      });
      await flush(1);
    },
    dblClick: async (target) => {
      const el = resolveEl(target);
      await act(async () => {
        el.dispatchEvent(new MouseEvent("dblclick", { bubbles: true, cancelable: true }));
      });
      await flush(1);
    },
    inputText: async (target, value) => {
      const el = resolveEl(target);
      await act(async () => {
        el.focus();
        setNativeControlValue(el, value);
        if (
          (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement) &&
          el.type !== "number"
        ) {
          try {
            el.setSelectionRange(value.length, value.length);
          } catch {}
        }
        el.dispatchEvent(new InputEvent("input", { bubbles: true, cancelable: true, data: value }));
        el.dispatchEvent(new KeyboardEvent("keyup", { bubbles: true, cancelable: true }));
        el.dispatchEvent(new Event("change", { bubbles: true, cancelable: true }));
      });
      await flush(1);
    },
    changeFiles: async (target, files) => {
      const el = resolveEl(target);
      await act(async () => {
        Object.defineProperty(el, "files", { value: files, configurable: true });
        (
          el as unknown as { _valueTracker?: { setValue: (v: string) => void } }
        )._valueTracker?.setValue("__file_reset__");
        el.dispatchEvent(new Event("change", { bubbles: true, cancelable: true }));
      });
      await flush(3);
    },
    pasteFiles: async (target, files, plainText = "") => {
      const el = resolveEl(target);
      await act(async () => {
        const dt = new DataTransfer();
        if (plainText) dt.setData("text/plain", plainText);
        for (const file of files) dt.items.add(file);
        el.dispatchEvent(
          new ClipboardEvent("paste", { bubbles: true, cancelable: true, clipboardData: dt }),
        );
      });
      await flush(2);
    },
    keyDown: async (target, key, extra) => {
      const resolved = resolveTarget(target);
      const ev = new KeyboardEvent("keydown", {
        bubbles: true,
        cancelable: true,
        key,
        code: extra?.code ?? key,
        ...extra,
      });
      if (typeof extra?.keyCode === "number" && ev.keyCode !== extra.keyCode) {
        Object.defineProperty(ev, "keyCode", { get: () => extra.keyCode });
      }
      await act(async () => {
        resolved.dispatchEvent(ev);
      });
      await flush(1);
      return ev;
    },
    mouseDown: async (target, extra) => {
      const resolved = resolveTarget(target);
      const ev = new MouseEvent("mousedown", {
        bubbles: true,
        cancelable: true,
        button: 0,
        ...extra,
      });
      await act(async () => {
        resolved.dispatchEvent(ev);
      });
      await flush(1);
      return ev;
    },
    pointerDown: async (target, extra) => {
      const resolved = resolveTarget(target);
      const ev = new PointerEvent("pointerdown", {
        bubbles: true,
        cancelable: true,
        button: 0,
        pointerId: 1,
        ...extra,
      });
      await act(async () => {
        resolved.dispatchEvent(ev);
      });
      await flush(1);
      return ev;
    },
    pointerMove: async (target, extra) => {
      const resolved = resolveTarget(target);
      const ev = new PointerEvent("pointermove", {
        bubbles: true,
        cancelable: true,
        button: 0,
        pointerId: 1,
        ...extra,
      });
      await act(async () => {
        resolved.dispatchEvent(ev);
      });
      await flush(1);
      return ev;
    },
    pointerUp: async (target, extra) => {
      const resolved = resolveTarget(target);
      const ev = new PointerEvent("pointerup", {
        bubbles: true,
        cancelable: true,
        button: 0,
        pointerId: 1,
        ...extra,
      });
      await act(async () => {
        resolved.dispatchEvent(ev);
      });
      await flush(1);
      return ev;
    },
    selectTextInElement: async (target, text) => {
      const el = resolveEl(target);
      const rangeRect = new DOMRect(140, 150, 240, 22);
      const scroller = el.closest<HTMLElement>(".desk-scroll");
      if (scroller && scroller.getBoundingClientRect().height === 0) {
        scroller.getBoundingClientRect = () => new DOMRect(236, 44, 804, 716);
      }
      const { node, offset } = findTextNodeContaining(el, text);
      const range = doc.createRange();
      if (
        node.nodeType === Node.TEXT_NODE &&
        (node.nodeValue ?? "").length >= offset + text.length
      ) {
        range.setStart(node, offset);
        range.setEnd(node, offset + text.length);
      } else {
        range.selectNodeContents(node);
      }
      range.getBoundingClientRect = () => rangeRect;
      range.getClientRects = () => [rangeRect] as unknown as DOMRectList;

      await act(async () => {
        const sel = win.getSelection();
        sel?.removeAllRanges();
        sel?.addRange(range);
        el.dispatchEvent(new MouseEvent("mouseup", { bubbles: true, cancelable: true }));
        doc.dispatchEvent(new Event("selectionchange"));
      });
      await flush(1);
    },
    flush,
    cleanup,
  };
}
