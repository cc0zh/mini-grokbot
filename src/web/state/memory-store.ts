import type {
  DeskCreateMemoryBody,
  DeskOpenMemoryMirrorBody,
  DeskOpenMemoryMirrorResponse,
  DeskUpdateMemoryBody,
  MemoryItem,
} from "../../contracts/memory-schemas.js";
import type { DeskApi } from "./desk-api.js";
import { createStoreCell, type StoreCell } from "./store-cell.js";

export interface MemorySliceState {
  readonly items: readonly MemoryItem[];
  readonly searchQuery: string;
  readonly reqGen: number;
}

export interface MemoryStore {
  readonly cell: StoreCell<MemorySliceState>;
  setSearchQuery(query: string): void;
  refreshMemory(q?: string): Promise<void>;
  createMemory(body: DeskCreateMemoryBody): Promise<unknown>;
  updateMemory(id: string, body: DeskUpdateMemoryBody): Promise<unknown>;
  pinMemoryAsRule(id: string): Promise<void>;
  deleteMemory(id: string): Promise<void>;
  openMemoryMirror(body: DeskOpenMemoryMirrorBody): Promise<DeskOpenMemoryMirrorResponse>;
}

export function createMemoryStore(api: DeskApi): MemoryStore {
  const cell = createStoreCell<MemorySliceState>({ items: [], searchQuery: "", reqGen: 0 });

  async function refreshMemory(q = cell.get().searchQuery): Promise<void> {
    const gen = cell.get().reqGen + 1;
    cell.set((s) => ({ ...s, reqGen: gen }));
    try {
      const res = await api.listMemory({
        status: "all",
        ...(q.trim() ? { q: q.trim() } : {}),
      });
      cell.set((s) => (s.reqGen === gen && s.searchQuery === q ? { ...s, items: res.items } : s));
    } catch {
      // Ignore transient memory fetch errors.
    }
  }

  return {
    cell,
    setSearchQuery(query) {
      cell.set((s) =>
        s.searchQuery === query ? s : { ...s, searchQuery: query, reqGen: s.reqGen + 1 },
      );
      void refreshMemory(query);
    },
    refreshMemory,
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
