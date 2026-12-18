import { act, type ReactElement } from "react";
import type { Root } from "react-dom/client";
import type { AttentionItem } from "../shared/attention-protocol.js";
import type {
  DeskContextTelemetry,
  DeskSessionSnapshot,
  DeskSnapshot,
  DeskTopicView,
  DeskTurnToolReceipt,
  StageSubagentSummary,
} from "../shared/http.js";
import type { MemoryItem } from "../shared/memory-protocol.js";
import type { Schedule } from "../shared/schedule-protocol.js";
import type {
  DeskSseDataMap,
  DeskWorkerSummary,
  Message,
  Run,
  SecretarySession,
  TaskMeta,
  WorkerSession,
} from "../shared/session-protocol.js";
import type { PublicSkillMeta } from "../shared/skill-protocol.js";
import type { WorkflowRunSummary } from "../shared/workflow-protocol.js";
import type {
  Checkpoint,
  DeskSnapshotFileDiffResponse,
  WorkspaceEntry,
  WorkspacePreview,
} from "../shared/workspace-protocol.js";
import type { DeskRewindPreview as DeskRewindCheckpointPreview } from "./stores/desk-api.js";

type DeskBlockedToolAttempt = DeskSseDataMap["desk.run_finished"]["blockedToolAttempts"][number];

export type FakeRect = {
  readonly top: number;
  readonly left: number;
  readonly right: number;
  readonly bottom: number;
  readonly width: number;
  readonly height: number;
  readonly x: number;
  readonly y: number;
};

type ListenerEntry = {
  readonly listener: EventListenerOrEventListenerObject;
  readonly capture: boolean;
  readonly once: boolean;
};

function normalizeCapture(options?: boolean | AddEventListenerOptions): boolean {
  if (typeof options === "boolean") return options;
  return Boolean(options?.capture);
}

function normalizeOnce(options?: boolean | AddEventListenerOptions): boolean {
  if (typeof options === "boolean") return false;
  return Boolean(options?.once);
}

function camelToKebab(str: string): string {
  return str.replace(/[A-Z]/g, (m) => `-${m.toLowerCase()}`);
}

function kebabToCamel(str: string): string {
  return str.replace(/-([a-z])/g, (_, c: string) => c.toUpperCase());
}

export class FakeEvent {
  readonly type: string;
  readonly bubbles: boolean;
  readonly cancelable: boolean;
  readonly isTrusted = true;
  readonly timeStamp = Date.now();
  defaultPrevented = false;
  propagationStopped = false;
  immediatePropagationStopped = false;
  eventPhase = 0;
  target: unknown = null;
  currentTarget: unknown = null;
  relatedTarget: unknown = null;
  key = "";
  code = "";
  keyCode = 0;
  which = 0;
  shiftKey = false;
  ctrlKey = false;
  metaKey = false;
  altKey = false;
  isComposing = false;
  button = 0;
  buttons = 0;
  clientX = 0;
  clientY = 0;
  pointerId = 1;
  detail = 0;
  clipboardData: {
    getData: (type: string) => string;
    files: File[];
    items: Array<{ kind: string; type: string; getAsFile: () => File | null }>;
  } | null = null;
  dataTransfer: { files: File[] } | null = null;

  constructor(type: string, init?: Record<string, unknown>) {
    this.type = type;
    this.bubbles = init?.bubbles !== undefined ? Boolean(init.bubbles) : true;
    this.cancelable = init?.cancelable !== undefined ? Boolean(init.cancelable) : true;
    if (init) {
      for (const [k, v] of Object.entries(init)) {
        if (k === "bubbles" || k === "cancelable") continue;
        (this as Record<string, unknown>)[k] = v;
      }
    }
  }

  preventDefault(): void {
    if (this.cancelable) this.defaultPrevented = true;
  }

  stopPropagation(): void {
    this.propagationStopped = true;
  }

  stopImmediatePropagation(): void {
    this.propagationStopped = true;
    this.immediatePropagationStopped = true;
  }
}

export class FakeEventTarget {
  private readonly listenersByType = new Map<string, ListenerEntry[]>();

  addEventListener(
    type: string,
    listener: EventListenerOrEventListenerObject | null,
    options?: boolean | AddEventListenerOptions,
  ): void {
    if (!listener) return;
    const capture = normalizeCapture(options);
    const once = normalizeOnce(options);
    const list = this.listenersByType.get(type) ?? [];
    if (list.some((entry) => entry.listener === listener && entry.capture === capture)) return;
    list.push({ listener, capture, once });
    this.listenersByType.set(type, list);
  }

  removeEventListener(
    type: string,
    listener: EventListenerOrEventListenerObject | null,
    options?: boolean | EventListenerOptions,
  ): void {
    if (!listener) return;
    const capture = normalizeCapture(options);
    const list = this.listenersByType.get(type);
    if (!list) return;
    const next = list.filter(
      (entry) => !(entry.listener === listener && entry.capture === capture),
    );
    if (next.length > 0) this.listenersByType.set(type, next);
    else this.listenersByType.delete(type);
  }

  invokeListeners(event: FakeEvent, capturePhase: boolean | "target"): void {
    const list = this.listenersByType.get(event.type);
    if (!list || list.length === 0) return;
    for (const entry of [...list]) {
      if (event.immediatePropagationStopped) break;
      if (capturePhase !== "target" && entry.capture !== capturePhase) continue;
      if (entry.once) {
        this.removeEventListener(event.type, entry.listener, entry.capture);
      }
      event.currentTarget = this;
      if (typeof entry.listener === "function") {
        entry.listener.call(this, event as unknown as Event);
      } else {
        entry.listener.handleEvent(event as unknown as Event);
      }
    }
  }

  protected buildPropagationPath(): FakeEventTarget[] {
    return [this];
  }

  dispatchEvent(rawEvent: Event | FakeEvent): boolean {
    const event =
      rawEvent instanceof FakeEvent
        ? rawEvent
        : new FakeEvent((rawEvent as Event).type, {
            bubbles: (rawEvent as Event).bubbles,
            cancelable: (rawEvent as Event).cancelable,
          });
    if (!event.target) event.target = this;
    const path = this.buildPropagationPath();
    const ancestors = path.slice(1);

    event.eventPhase = 1;
    for (let i = ancestors.length - 1; i >= 0; i--) {
      if (event.propagationStopped) break;
      ancestors[i]?.invokeListeners(event, true);
    }

    if (!event.propagationStopped) {
      event.eventPhase = 2;
      path[0]?.invokeListeners(event, "target");
    }

    if (event.bubbles && !event.propagationStopped) {
      event.eventPhase = 3;
      for (const ancestor of ancestors) {
        if (event.propagationStopped) break;
        ancestor.invokeListeners(event, false);
      }
    }

    event.currentTarget = null;
    event.eventPhase = 0;
    return !event.defaultPrevented;
  }
}

export class FakeNode extends FakeEventTarget {
  static readonly ELEMENT_NODE = 1;
  static readonly TEXT_NODE = 3;
  static readonly COMMENT_NODE = 8;
  static readonly DOCUMENT_NODE = 9;
  static readonly DOCUMENT_FRAGMENT_NODE = 11;

  readonly nodeType: number;
  readonly nodeName: string;
  readonly tagName: string;
  readonly namespaceURI: string;
  ownerDocument: FakeDocument | null;
  parentNode: FakeNode | null = null;
  childNodes: FakeNode[] = [];
  children: FakeElement[] = [];
  nodeValue: string | null = null;
  private _textFallback = "";

  constructor(
    nodeType: number,
    tagName: string,
    ownerDoc: FakeDocument | null,
    ns = "http://www.w3.org/1999/xhtml",
  ) {
    super();
    this.nodeType = nodeType;
    this.tagName = tagName;
    this.nodeName = tagName;
    this.ownerDocument = ownerDoc;
    this.namespaceURI = ns;
  }

  get parentElement(): FakeElement | null {
    return this.parentNode instanceof FakeElement ? this.parentNode : null;
  }

  get firstChild(): FakeNode | null {
    return this.childNodes[0] ?? null;
  }

  get lastChild(): FakeNode | null {
    return this.childNodes[this.childNodes.length - 1] ?? null;
  }

  get nextSibling(): FakeNode | null {
    if (!this.parentNode) return null;
    const idx = this.parentNode.childNodes.indexOf(this);
    return idx >= 0 ? (this.parentNode.childNodes[idx + 1] ?? null) : null;
  }

  get previousSibling(): FakeNode | null {
    if (!this.parentNode) return null;
    const idx = this.parentNode.childNodes.indexOf(this);
    return idx > 0 ? (this.parentNode.childNodes[idx - 1] ?? null) : null;
  }

  get isConnected(): boolean {
    let cur: FakeNode | null = this;
    while (cur) {
      if (cur.nodeType === 9) return true;
      cur = cur.parentNode;
    }
    return false;
  }

  get textContent(): string {
    if (this.nodeType === 3) return this.nodeValue ?? "";
    if (this.nodeType === 8) return this.nodeValue ?? "";
    if (this.childNodes.length === 0) return this._textFallback;
    return this.childNodes.map((c) => c.textContent).join("");
  }

  set textContent(val: string) {
    const str = val == null ? "" : String(val);
    if (this.nodeType === 3 || this.nodeType === 8) {
      this.nodeValue = str;
      return;
    }
    for (const c of this.childNodes) c.parentNode = null;
    this.childNodes = [];
    this.children = [];
    this._textFallback = "";
    if (str.length > 0 && this.ownerDocument) {
      this.appendChild(this.ownerDocument.createTextNode(str));
    } else {
      this._textFallback = str;
    }
  }

  protected override buildPropagationPath(): FakeEventTarget[] {
    const path: FakeEventTarget[] = [];
    let cur: FakeNode | null = this;
    while (cur) {
      path.push(cur);
      cur = cur.parentNode;
    }
    const doc = this.ownerDocument;
    if (doc && path[path.length - 1] !== doc) {
      path.push(doc);
    }
    if (doc?.defaultView) {
      path.push(doc.defaultView);
    }
    return path;
  }

  private syncChildren(): void {
    this.children = this.childNodes.filter((n): n is FakeElement => n instanceof FakeElement);
  }

  appendChild<T extends FakeNode>(child: T): T {
    if (child.nodeType === 11) {
      for (const grand of [...child.childNodes]) {
        this.appendChild(grand);
      }
      return child;
    }
    if (child.parentNode) child.parentNode.removeChild(child);
    child.parentNode = this;
    this._textFallback = "";
    this.childNodes.push(child);
    this.syncChildren();
    return child;
  }

  insertBefore<T extends FakeNode>(child: T, ref: FakeNode | null): T {
    if (!ref) return this.appendChild(child);
    if (child.nodeType === 11) {
      for (const grand of [...child.childNodes]) {
        this.insertBefore(grand, ref);
      }
      return child;
    }
    if (child.parentNode) child.parentNode.removeChild(child);
    child.parentNode = this;
    this._textFallback = "";
    const idx = this.childNodes.indexOf(ref);
    if (idx >= 0) this.childNodes.splice(idx, 0, child);
    else this.childNodes.push(child);
    this.syncChildren();
    return child;
  }

  removeChild<T extends FakeNode>(child: T): T {
    const idx = this.childNodes.indexOf(child);
    if (idx >= 0) {
      this.childNodes.splice(idx, 1);
      child.parentNode = null;
      this.syncChildren();
    }
    return child;
  }

  replaceChild<T extends FakeNode>(newChild: FakeNode, oldChild: T): T {
    this.insertBefore(newChild, oldChild);
    return this.removeChild(oldChild);
  }

  remove(): void {
    if (this.parentNode) this.parentNode.removeChild(this);
  }

  contains(other: FakeNode | null): boolean {
    let cur: FakeNode | null = other;
    while (cur) {
      if (cur === this) return true;
      cur = cur.parentNode;
    }
    return false;
  }
}

export class FakeElement extends FakeNode {
  readonly attributes = new Map<string, string>();
  readonly dataset: Record<string, string>;
  readonly style: Record<string, unknown>;
  readonly classList: {
    add: (...tokens: string[]) => void;
    remove: (...tokens: string[]) => void;
    toggle: (token: string, force?: boolean) => boolean;
    contains: (token: string) => boolean;
    toString: () => string;
  };
  private readonly styleMap = new Map<string, string>();
  private _value = "";
  private _valueExplicit = false;
  private _checked = false;
  defaultValue = "";
  defaultChecked = false;
  selected = false;
  oninput: unknown = null;
  onchange: unknown = null;
  files: File[] | null = null;
  selectionStart = 0;
  selectionEnd = 0;
  scrollTop = 0;
  scrollLeft = 0;
  scrollHeight = 400;
  clientHeight = 600;
  clientWidth = 800;
  offsetWidth = 240;
  offsetHeight = 160;
  width = 300;
  height = 150;
  private customRect: FakeRect | null = null;

  constructor(tagName: string, ownerDoc: FakeDocument, ns = "http://www.w3.org/1999/xhtml") {
    super(1, ns === "http://www.w3.org/1999/xhtml" ? tagName.toUpperCase() : tagName, ownerDoc, ns);

    const attrs = this.attributes;
    this.dataset = new Proxy({} as Record<string, string>, {
      get(_target, prop) {
        if (typeof prop !== "string") return undefined;
        return attrs.get(`data-${camelToKebab(prop)}`);
      },
      set(_target, prop, value) {
        if (typeof prop === "string") {
          attrs.set(`data-${camelToKebab(prop)}`, String(value));
        }
        return true;
      },
      deleteProperty(_target, prop) {
        if (typeof prop === "string") {
          attrs.delete(`data-${camelToKebab(prop)}`);
        }
        return true;
      },
      has(_target, prop) {
        return typeof prop === "string" && attrs.has(`data-${camelToKebab(prop)}`);
      },
      ownKeys() {
        const keys: string[] = [];
        for (const k of attrs.keys()) {
          if (k.startsWith("data-")) keys.push(kebabToCamel(k.slice(5)));
        }
        return keys;
      },
      getOwnPropertyDescriptor(_target, prop) {
        if (typeof prop === "string" && attrs.has(`data-${camelToKebab(prop)}`)) {
          return {
            configurable: true,
            enumerable: true,
            value: attrs.get(`data-${camelToKebab(prop)}`),
          };
        }
        return undefined;
      },
    });

    const styleMap = this.styleMap;
    const styleMethods: Record<string, unknown> = {
      setProperty: (k: string, v: string | null) => {
        if (v == null || v === "") styleMap.delete(k);
        else styleMap.set(k, String(v));
      },
      removeProperty: (k: string) => {
        const prev = styleMap.get(k) ?? "";
        styleMap.delete(k);
        return prev;
      },
      getPropertyValue: (k: string) => styleMap.get(k) ?? "",
    };
    this.style = new Proxy(styleMethods, {
      get(target, prop) {
        if (typeof prop === "string" && prop in target) return target[prop];
        if (prop === "cssText") {
          return [...styleMap.entries()].map(([k, v]) => `${k}: ${v};`).join(" ");
        }
        if (typeof prop === "string") {
          return styleMap.get(prop.startsWith("--") ? prop : camelToKebab(prop)) ?? "";
        }
        return undefined;
      },
      set(target, prop, value) {
        if (prop === "cssText") {
          styleMap.clear();
          const raw = String(value ?? "");
          for (const part of raw.split(";")) {
            const idx = part.indexOf(":");
            if (idx > 0) {
              const k = part.slice(0, idx).trim();
              const v = part.slice(idx + 1).trim();
              if (k && v) styleMap.set(k, v);
            }
          }
          return true;
        }
        if (typeof prop === "string" && !(prop in target)) {
          const key = prop.startsWith("--") ? prop : camelToKebab(prop);
          if (value == null || value === "") styleMap.delete(key);
          else styleMap.set(key, String(value));
        }
        return true;
      },
    });

    const readTokens = () =>
      (this.attributes.get("class") ?? "")
        .split(/\s+/)
        .map((t) => t.trim())
        .filter(Boolean);
    const writeTokens = (tokens: string[]) => {
      if (tokens.length === 0) this.attributes.delete("class");
      else this.attributes.set("class", tokens.join(" "));
    };
    this.classList = {
      add: (...tokens: string[]) => {
        const set = new Set(readTokens());
        for (const t of tokens) if (t) set.add(t);
        writeTokens([...set]);
      },
      remove: (...tokens: string[]) => {
        const drop = new Set(tokens);
        writeTokens(readTokens().filter((t) => !drop.has(t)));
      },
      toggle: (token: string, force?: boolean) => {
        const set = new Set(readTokens());
        const shouldHave = force !== undefined ? force : !set.has(token);
        if (shouldHave) set.add(token);
        else set.delete(token);
        writeTokens([...set]);
        return shouldHave;
      },
      contains: (token: string) => readTokens().includes(token),
      toString: () => this.attributes.get("class") ?? "",
    };
  }

  get id(): string {
    return this.attributes.get("id") ?? "";
  }
  set id(val: string) {
    if (val) this.attributes.set("id", String(val));
    else this.attributes.delete("id");
  }

  get className(): string {
    return this.attributes.get("class") ?? "";
  }
  set className(val: string) {
    if (val) this.attributes.set("class", String(val));
    else this.attributes.delete("class");
  }

  get disabled(): boolean {
    return this.attributes.has("disabled");
  }
  set disabled(val: boolean) {
    if (val) this.attributes.set("disabled", "");
    else this.attributes.delete("disabled");
  }

  get readOnly(): boolean {
    return this.attributes.has("readonly");
  }
  set readOnly(val: boolean) {
    if (val) this.attributes.set("readonly", "");
    else this.attributes.delete("readonly");
  }

  get options(): FakeElement[] {
    return this.querySelectorAll("option");
  }

  get type(): string {
    if (this.attributes.has("type")) return this.attributes.get("type") ?? "";
    if (this.tagName === "BUTTON") return "submit";
    if (this.tagName === "INPUT") return "text";
    return "";
  }
  set type(val: string) {
    this.attributes.set("type", String(val));
  }

  get name(): string {
    return this.attributes.get("name") ?? "";
  }
  set name(val: string) {
    this.attributes.set("name", String(val));
  }

  get placeholder(): string {
    return this.attributes.get("placeholder") ?? "";
  }
  set placeholder(val: string) {
    this.attributes.set("placeholder", String(val));
  }

  get role(): string {
    return this.attributes.get("role") ?? "";
  }
  set role(val: string) {
    if (val) this.attributes.set("role", String(val));
    else this.attributes.delete("role");
  }

  get tabIndex(): number {
    const raw = this.attributes.get("tabindex");
    if (raw !== undefined) return Number.parseInt(raw, 10) || 0;
    return ["BUTTON", "INPUT", "SELECT", "TEXTAREA", "A"].includes(this.tagName) ? 0 : -1;
  }
  set tabIndex(val: number) {
    this.attributes.set("tabindex", String(val));
  }

  get htmlFor(): string {
    return this.attributes.get("for") ?? "";
  }
  set htmlFor(val: string) {
    this.attributes.set("for", String(val));
  }

  get src(): string {
    return this.attributes.get("src") ?? "";
  }
  set src(val: string) {
    this.attributes.set("src", String(val));
  }

  get href(): string {
    return this.attributes.get("href") ?? "";
  }
  set href(val: string) {
    this.attributes.set("href", String(val));
  }

  get title(): string {
    return this.attributes.get("title") ?? "";
  }
  set title(val: string) {
    this.attributes.set("title", String(val));
  }

  get value(): string {
    if (this.tagName === "OPTION") {
      return this.attributes.get("value") ?? this.textContent;
    }
    if (this.tagName === "SELECT" && !this._valueExplicit) {
      const options = this.querySelectorAll("option");
      const chosen = options.find((o) => o.selected) ?? options[0];
      return chosen ? chosen.value : "";
    }
    return this._value;
  }
  set value(val: string) {
    const str = val == null ? "" : String(val);
    this._value = str;
    this._valueExplicit = true;
    if (this.tagName === "OPTION") {
      this.attributes.set("value", str);
    } else if (this.tagName === "SELECT") {
      for (const opt of this.querySelectorAll("option")) {
        opt.selected = opt.value === str;
      }
    }
  }

  get checked(): boolean {
    return this._checked;
  }
  set checked(val: boolean) {
    this._checked = Boolean(val);
  }

  setAttribute(k: string, v: string): void {
    const key = this.namespaceURI === "http://www.w3.org/1999/xhtml" ? k.toLowerCase() : k;
    this.attributes.set(key, String(v));
    if (key === "value" && !this._valueExplicit) {
      this._value = String(v);
    }
  }

  setAttributeNS(_ns: string | null, k: string, v: string): void {
    this.attributes.set(k, String(v));
  }

  removeAttribute(k: string): void {
    const key = this.namespaceURI === "http://www.w3.org/1999/xhtml" ? k.toLowerCase() : k;
    this.attributes.delete(key);
  }

  getAttribute(k: string): string | null {
    const key = this.namespaceURI === "http://www.w3.org/1999/xhtml" ? k.toLowerCase() : k;
    return this.attributes.get(key) ?? this.attributes.get(k) ?? null;
  }

  hasAttribute(k: string): boolean {
    const key = this.namespaceURI === "http://www.w3.org/1999/xhtml" ? k.toLowerCase() : k;
    return this.attributes.has(key) || this.attributes.has(k);
  }

  getAttributeNames(): string[] {
    return [...this.attributes.keys()];
  }

  setSelectionRange(start: number, end: number): void {
    this.selectionStart = start;
    this.selectionEnd = end;
  }

  focus(_opts?: { preventScroll?: boolean }): void {
    if (this.disabled) return;
    if (this.ownerDocument) {
      this.ownerDocument.activeElement = this;
    }
    this.dispatchEvent(new FakeEvent("focus", { bubbles: false }));
    this.dispatchEvent(new FakeEvent("focusin", { bubbles: true }));
  }

  blur(): void {
    if (this.ownerDocument && this.ownerDocument.activeElement === this) {
      this.ownerDocument.activeElement = this.ownerDocument.body;
    }
    this.dispatchEvent(new FakeEvent("blur", { bubbles: false }));
    this.dispatchEvent(new FakeEvent("focusout", { bubbles: true }));
  }

  click(): void {
    if (this.disabled) return;
    if (this.tagName === "INPUT" && (this.type === "checkbox" || this.type === "radio")) {
      const prev = this.checked;
      const next = this.type === "radio" ? true : !prev;
      setPrototypeChecked(this, next);
      const ok = this.dispatchEvent(new FakeEvent("click", { bubbles: true, cancelable: true }));
      if (!ok) {
        setPrototypeChecked(this, prev);
      } else {
        this.dispatchEvent(new FakeEvent("change", { bubbles: true, cancelable: false }));
      }
      return;
    }

    const ok = this.dispatchEvent(new FakeEvent("click", { bubbles: true, cancelable: true }));
    if (!ok) return;

    if (this.tagName === "BUTTON" && this.type === "submit") {
      this.closest("form")?.dispatchEvent(
        new FakeEvent("submit", { bubbles: true, cancelable: true }),
      );
      return;
    }

    const label = this.tagName === "LABEL" ? this : this.closest("label");
    if (label && this.tagName !== "INPUT" && this.tagName !== "BUTTON") {
      const targetInput = label.htmlFor
        ? this.ownerDocument?.getElementById(label.htmlFor)
        : label.querySelector("input");
      if (targetInput && !targetInput.disabled) {
        targetInput.click();
      }
    }
  }

  scrollIntoView(_opts?: unknown): void {}

  scrollTo(xOrOpts?: number | { top?: number; left?: number }, y?: number): void {
    if (typeof xOrOpts === "number") {
      this.scrollLeft = xOrOpts;
      if (typeof y === "number") this.scrollTop = y;
    } else if (xOrOpts && typeof xOrOpts === "object") {
      if (typeof xOrOpts.top === "number") this.scrollTop = xOrOpts.top;
      if (typeof xOrOpts.left === "number") this.scrollLeft = xOrOpts.left;
    }
  }

  setPointerCapture(_pointerId: number): void {}
  releasePointerCapture(_pointerId: number): void {}
  hasPointerCapture(_pointerId: number): boolean {
    return false;
  }
  attachEvent(_event: string, _handler: unknown): void {}
  detachEvent(_event: string, _handler: unknown): void {}

  setBoundingRect(rect: Partial<FakeRect>): void {
    const left = rect.left ?? rect.x ?? 40;
    const top = rect.top ?? rect.y ?? 60;
    const width = rect.width ?? 600;
    const height = rect.height ?? 200;
    this.customRect = {
      left,
      top,
      width,
      height,
      right: rect.right ?? left + width,
      bottom: rect.bottom ?? top + height,
      x: left,
      y: top,
    };
  }

  getBoundingClientRect(): FakeRect {
    if (this.customRect) return this.customRect;
    if (this.classList.contains("desk-scroll")) {
      return {
        top: 48,
        left: 0,
        right: 1000,
        bottom: 820,
        width: 1000,
        height: 772,
        x: 0,
        y: 48,
      };
    }
    return {
      top: 120,
      left: 80,
      right: 680,
      bottom: 200,
      width: 600,
      height: 80,
      x: 80,
      y: 120,
    };
  }

  getContext(kind: string): unknown {
    if (this.tagName !== "CANVAS" || kind !== "2d") return null;
    return {
      drawImage: () => {},
      getImageData: (_x: number, _y: number, w: number, h: number) => ({
        data: new Uint8ClampedArray(Math.max(1, w * h * 4)).fill(255),
      }),
    };
  }

  toBlob(cb: (blob: Blob | null) => void, mimeType?: string): void {
    const mime = mimeType ?? "image/png";
    cb(new Blob([new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10])], { type: mime }));
  }

  matches(selector: string): boolean {
    return matchesSelectorList(this, selector);
  }

  closest<E extends FakeElement = FakeElement>(selector: string): E | null {
    let cur: FakeElement | null = this;
    while (cur) {
      if (matchesSelectorList(cur, selector)) return cur as E;
      cur = cur.parentElement;
    }
    return null;
  }

  querySelector<E extends FakeElement = FakeElement>(selector: string): E | null {
    for (const child of this.children) {
      if (matchesSelectorList(child, selector)) return child as E;
      const nested = child.querySelector<E>(selector);
      if (nested) return nested;
    }
    return null;
  }

  querySelectorAll<E extends FakeElement = FakeElement>(selector: string): E[] {
    const out: E[] = [];
    const visit = (el: FakeElement) => {
      for (const child of el.children) {
        if (matchesSelectorList(child, selector)) out.push(child as E);
        visit(child);
      }
    };
    visit(this);
    return out;
  }
}

function splitTopLevel(input: string, sep: string): string[] {
  const parts: string[] = [];
  let depthBracket = 0;
  let depthParen = 0;
  let quote: string | null = null;
  let start = 0;
  for (let i = 0; i < input.length; i++) {
    const ch = input[i];
    if (quote) {
      if (ch === quote && input[i - 1] !== "\\") quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") quote = ch;
    else if (ch === "[") depthBracket++;
    else if (ch === "]") depthBracket = Math.max(0, depthBracket - 1);
    else if (ch === "(") depthParen++;
    else if (ch === ")") depthParen = Math.max(0, depthParen - 1);
    else if (ch === sep && depthBracket === 0 && depthParen === 0) {
      parts.push(input.slice(start, i));
      start = i + 1;
    }
  }
  parts.push(input.slice(start));
  return parts;
}

type SelectorStep = {
  readonly combinator: "descendant" | "child";
  readonly compound: string;
};

function parseSingleSelector(raw: string): SelectorStep[] {
  const steps: SelectorStep[] = [];
  let depthBracket = 0;
  let depthParen = 0;
  let quote: string | null = null;
  let token = "";
  let pendingCombinator: "descendant" | "child" = "descendant";

  const flush = () => {
    const trimmed = token.trim();
    if (trimmed) {
      steps.push({ combinator: pendingCombinator, compound: trimmed });
      pendingCombinator = "descendant";
    }
    token = "";
  };

  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i] ?? "";
    if (quote) {
      token += ch;
      if (ch === quote && raw[i - 1] !== "\\") quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      token += ch;
    } else if (ch === "[") {
      depthBracket++;
      token += ch;
    } else if (ch === "]") {
      depthBracket = Math.max(0, depthBracket - 1);
      token += ch;
    } else if (ch === "(") {
      depthParen++;
      token += ch;
    } else if (ch === ")") {
      depthParen = Math.max(0, depthParen - 1);
      token += ch;
    } else if (depthBracket === 0 && depthParen === 0 && ch === ">") {
      flush();
      pendingCombinator = "child";
    } else if (depthBracket === 0 && depthParen === 0 && /\s/.test(ch)) {
      flush();
    } else {
      token += ch;
    }
  }
  flush();
  return steps;
}

function matchesCompound(el: FakeElement, compound: string): boolean {
  let i = 0;
  while (i < compound.length) {
    const ch = compound[i];
    if (ch === "*") {
      i++;
    } else if (ch === "#") {
      i++;
      const start = i;
      while (i < compound.length && !/[.#[:()]/.test(compound[i] ?? "")) i++;
      if (el.id !== compound.slice(start, i)) return false;
    } else if (ch === ".") {
      i++;
      const start = i;
      while (i < compound.length && !/[.#[:()]/.test(compound[i] ?? "")) i++;
      if (!el.classList.contains(compound.slice(start, i))) return false;
    } else if (ch === "[") {
      const end = compound.indexOf("]", i + 1);
      if (end < 0) return false;
      const expr = compound.slice(i + 1, end).trim();
      i = end + 1;
      const opMatch = /^([A-Za-z0-9_:-]+)\s*(\^=|\$=|\*=|=)\s*(.*)$/.exec(expr);
      if (!opMatch) {
        if (!el.hasAttribute(expr)) return false;
      } else {
        const attrName = opMatch[1] ?? "";
        const op = opMatch[2] ?? "=";
        let expected = (opMatch[3] ?? "").trim();
        if (
          (expected.startsWith('"') && expected.endsWith('"')) ||
          (expected.startsWith("'") && expected.endsWith("'"))
        ) {
          expected = expected.slice(1, -1);
        }
        const actual = el.getAttribute(attrName);
        if (actual === null) return false;
        if (op === "=" && actual !== expected) return false;
        if (op === "^=" && !actual.startsWith(expected)) return false;
        if (op === "$=" && !actual.endsWith(expected)) return false;
        if (op === "*=" && !actual.includes(expected)) return false;
      }
    } else if (ch === ":") {
      if (compound.startsWith(":not(", i)) {
        let depth = 1;
        let j = i + 5;
        while (j < compound.length && depth > 0) {
          if (compound[j] === "(") depth++;
          else if (compound[j] === ")") depth--;
          j++;
        }
        const inner = compound.slice(i + 5, j - 1);
        if (matchesSelectorList(el, inner)) return false;
        i = j;
      } else if (compound.startsWith(":disabled", i)) {
        if (!el.disabled) return false;
        i += 9;
      } else if (compound.startsWith(":enabled", i)) {
        if (el.disabled) return false;
        i += 8;
      } else if (compound.startsWith(":checked", i)) {
        if (!el.checked) return false;
        i += 8;
      } else {
        return false;
      }
    } else {
      const start = i;
      while (i < compound.length && !/[.#[:()]/.test(compound[i] ?? "")) i++;
      const tag = compound.slice(start, i);
      if (el.tagName.toLowerCase() !== tag.toLowerCase()) return false;
    }
  }
  return true;
}

function matchesSteps(el: FakeElement, steps: readonly SelectorStep[], idx: number): boolean {
  const step = steps[idx];
  if (!step) return true;
  if (!matchesCompound(el, step.compound)) return false;
  if (idx === 0) return true;
  if (step.combinator === "child") {
    const parent = el.parentElement;
    return parent ? matchesSteps(parent, steps, idx - 1) : false;
  }
  let ancestor = el.parentElement;
  while (ancestor) {
    if (matchesSteps(ancestor, steps, idx - 1)) return true;
    ancestor = ancestor.parentElement;
  }
  return false;
}

function matchesSelectorList(el: FakeElement, selector: string): boolean {
  for (const raw of splitTopLevel(selector, ",")) {
    const trimmed = raw.trim();
    if (!trimmed) continue;
    const steps = parseSingleSelector(trimmed);
    if (steps.length > 0 && matchesSteps(el, steps, steps.length - 1)) {
      return true;
    }
  }
  return false;
}

export type FakeRangeState = {
  readonly startContainer: FakeNode;
  readonly endContainer: FakeNode;
  readonly text: string;
  readonly rect: FakeRect;
};

export class FakeSelection {
  private activeRange: FakeRangeState | null = null;

  get isCollapsed(): boolean {
    return this.activeRange === null || this.activeRange.text.length === 0;
  }

  get rangeCount(): number {
    return this.activeRange ? 1 : 0;
  }

  setRange(range: FakeRangeState): void {
    this.activeRange = range;
  }

  getRangeAt(index: number): {
    startContainer: FakeNode;
    endContainer: FakeNode;
    getBoundingClientRect: () => FakeRect;
    getClientRects: () => FakeRect[];
  } {
    if (index !== 0 || !this.activeRange) {
      throw new Error("IndexSizeError");
    }
    const r = this.activeRange;
    return {
      startContainer: r.startContainer,
      endContainer: r.endContainer,
      getBoundingClientRect: () => r.rect,
      getClientRects: () => [r.rect],
    };
  }

  removeAllRanges(): void {
    this.activeRange = null;
  }

  toString(): string {
    return this.activeRange?.text ?? "";
  }
}

export class FakeDocument extends FakeNode {
  hidden = false;
  visibilityState = "visible";
  activeElement: FakeElement;
  readonly documentElement: FakeElement;
  readonly head: FakeElement;
  readonly body: FakeElement;
  defaultView: FakeWindow | null = null;
  readonly selection = new FakeSelection();

  constructor() {
    super(9, "#document", null);
    this.ownerDocument = this;
    this.documentElement = new FakeElement("HTML", this);
    this.head = new FakeElement("HEAD", this);
    this.body = new FakeElement("BODY", this);
    this.appendChild(this.documentElement);
    this.documentElement.appendChild(this.head);
    this.documentElement.appendChild(this.body);
    this.activeElement = this.body;
  }

  protected override buildPropagationPath(): FakeEventTarget[] {
    return this.defaultView ? [this, this.defaultView] : [this];
  }

  createElement(tag: string): FakeElement {
    return new FakeElement(tag, this);
  }

  createElementNS(ns: string, tag: string): FakeElement {
    return new FakeElement(tag, this, ns);
  }

  createTextNode(txt: string): FakeNode {
    const n = new FakeNode(3, "#text", this);
    n.nodeValue = String(txt);
    return n;
  }

  createComment(txt: string): FakeNode {
    const n = new FakeNode(8, "#comment", this);
    n.nodeValue = String(txt);
    return n;
  }

  createDocumentFragment(): FakeNode {
    return new FakeNode(11, "#document-fragment", this);
  }

  getElementById(id: string): FakeElement | null {
    if (!id) return null;
    const visit = (el: FakeElement): FakeElement | null => {
      if (el.id === id) return el;
      for (const child of el.children) {
        const hit = visit(child);
        if (hit) return hit;
      }
      return null;
    };
    return visit(this.documentElement);
  }

  querySelector<E extends FakeElement = FakeElement>(selector: string): E | null {
    if (matchesSelectorList(this.documentElement, selector)) {
      return this.documentElement as unknown as E;
    }
    return this.documentElement.querySelector<E>(selector);
  }

  querySelectorAll<E extends FakeElement = FakeElement>(selector: string): E[] {
    const out: E[] = [];
    if (matchesSelectorList(this.documentElement, selector)) {
      out.push(this.documentElement as unknown as E);
    }
    out.push(...this.documentElement.querySelectorAll<E>(selector));
    return out;
  }

  getSelection(): FakeSelection {
    return this.selection;
  }
}

export class FakeWindow extends FakeEventTarget {
  readonly document: FakeDocument;
  readonly sessionStorage: Storage;
  readonly localStorage: Storage;
  innerWidth = 1440;
  innerHeight = 900;
  scrollX = 0;
  scrollY = 0;
  HTMLIFrameElement = class FakeHTMLIFrameElement {};
  ResizeObserver = class FakeResizeObserver {
    observe(): void {}
    unobserve(): void {}
    disconnect(): void {}
  };
  setTimeout = globalThis.setTimeout.bind(globalThis);
  clearTimeout = globalThis.clearTimeout.bind(globalThis);
  setInterval = globalThis.setInterval.bind(globalThis);
  clearInterval = globalThis.clearInterval.bind(globalThis);
  requestAnimationFrame = (cb: FrameRequestCallback): number =>
    Number(globalThis.setTimeout(() => cb(Date.now()), 0));
  cancelAnimationFrame = (id: number): void => {
    globalThis.clearTimeout(id);
  };
  private darkMedia = false;

  constructor(
    doc: FakeDocument,
    sessionStorage: Storage,
    localStorage: Storage,
    darkMedia = false,
  ) {
    super();
    this.document = doc;
    this.sessionStorage = sessionStorage;
    this.localStorage = localStorage;
    this.darkMedia = darkMedia;
    doc.defaultView = this;
  }

  getSelection(): FakeSelection {
    return this.document.selection;
  }

  matchMedia(query: string): {
    matches: boolean;
    media: string;
    addEventListener: () => void;
    removeEventListener: () => void;
  } {
    return {
      matches: query.includes("dark") ? this.darkMedia : false,
      media: query,
      addEventListener: () => {},
      removeEventListener: () => {},
    };
  }
}

function makeStorage(backing: Map<string, string>): Storage {
  return {
    get length() {
      return backing.size;
    },
    clear: () => backing.clear(),
    getItem: (k: string) => backing.get(k) ?? null,
    key: (index: number) => [...backing.keys()][index] ?? null,
    removeItem: (k: string) => {
      backing.delete(k);
    },
    setItem: (k: string, v: string) => {
      backing.set(k, String(v));
    },
  };
}

function setPrototypeValue(el: FakeElement, next: string): void {
  const desc = Object.getOwnPropertyDescriptor(FakeElement.prototype, "value");
  desc?.set?.call(el, next);
}

function setPrototypeChecked(el: FakeElement, next: boolean): void {
  const desc = Object.getOwnPropertyDescriptor(FakeElement.prototype, "checked");
  desc?.set?.call(el, next);
}

export type DomHarness = {
  readonly doc: FakeDocument;
  readonly win: FakeWindow;
  readonly clipboardWrites: string[];
  readonly createdObjectUrls: string[];
  readonly revokedObjectUrls: string[];
  readonly container: FakeElement;
  readonly root: Root;
  readonly rerender: (element: ReactElement) => Promise<void>;
  readonly getByTestId: (testId: string) => FakeElement;
  readonly queryByTestId: (testId: string) => FakeElement | null;
  readonly queryAllByTestId: (testId: string) => FakeElement[];
  readonly click: (target: FakeElement | string) => Promise<void>;
  readonly dblClick: (target: FakeElement | string) => Promise<void>;
  readonly inputText: (target: FakeElement | string, value: string) => Promise<void>;
  readonly changeSelect: (target: FakeElement | string, value: string) => Promise<void>;
  readonly changeFiles: (target: FakeElement | string, files: File[]) => Promise<void>;
  readonly pasteFiles: (
    target: FakeElement | string,
    files: File[],
    plainText?: string,
  ) => Promise<void>;
  readonly keyDown: (
    target: FakeElement | FakeDocument | FakeWindow | string,
    key: string,
    extra?: Record<string, unknown>,
  ) => Promise<FakeEvent>;
  readonly mouseDown: (
    target: FakeElement | FakeDocument | string,
    extra?: Record<string, unknown>,
  ) => Promise<FakeEvent>;
  readonly pointerDown: (
    target: FakeElement | FakeDocument | string,
    extra?: Record<string, unknown>,
  ) => Promise<FakeEvent>;
  readonly pointerMove: (
    target: FakeElement | FakeDocument | string,
    extra?: Record<string, unknown>,
  ) => Promise<FakeEvent>;
  readonly pointerUp: (
    target: FakeElement | FakeDocument | string,
    extra?: Record<string, unknown>,
  ) => Promise<FakeEvent>;
  readonly selectTextInElement: (
    target: FakeElement | string,
    text: string,
    rectOverride?: Partial<FakeRect>,
  ) => Promise<void>;
  readonly flush: (rounds?: number) => Promise<void>;
  readonly cleanup: () => Promise<void>;
};

export async function mountDom(
  element: ReactElement,
  options?: {
    readonly initialSessionStorage?: Readonly<Record<string, string>>;
    readonly initialLocalStorage?: Readonly<Record<string, string>>;
    readonly prefersDark?: boolean;
  },
): Promise<DomHarness> {
  const globals = globalThis as Record<string, unknown>;
  const savedKeys = [
    "IS_REACT_ACT_ENVIRONMENT",
    "window",
    "document",
    "localStorage",
    "sessionStorage",
    "ResizeObserver",
    "Node",
    "Element",
    "HTMLElement",
    "HTMLInputElement",
    "HTMLTextAreaElement",
    "HTMLSelectElement",
    "HTMLButtonElement",
    "HTMLIFrameElement",
    "createImageBitmap",
  ] as const;
  const saved = new Map<string, unknown>();
  for (const k of savedKeys) saved.set(k, globals[k]);
  const prevNavigator = globals.navigator;
  const prevCreateObjectURL = URL.createObjectURL;
  const prevRevokeObjectURL = URL.revokeObjectURL;

  const sessionMap = new Map<string, string>(Object.entries(options?.initialSessionStorage ?? {}));
  const localMap = new Map<string, string>(Object.entries(options?.initialLocalStorage ?? {}));
  const doc = new FakeDocument();
  const win = new FakeWindow(
    doc,
    makeStorage(sessionMap),
    makeStorage(localMap),
    Boolean(options?.prefersDark),
  );
  const clipboardWrites: string[] = [];
  const createdObjectUrls: string[] = [];
  const revokedObjectUrls: string[] = [];
  let blobCounter = 0;

  globals.IS_REACT_ACT_ENVIRONMENT = true;
  globals.document = doc;
  globals.window = win;
  globals.localStorage = win.localStorage;
  globals.sessionStorage = win.sessionStorage;
  globals.ResizeObserver = win.ResizeObserver;
  globals.Node = FakeNode;
  globals.Element = FakeElement;
  globals.HTMLElement = FakeElement;
  globals.HTMLInputElement = FakeElement;
  globals.HTMLTextAreaElement = FakeElement;
  globals.HTMLSelectElement = FakeElement;
  globals.HTMLButtonElement = FakeElement;
  globals.HTMLIFrameElement = win.HTMLIFrameElement;
  globals.createImageBitmap = async (file: Blob) => {
    const bytes = new Uint8Array(await file.arrayBuffer());
    const text = new TextDecoder().decode(bytes.slice(0, 16));
    if (text.startsWith("CORRUPT")) {
      throw new Error("Invalid image data");
    }
    if (
      bytes.length >= 24 &&
      bytes[0] === 0x89 &&
      bytes[1] === 0x50 &&
      bytes[2] === 0x4e &&
      bytes[3] === 0x47
    ) {
      const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
      const width = view.getUint32(16, false) || 64;
      const height = view.getUint32(20, false) || 64;
      return { width, height, close: () => {} };
    }
    return { width: 64, height: 64, close: () => {} };
  };

  URL.createObjectURL = () => {
    const url = `blob:vitest-${++blobCounter}`;
    createdObjectUrls.push(url);
    return url;
  };
  URL.revokeObjectURL = (url: string) => {
    revokedObjectUrls.push(url);
  };

  Object.defineProperty(globalThis, "navigator", {
    value: {
      clipboard: {
        writeText: async (txt: string) => {
          clipboardWrites.push(txt);
        },
      },
      userAgent: "vitest-dom",
    },
    configurable: true,
  });

  const { createRoot } = await import("react-dom/client");
  const container = doc.createElement("div");
  doc.body.appendChild(container);
  const root = createRoot(container as unknown as Element);

  const flush = async (rounds = 3) => {
    await act(async () => {
      for (let i = 0; i < rounds; i++) {
        await Promise.resolve();
        await new Promise<void>((resolve) => globalThis.setTimeout(resolve, 0));
      }
    });
  };

  await act(async () => {
    root.render(element);
  });
  await flush(2);

  const resolveEl = (target: FakeElement | string): FakeElement => {
    if (typeof target !== "string") return target;
    const byTestId = doc.querySelector(`[data-testid="${target}"]`);
    if (byTestId) return byTestId;
    const bySelector = doc.querySelector(target);
    if (!bySelector) {
      throw new Error(`Element not found for "${target}"`);
    }
    return bySelector;
  };

  const resolveTarget = (
    target: FakeElement | FakeDocument | FakeWindow | string,
  ): FakeEventTarget => {
    if (typeof target === "string") return resolveEl(target);
    return target;
  };

  let cleaned = false;
  return {
    doc,
    win,
    clipboardWrites,
    createdObjectUrls,
    revokedObjectUrls,
    container,
    root,
    rerender: async (next: ReactElement) => {
      await act(async () => {
        root.render(next);
      });
      await flush(1);
    },
    getByTestId: (testId: string) => {
      const el = doc.querySelector(`[data-testid="${testId}"]`);
      if (!el) throw new Error(`Missing [data-testid="${testId}"]`);
      return el;
    },
    queryByTestId: (testId: string) => doc.querySelector(`[data-testid="${testId}"]`),
    queryAllByTestId: (testId: string) => doc.querySelectorAll(`[data-testid="${testId}"]`),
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
        el.dispatchEvent(new FakeEvent("dblclick", { bubbles: true, cancelable: true }));
      });
      await flush(1);
    },
    inputText: async (target, value) => {
      const el = resolveEl(target);
      await act(async () => {
        el.focus();
        setPrototypeValue(el, value);
        el.selectionStart = value.length;
        el.selectionEnd = value.length;
        el.dispatchEvent(new FakeEvent("input", { bubbles: true, cancelable: true }));
        el.dispatchEvent(new FakeEvent("keyup", { bubbles: true, cancelable: true }));
        el.dispatchEvent(new FakeEvent("change", { bubbles: true, cancelable: true }));
      });
      await flush(1);
    },
    changeSelect: async (target, value) => {
      const el = resolveEl(target);
      await act(async () => {
        setPrototypeValue(el, value);
        el.dispatchEvent(new FakeEvent("input", { bubbles: true, cancelable: true }));
        el.dispatchEvent(new FakeEvent("keyup", { bubbles: true, cancelable: true }));
        el.dispatchEvent(new FakeEvent("change", { bubbles: true, cancelable: true }));
      });
      await flush(1);
    },
    changeFiles: async (target, files) => {
      const el = resolveEl(target);
      await act(async () => {
        el.files = files;
        el.dispatchEvent(new FakeEvent("change", { bubbles: true, cancelable: true }));
      });
      await flush(2);
    },
    pasteFiles: async (target, files, plainText = "") => {
      const el = resolveEl(target);
      await act(async () => {
        el.dispatchEvent(
          new FakeEvent("paste", {
            bubbles: true,
            cancelable: true,
            clipboardData: {
              getData: (type: string) => (type === "text/plain" ? plainText : ""),
              files,
              items: files.map((file) => ({
                kind: "file",
                type: file.type,
                getAsFile: () => file,
              })),
            },
          }),
        );
      });
      await flush(2);
    },
    keyDown: async (target, key, extra) => {
      const resolved = resolveTarget(target);
      const ev = new FakeEvent("keydown", {
        bubbles: true,
        cancelable: true,
        key,
        code: key,
        ...extra,
      });
      await act(async () => {
        resolved.dispatchEvent(ev);
      });
      await flush(1);
      return ev;
    },
    mouseDown: async (target, extra) => {
      const resolved = resolveTarget(target);
      const ev = new FakeEvent("mousedown", {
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
      const ev = new FakeEvent("pointerdown", {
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
      const ev = new FakeEvent("pointermove", {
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
      const ev = new FakeEvent("pointerup", {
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
    selectTextInElement: async (target, text, rectOverride) => {
      const el = resolveEl(target);
      const left = rectOverride?.left ?? 140;
      const top = rectOverride?.top ?? 150;
      const width = rectOverride?.width ?? 240;
      const height = rectOverride?.height ?? 22;
      const rect: FakeRect = {
        left,
        top,
        width,
        height,
        right: rectOverride?.right ?? left + width,
        bottom: rectOverride?.bottom ?? top + height,
        x: left,
        y: top,
      };
      const startNode = el.firstChild ?? el;
      doc.selection.setRange({
        startContainer: startNode,
        endContainer: startNode,
        text,
        rect,
      });
      await act(async () => {
        el.dispatchEvent(new FakeEvent("mouseup", { bubbles: true, cancelable: true }));
        doc.dispatchEvent(new FakeEvent("selectionchange", { bubbles: false, cancelable: false }));
      });
      await flush(1);
    },
    flush,
    cleanup: async () => {
      if (cleaned) return;
      cleaned = true;
      await act(async () => {
        root.unmount();
      });
      URL.createObjectURL = prevCreateObjectURL;
      URL.revokeObjectURL = prevRevokeObjectURL;
      for (const k of savedKeys) {
        const prev = saved.get(k);
        if (prev === undefined) delete globals[k];
        else globals[k] = prev;
      }
      if (prevNavigator !== undefined) {
        Object.defineProperty(globalThis, "navigator", {
          value: prevNavigator,
          configurable: true,
        });
      }
    },
  };
}

const TEST_ISO = "2026-12-15T10:00:00.000Z";

export function makeTestSecretary(overrides?: Partial<SecretarySession>): SecretarySession {
  return {
    id: "secretary",
    name: "常驻秘书",
    sessionKind: "secretary",
    agentType: "general",
    topicId: null,
    parentThreadId: null,
    workerState: null,
    handoffSummary: null,
    createdAt: TEST_ISO,
    updatedAt: TEST_ISO,
    ...overrides,
  };
}

export function makeTestWorker(
  overrides?: Partial<DeskWorkerSummary>,
): DeskWorkerSummary & WorkerSession {
  return {
    id: "w-1",
    name: "架构同事",
    sessionKind: "coworker",
    agentType: "worker",
    topicId: "t-1",
    parentThreadId: null,
    workflowRunId: null,
    workflowNodeId: null,
    dismissedAt: null,
    handoffSummary: null,
    workerState: "idle",
    lastReceipt: null,
    taskMeta: null,
    depth: 1,
    activeSnapshotId: null,
    allowedPacks: null,
    activeRunId: null,
    createdAt: TEST_ISO,
    updatedAt: TEST_ISO,
    ...overrides,
  };
}

export function makeTestTopic(overrides?: Partial<DeskTopicView>): DeskTopicView {
  return {
    id: "t-1",
    title: "核心重构",
    memoryDoc: "遵守单向依赖",
    capabilityPackIds: ["project_fs", "project_exec"],
    autoDispatch: true,
    workspacePath: "D:/repo",
    archivedAt: null,
    createdAt: TEST_ISO,
    updatedAt: TEST_ISO,
    workers: [],
    workflowRuns: [],
    ...overrides,
  };
}

export function makeTestTaskMeta(overrides?: Partial<TaskMeta>): TaskMeta {
  return {
    taskId: "w-1",
    lifecycleMode: "ephemeral",
    stage: null,
    stageHistory: [],
    bounceCount: 0,
    todos: [],
    originSessionId: null,
    originMessageId: null,
    originText: "",
    activeExecCount: 0,
    lastHeartbeatAt: TEST_ISO,
    undeliveredCompletion: false,
    rewoundMessageGroups: [],
    updatedAt: TEST_ISO,
    ...overrides,
  };
}

export function makeTestCheckpoint(overrides?: Partial<Checkpoint>): Checkpoint {
  return {
    id: "cp-1",
    topicId: "t-1",
    taskId: "w-1",
    parentSessionId: null,
    originMessageId: "m-a1",
    stage: "实现",
    kind: "task_complete",
    intentSummary: "完成第一阶段模块收拢",
    decisionNotes: "清理零引用导出",
    files: [
      {
        path: "src/app.ts",
        change: "modified",
        beforeHash: "1111",
        afterHash: "2222",
        sizeBytes: 128,
      },
    ],
    transcriptRelPath: null,
    createdAt: TEST_ISO,
    ...overrides,
  };
}

export function makeTestMemoryItem(overrides?: Partial<MemoryItem>): MemoryItem {
  const scope = overrides?.scope ?? "topic";
  return {
    id: "mem-1",
    scope,
    topicId: scope === "global" ? null : (overrides?.topicId ?? "t-1"),
    kind: "rule",
    summary: "禁止反向依赖",
    detail: "下层基础设施不得导入上层业务模块",
    source: "owner",
    originMessageId: null,
    status: "active",
    supersededBy: null,
    createdAt: TEST_ISO,
    updatedAt: TEST_ISO,
    ...overrides,
  };
}

export function makeTestSchedule(overrides?: Partial<Schedule>): Schedule {
  return {
    id: "sch-1",
    topicId: "t-1",
    workerSessionId: null,
    kind: "recurring",
    cronExpr: "0 9 * * *",
    runAt: null,
    taskPrompt: "每日巡检依赖环",
    workflowPresetId: null,
    workflowArgs: null,
    status: "active",
    lastDigestHash: null,
    lastRunAt: null,
    nextRunAt: "2026-12-16T01:00:00.000Z",
    createdAt: TEST_ISO,
    updatedAt: TEST_ISO,
    ...overrides,
  };
}

export function makeValidPngFile(name = "shot.png", width = 32, height = 32): File {
  const buf = new Uint8Array(32);
  buf.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 0);
  const view = new DataView(buf.buffer);
  view.setUint32(16, width, false);
  view.setUint32(20, height, false);
  return new File([buf], name, { type: "image/png" });
}

export type TestSessionSeed = {
  readonly messages?: Message[];
  readonly runs?: Run[];
  readonly toolReceipts?: DeskTurnToolReceipt[];
  readonly subagents?: StageSubagentSummary[];
  readonly latestRun?: Run | null;
  readonly availableSkills?: PublicSkillMeta[];
  readonly contextTelemetry?: DeskContextTelemetry;
};

export function createTestDeskBackend(init?: {
  readonly secretary?: SecretarySession;
  readonly topics?: DeskTopicView[];
  readonly attentionItems?: AttentionItem[];
  readonly schedules?: Schedule[];
  readonly memoryItems?: MemoryItem[];
  readonly supportsVision?: boolean;
  readonly sessions?: Record<string, TestSessionSeed>;
  readonly checkpointsByTopic?: Record<string, Checkpoint[]>;
  readonly workflowsByTopic?: Record<string, WorkflowRunSummary[]>;
  readonly workspaceTreeByTopic?: Record<
    string,
    { workspacePath: string | null; entries: WorkspaceEntry[] }
  >;
  readonly workspaceFiles?: Record<string, WorkspacePreview>;
  readonly snapshotDiffs?: Record<string, DeskSnapshotFileDiffResponse>;
  readonly directoryEntries?: Array<{ name: string; path: string }>;
}) {
  const secretary = init?.secretary ?? makeTestSecretary();
  const topics: DeskTopicView[] = [...(init?.topics ?? [makeTestTopic()])];
  const attentionItems: AttentionItem[] = [...(init?.attentionItems ?? [])];
  const schedules: Schedule[] = [...(init?.schedules ?? [])];
  const memoryItems: MemoryItem[] = [...(init?.memoryItems ?? [])];
  let supportsVision = Boolean(init?.supportsVision);
  const sessions: Record<string, TestSessionSeed> = { ...(init?.sessions ?? {}) };
  const checkpointsByTopic: Record<string, Checkpoint[]> = {
    ...(init?.checkpointsByTopic ?? {}),
  };
  const workflowsByTopic: Record<string, WorkflowRunSummary[]> = {
    ...(init?.workflowsByTopic ?? {}),
  };
  const workspaceTreeByTopic: Record<
    string,
    { workspacePath: string | null; entries: WorkspaceEntry[] }
  > = { ...(init?.workspaceTreeByTopic ?? {}) };
  const workspaceFiles: Record<string, WorkspacePreview> = { ...(init?.workspaceFiles ?? {}) };
  const snapshotDiffs: Record<string, DeskSnapshotFileDiffResponse> = {
    ...(init?.snapshotDiffs ?? {}),
  };
  const directoryEntries = init?.directoryEntries ?? [
    { name: "pkg-a", path: "D:/repo/pkg-a" },
    { name: "pkg-b", path: "D:/repo/pkg-b" },
  ];

  let eventCursor = 1;
  const eventEpoch = "ep-test";
  let nextSendError: { status: number; code: string } | null = null;
  let nextBlockedAttempts: DeskBlockedToolAttempt[] = [];
  let customRewindPreview: DeskRewindCheckpointPreview | null = null;
  const sseControllers: ReadableStreamDefaultController<Uint8Array>[] = [];

  const sentMessages: Array<{
    threadId: string;
    text: string;
    submissionId: string;
    attachments?: string[];
    topicId?: string;
    mode?: string;
  }> = [];
  const actions: Array<Record<string, unknown>> = [];
  const memoryMutations: Array<Record<string, unknown>> = [];
  const scheduleMutations: Array<Record<string, unknown>> = [];
  const createdTopics: Array<Record<string, unknown>> = [];
  const updatedTopics: Array<{ topicId: string; patch: Record<string, unknown> }> = [];
  const uploadedAttachments: Array<{ sha256: string; mimeType: string; bytes: number }> = [];
  const rawFetches: string[] = [];

  const findWorker = (threadId: string): DeskWorkerSummary | null => {
    for (const t of topics) {
      const hit = t.workers.find((w) => w.id === threadId);
      if (hit) return hit;
    }
    return null;
  };

  const request: typeof fetch = async (input, reqInit) => {
    const rawUrl = String(input);
    const parsedUrl = new URL(rawUrl, "http://localhost");
    const pathname = parsedUrl.pathname;
    const method = (reqInit?.method ?? "GET").toUpperCase();

    if (pathname === "/api/v1/desk" && method === "GET") {
      const snap: DeskSnapshot = {
        secretary,
        topics,
        attentionItems,
        schedules,
        runtime: { aiMode: "live", modelId: "grok-4" },
        supportsVision,
        eventCursor,
        eventEpoch,
      };
      return Response.json(snap);
    }

    if (pathname === "/api/v1/desk/events" && method === "GET") {
      return new Response(
        new ReadableStream<Uint8Array>({
          start(controller) {
            sseControllers.push(controller);
          },
        }),
      );
    }

    if (pathname.startsWith("/api/v1/desk/sessions/") && method === "GET") {
      const threadId = decodeURIComponent(pathname.slice("/api/v1/desk/sessions/".length));
      const topicParam = parsedUrl.searchParams.get("topicId");
      const worker = threadId === "secretary" ? null : findWorker(threadId);
      if (threadId !== "secretary" && !worker) {
        return Response.json({ error: { code: "thread_not_found" } }, { status: 404 });
      }
      const topicObj =
        threadId === "secretary"
          ? (topics.find((t) => t.id === topicParam) ?? null)
          : (topics.find((t) => t.id === worker?.topicId) ?? null);
      const seed = sessions[threadId] ?? {};
      const {
        workers: _w,
        workflowRuns: _wf,
        ...plainTopic
      } = topicObj ?? {
        workers: [],
        workflowRuns: [],
      };
      const sessionSnap: DeskSessionSnapshot = {
        session:
          threadId === "secretary"
            ? secretary
            : (() => {
                const { activeRunId: _ar, ...ws } = worker ?? makeTestWorker({ id: threadId });
                return ws;
              })(),
        topic: topicObj ? (plainTopic as DeskSessionSnapshot["topic"]) : null,
        messages: seed.messages ?? [],
        runs: seed.runs ?? [],
        toolReceipts: seed.toolReceipts ?? [],
        subagents: seed.subagents ?? [],
        attentionItems,
        latestRun: seed.latestRun ?? null,
        availableSkills: seed.availableSkills ?? [],
        ...(seed.contextTelemetry ? { contextTelemetry: seed.contextTelemetry } : {}),
        eventCursor,
        eventEpoch,
      };
      return Response.json(sessionSnap);
    }

    const sendMatch = /^\/api\/v1\/desk\/sessions\/([^/]+)\/messages$/.exec(pathname);
    if (sendMatch && method === "POST") {
      const threadId = decodeURIComponent(sendMatch[1] ?? "secretary");
      const body = JSON.parse(String(reqInit?.body ?? "{}")) as {
        text: string;
        submissionId: string;
        attachments?: string[];
        topicId?: string;
        mode?: string;
      };
      sentMessages.push({ threadId, ...body });
      if (nextSendError) {
        const err = nextSendError;
        nextSendError = null;
        return Response.json({ error: { code: err.code } }, { status: err.status });
      }
      const userMsg: Message = {
        id: `m-u-${sentMessages.length}`,
        author: "user",
        senderKind: "user",
        text:
          body.attachments && body.attachments.length > 0
            ? `${body.text}\n${body.attachments.map((s) => `[attachment: ${s}]`).join(" ")}`.trim()
            : body.text,
        createdAt: TEST_ISO,
      };
      const curSeed = sessions[threadId] ?? {};
      sessions[threadId] = {
        ...curSeed,
        messages: [...(curSeed.messages ?? []), userMsg],
      };
      const blocked = nextBlockedAttempts;
      nextBlockedAttempts = [];
      return Response.json({
        userMessage: userMsg,
        assistantMessage: null,
        workerSession: null,
        attentionItem: null,
        blockedToolAttempts: blocked,
      });
    }

    if (pathname === "/api/v1/desk/attachments" && method === "POST") {
      const blob = reqInit?.body as Blob | undefined;
      const size = blob ? blob.size : 16;
      const idx = uploadedAttachments.length + 1;
      const sha256 = idx.toString(16).padStart(64, "a");
      const mimeType = new Headers(reqInit?.headers).get("content-type") || "image/png";
      uploadedAttachments.push({ sha256, mimeType, bytes: size });
      return Response.json({
        sha256,
        mimeType,
        width: 32,
        height: 32,
        bytes: Math.max(1, size),
      });
    }

    if (pathname.startsWith("/api/v1/desk/attachments/") && method === "GET") {
      const sha = decodeURIComponent(pathname.slice("/api/v1/desk/attachments/".length));
      if (sha.startsWith("f")) {
        return Response.json({ error: { code: "attachment_not_found" } }, { status: 404 });
      }
      return new Response(new Blob([new Uint8Array([137, 80, 78, 71])], { type: "image/png" }), {
        status: 200,
      });
    }

    if (pathname === "/api/v1/desk/topics" && method === "POST") {
      const body = JSON.parse(String(reqInit?.body ?? "{}")) as Record<string, unknown>;
      createdTopics.push(body);
      const created = makeTestTopic({
        id: `t-created-${createdTopics.length}`,
        title: String(body.title ?? "New Topic"),
        memoryDoc: String(body.memoryDoc ?? ""),
        capabilityPackIds: (body.capabilityPackIds as DeskTopicView["capabilityPackIds"]) ?? [
          "project_fs",
        ],
        autoDispatch: Boolean(body.autoDispatch ?? true),
        workspacePath: (body.workspacePath as string | null | undefined) ?? null,
      });
      topics.push(created);
      return Response.json(created, { status: 201 });
    }

    const topicPatchMatch = /^\/api\/v1\/desk\/topics\/([^/]+)$/.exec(pathname);
    if (topicPatchMatch && method === "PATCH") {
      const topicId = decodeURIComponent(topicPatchMatch[1] ?? "");
      const patch = JSON.parse(String(reqInit?.body ?? "{}")) as Record<string, unknown>;
      updatedTopics.push({ topicId, patch });
      const idx = topics.findIndex((t) => t.id === topicId);
      const existing = topics[idx] ?? makeTestTopic({ id: topicId });
      const updated: DeskTopicView = {
        ...existing,
        ...(typeof patch.title === "string" ? { title: patch.title } : {}),
        ...(typeof patch.memoryDoc === "string" ? { memoryDoc: patch.memoryDoc } : {}),
        ...(typeof patch.autoDispatch === "boolean" ? { autoDispatch: patch.autoDispatch } : {}),
        ...(Array.isArray(patch.capabilityPackIds)
          ? { capabilityPackIds: patch.capabilityPackIds as DeskTopicView["capabilityPackIds"] }
          : {}),
        ...(patch.workspacePath !== undefined
          ? { workspacePath: patch.workspacePath as string | null }
          : {}),
        ...(typeof patch.archived === "boolean"
          ? { archivedAt: patch.archived ? TEST_ISO : null }
          : {}),
      };
      if (idx >= 0) topics[idx] = updated;
      return Response.json(updated);
    }

    const projFileMatch = /^\/api\/v1\/desk\/projects\/([^/]+)\/file$/.exec(pathname);
    if (projFileMatch && method === "GET") {
      const topicId = decodeURIComponent(projFileMatch[1] ?? "");
      const relPath = parsedUrl.searchParams.get("path") ?? "";
      const preview = workspaceFiles[`${topicId}:${relPath}`] ?? workspaceFiles[relPath];
      if (!preview) {
        return Response.json({ error: { code: "file_not_found" } }, { status: 404 });
      }
      return Response.json({
        workspacePath: "D:/repo",
        preview,
      });
    }

    const projViewMatch = /^\/api\/v1\/desk\/projects\/([^/]+)$/.exec(pathname);
    if (projViewMatch && method === "GET") {
      const topicId = decodeURIComponent(projViewMatch[1] ?? "");
      const view = parsedUrl.searchParams.get("view");
      if (view === "tree") {
        return Response.json(
          workspaceTreeByTopic[topicId] ?? { workspacePath: "D:/repo", entries: [] },
        );
      }
      if (view === "checkpoints") {
        return Response.json({ checkpoints: checkpointsByTopic[topicId] ?? [] });
      }
      if (view === "workflows") {
        return Response.json({ workflowRuns: workflowsByTopic[topicId] ?? [] });
      }
      if (view === "snapshot-diff") {
        const snapId = parsedUrl.searchParams.get("snapshotId") ?? "";
        const relPath = parsedUrl.searchParams.get("path") ?? "";
        const against = parsedUrl.searchParams.get("against") ?? "base";
        const diff = snapshotDiffs[`${snapId}:${relPath}:${against}`] ??
          snapshotDiffs[`${snapId}:${relPath}`] ?? {
            snapshotId: snapId,
            branchKey: "b0",
            path: relPath,
            change: "modified",
            baseText: "const oldVal = 1;\n",
            branchText: "const newVal = 2;\n",
            unifiedDiff:
              "--- a/src/app.ts\n+++ b/src/app.ts\n@@ -1,1 +1,1 @@\n-const oldVal = 1;\n+const newVal = 2;",
            linesAdded: 1,
            linesDeleted: 1,
            isBinary: false,
            verifyReceiptExcerpt: {
              receiptId: "rc-verify-1",
              toolName: "run_project_script",
              ok: true,
              content: "PASS 12 tests",
            },
          };
        return Response.json(diff);
      }
    }

    if (pathname.startsWith("/raw/")) {
      rawFetches.push(rawUrl);
      if (pathname.endsWith(".html")) {
        return new Response("<!doctype html><html><body><h1>Report</h1></body></html>", {
          status: 200,
          headers: { "content-type": "text/html" },
        });
      }
      return new Response(new Blob([new Uint8Array([137, 80, 78, 71])], { type: "image/png" }), {
        status: 200,
        headers: { "content-type": "image/png" },
      });
    }

    if (pathname === "/api/v1/desk/memory" && method === "GET") {
      const q = (parsedUrl.searchParams.get("q") ?? "").toLowerCase();
      const kind = parsedUrl.searchParams.get("kind");
      const scope = parsedUrl.searchParams.get("scope");
      const status = parsedUrl.searchParams.get("status");
      const filtered = memoryItems.filter((item) => {
        if (kind && kind !== "all" && item.kind !== kind) return false;
        if (scope && scope !== "all" && item.scope !== scope) return false;
        if (status && status !== "all" && item.status !== status) return false;
        if (q && !`${item.summary} ${item.detail}`.toLowerCase().includes(q)) return false;
        return true;
      });
      return Response.json({ items: filtered });
    }

    if (pathname === "/api/v1/desk/memory" && method === "POST") {
      const body = JSON.parse(String(reqInit?.body ?? "{}")) as Record<string, unknown>;
      memoryMutations.push(body);
      if (body.action === "create") {
        const scope = (body.scope as MemoryItem["scope"]) ?? "topic";
        const created = makeTestMemoryItem({
          id: `mem-new-${memoryMutations.length}`,
          scope,
          topicId: scope === "global" ? null : String(body.topicId ?? "t-1"),
          kind: (body.kind as MemoryItem["kind"]) ?? "rule",
          summary: String(body.summary ?? "New rule"),
          detail: String(body.detail ?? ""),
        });
        memoryItems.unshift(created);
        return Response.json(created);
      }
      if (body.action === "update") {
        const memId = String(body.memoryId ?? "");
        const idx = memoryItems.findIndex((m) => m.id === memId);
        const cur = memoryItems[idx] ?? makeTestMemoryItem({ id: memId });
        const updated: MemoryItem = {
          ...cur,
          ...(typeof body.summary === "string" ? { summary: body.summary } : {}),
          ...(typeof body.detail === "string" ? { detail: body.detail } : {}),
          ...(body.pinAsRule ? { kind: "rule", source: "owner" } : {}),
          ...(typeof body.status === "string"
            ? { status: body.status as MemoryItem["status"] }
            : {}),
        };
        if (idx >= 0) memoryItems[idx] = updated;
        return Response.json(updated);
      }
      if (body.action === "delete") {
        const memId = String(body.memoryId ?? "");
        const idx = memoryItems.findIndex((m) => m.id === memId);
        if (idx >= 0) memoryItems.splice(idx, 1);
        return Response.json({ deleted: true, memoryId: memId, restoredIds: [] });
      }
    }

    if (pathname === "/api/v1/desk/schedules" && method === "POST") {
      const body = JSON.parse(String(reqInit?.body ?? "{}")) as Record<string, unknown>;
      scheduleMutations.push(body);
      if (body.action === "create") {
        const created = makeTestSchedule({
          id: `sch-new-${scheduleMutations.length}`,
          topicId: String(body.topicId ?? "t-1"),
          kind: (body.kind as Schedule["kind"]) ?? "recurring",
          cronExpr: body.kind === "once" ? null : String(body.cronExpr ?? "0 9 * * *"),
          runAt: body.kind === "once" ? String(body.runAt ?? TEST_ISO) : null,
          taskPrompt: String(body.taskPrompt ?? "巡检"),
        });
        schedules.unshift(created);
        return Response.json(created);
      }
      if (body.action === "pause" || body.action === "resume") {
        const schId = String(body.scheduleId ?? "");
        const idx = schedules.findIndex((s) => s.id === schId);
        const cur = schedules[idx] ?? makeTestSchedule({ id: schId });
        const updated: Schedule = {
          ...cur,
          status: body.action === "pause" ? "paused" : "active",
        };
        if (idx >= 0) schedules[idx] = updated;
        return Response.json(updated);
      }
      if (body.action === "run") {
        const schId = String(body.scheduleId ?? "");
        const cur = schedules.find((s) => s.id === schId) ?? makeTestSchedule({ id: schId });
        return Response.json({
          schedule: cur,
          executed: true,
          changed: true,
          attentionCreated: false,
        });
      }
      if (body.action === "delete") {
        const schId = String(body.scheduleId ?? "");
        const idx = schedules.findIndex((s) => s.id === schId);
        if (idx >= 0) schedules.splice(idx, 1);
        return Response.json({ deleted: true, scheduleId: schId });
      }
    }

    if (pathname === "/api/v1/desk/actions" && method === "POST") {
      const body = JSON.parse(String(reqInit?.body ?? "{}")) as Record<string, unknown>;
      actions.push(body);
      const actName = String(body.action ?? "");

      if (actName === "resolve_attention") {
        const attId = String(body.attentionId ?? "");
        const idx = attentionItems.findIndex((a) => a.id === attId);
        const cur =
          attentionItems[idx] ??
          ({
            id: attId,
            type: "NEED_DECISION",
            status: "open",
            topicId: "t-1",
            workerSessionId: null,
            createdAt: TEST_ISO,
            updatedAt: TEST_ISO,
            resolvedAt: null,
            payload: { summary: "resolved" },
          } satisfies AttentionItem);
        const nextStatus = body.decision === "dismiss" ? "dismissed" : "resolved";
        const updated = { ...cur, status: nextStatus, resolvedAt: TEST_ISO } as AttentionItem;
        if (idx >= 0) attentionItems[idx] = updated;
        return Response.json({ attentionItem: updated, workerSession: null });
      }

      if (actName === "stop_worker" || actName === "dismiss_coworker") {
        const workerId = String(body.workerId ?? "w-1");
        const found = findWorker(workerId) ?? makeTestWorker({ id: workerId });
        const { activeRunId: _ar, ...ws } = found;
        const updatedWorker: WorkerSession = {
          ...ws,
          workerState: "idle",
          ...(actName === "dismiss_coworker" ? { dismissedAt: Date.now() } : {}),
        };
        for (const t of topics) {
          const wIdx = t.workers.findIndex((w) => w.id === workerId);
          if (wIdx >= 0) {
            const nextWorkers = [...t.workers];
            nextWorkers[wIdx] = { ...updatedWorker, activeRunId: null };
            (t as { workers: DeskWorkerSummary[] }).workers = nextWorkers;
          }
        }
        return Response.json({ workerSession: updatedWorker });
      }

      if (actName === "handoff_session") {
        return Response.json({
          rolled: true,
          previousSessionId: String(body.threadId ?? "secretary"),
          activeSessionId: `${String(body.threadId ?? "secretary")}-next`,
          handoffSummary: "已完成上下文交接摘要",
          estimatedTokens: 1200,
        });
      }

      if (actName === "browse_directories") {
        const curPath = String(body.path ?? "D:/repo");
        return Response.json({
          currentPath: curPath,
          parentPath: curPath === "D:/" ? null : "D:/",
          roots: [{ label: "D:/", path: "D:/" }],
          entries: directoryEntries,
        });
      }

      if (actName === "open_workspace") {
        return Response.json({ opened: true, path: String(body.path ?? "src/app.ts") });
      }

      if (actName === "open_memory_mirror") {
        return Response.json({
          opened: true,
          path: `D:/repo/.desk/memory/${String(body.file ?? "RULES.md")}`,
          content: "# 只读镜像\n- 禁止反向依赖\n",
        });
      }

      if (actName === "rewind_checkpoint") {
        const cpId = String(body.checkpointId ?? "cp-1");
        const allCps = Object.values(checkpointsByTopic).flat();
        const cp = allCps.find((c) => c.id === cpId) ?? makeTestCheckpoint({ id: cpId });
        if (body.dryRun) {
          const preview: DeskRewindCheckpointPreview = customRewindPreview ?? {
            dryRun: true,
            targetCheckpoint: cp,
            fileChanges: [{ path: "src/app.ts", change: "modified" }],
            excludedMessageCount: 2,
            excludedMessageSnippets: ["旧尝试消息"],
            agentMemoriesToRevert: [
              { id: "mem-agent-1", summary: "临时推断记忆", createdAt: TEST_ISO },
            ],
          };
          return Response.json(preview);
        }
        return Response.json({
          rewoundTo: cp,
          backupCheckpoint: makeTestCheckpoint({ id: "cp-backup", kind: "rewind_backup" }),
          rewindCheckpoint: makeTestCheckpoint({ id: "cp-rewind", kind: "rewind" }),
          restoredFiles: ["src/app.ts"],
          mode: (body.mode as "full" | "files_only" | "files_and_context" | undefined) ?? "full",
          excludedMessageCount: 2,
          revertedMemoryIds: (body.revertMemoryIds as string[] | undefined) ?? [],
        });
      }

      if (
        actName === "promote_workflow_branch" ||
        actName === "cancel_workflow" ||
        actName === "resume_workflow"
      ) {
        const wfId = String(body.workflowRunId ?? "wf-1");
        let matched: WorkflowRunSummary | undefined;
        for (const list of Object.values(workflowsByTopic)) {
          const idx = list.findIndex((w) => w.id === wfId);
          if (idx >= 0 && list[idx]) {
            const nextStatus =
              actName === "promote_workflow_branch"
                ? "completed"
                : actName === "cancel_workflow"
                  ? "cancelled"
                  : "running";
            list[idx] = {
              ...list[idx],
              status: nextStatus,
              ...(actName === "promote_workflow_branch"
                ? { mergedCheckpointId: "cp-promoted" }
                : {}),
            };
            matched = list[idx];
          }
        }
        for (const t of topics) {
          const idx = t.workflowRuns.findIndex((w) => w.id === wfId);
          if (idx >= 0 && matched) {
            const copy = [...t.workflowRuns];
            copy[idx] = matched;
            (t as { workflowRuns: WorkflowRunSummary[] }).workflowRuns = copy;
          }
        }
        if (!matched) {
          return Response.json({ error: { code: "workflow_not_found" } }, { status: 404 });
        }
        return Response.json({ workflowRun: matched });
      }
    }

    throw new Error(`Unhandled test desk endpoint: ${method} ${rawUrl}`);
  };

  return {
    request,
    topics,
    attentionItems,
    schedules,
    memoryItems,
    sessions,
    checkpointsByTopic,
    workflowsByTopic,
    sentMessages,
    actions,
    memoryMutations,
    scheduleMutations,
    createdTopics,
    updatedTopics,
    uploadedAttachments,
    rawFetches,
    setSupportsVision: (next: boolean) => {
      supportsVision = next;
    },
    setNextSendError: (status: number, code: string) => {
      nextSendError = { status, code };
    },
    setNextBlockedAttempts: (attempts: DeskBlockedToolAttempt[]) => {
      nextBlockedAttempts = attempts;
    },
    setCustomRewindPreview: (preview: DeskRewindCheckpointPreview | null) => {
      customRewindPreview = preview;
    },
    pushSseFrame: (event: string, data: Record<string, unknown>) => {
      const wire = `id: ${eventEpoch}:${++eventCursor}\nevent: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
      sseControllers.at(-1)?.enqueue(new TextEncoder().encode(wire));
    },
  };
}
