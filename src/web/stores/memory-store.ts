import type {
  DeskCreateMemoryBody,
  DeskOpenMemoryMirrorBody,
  DeskOpenMemoryMirrorResponse,
  DeskUpdateMemoryBody,
  MemoryItem,
} from "../../shared/memory-protocol.js";
import type { DeskApi } from "./desk-api.js";
import { createStoreCell, type StoreCell } from "./store-cell.js";

export interface MemorySliceState {
  readonly items: readonly MemoryItem[];
  readonly searchQuery: string;
}

export interface MemoryStore {
  readonly cell: StoreCell<MemorySliceState>;
  setSearchQuery(query: string): void;
  refreshMemory(): Promise<void>;
  dispose(): void;
  createMemory(body: DeskCreateMemoryBody): Promise<unknown>;
  updateMemory(id: string, body: DeskUpdateMemoryBody): Promise<unknown>;
  pinMemoryAsRule(id: string): Promise<void>;
  deleteMemory(id: string): Promise<void>;
  openMemoryMirror(body: DeskOpenMemoryMirrorBody): Promise<DeskOpenMemoryMirrorResponse>;
}

export function createMemoryStore(
  api: Pick<
    DeskApi,
    "listMemory" | "createMemory" | "updateMemory" | "deleteMemory" | "openMemoryMirror"
  >,
): MemoryStore {
  const { cell, set } = createStoreCell<MemorySliceState>({ items: [], searchQuery: "" });

  let generation = 0;

  async function refreshMemory(): Promise<void> {
    const gen = ++generation;
    const q = cell.get().searchQuery.trim();
    try {
      const res = await api.listMemory({
        status: "all",
        ...(q ? { q } : {}),
      });
      if (gen === generation) set((s) => ({ ...s, items: res.items }));
    } catch {
      // Ignore transient memory fetch errors.
    }
  }

  return {
    cell,
    setSearchQuery(query) {
      set((s) => (s.searchQuery === query ? s : { ...s, searchQuery: query }));
      void refreshMemory();
    },
    refreshMemory,
    dispose() {
      generation++;
    },
    async createMemory(body) {
      const item = await api.createMemory(body);
      await refreshMemory();
      return item;
    },
    async updateMemory(id, body) {
      const item = await api.updateMemory(id, body);
      await refreshMemory();
      return item;
    },
    async pinMemoryAsRule(id) {
      await api.updateMemory(id, { pinAsRule: true });
      await refreshMemory();
    },
    async deleteMemory(id) {
      await api.deleteMemory(id);
      await refreshMemory();
    },
    openMemoryMirror: (body) => api.openMemoryMirror(body),
  };
}
