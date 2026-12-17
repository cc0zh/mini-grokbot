import { useSyncExternalStore } from "react";

export interface StoreCell<T> {
  get(): T;
  set(next: T | ((prev: T) => T)): T;
  subscribe(listener: () => void): () => void;
}

export function createStoreCell<T>(initial: T): StoreCell<T> {
  let state = initial;
  const listeners = new Set<() => void>();
  return {
    get: () => state,
    set(next) {
      const resolved = typeof next === "function" ? (next as (prev: T) => T)(state) : next;
      if (Object.is(resolved, state)) return state;
      state = resolved;
      for (const fn of listeners) fn();
      return state;
    },
    subscribe(fn) {
      listeners.add(fn);
      return () => {
        listeners.delete(fn);
      };
    },
  };
}

export function useStoreSlice<T, S>(cell: StoreCell<T>, selector: (state: T) => S): S {
  return useSyncExternalStore(cell.subscribe, () => selector(cell.get()));
}

let renderProbe: ((component: string) => void) | null = null;

export function setDeskRenderProbe(probe: ((component: string) => void) | null): void {
  renderProbe = probe;
}

export function markDeskRender(component: string): void {
  renderProbe?.(component);
}
