import type { DeskSnapshotFileDiffResponse } from "../../contracts/workspace-schemas.js";
import { type DeskApi, DeskHttpError } from "./desk-api.js";
import type { InspectorTab } from "./parsers.js";
import { createStoreCell, type StoreCell } from "./store-cell.js";

export interface BranchDiffPreview {
  readonly branchLabel: string;
  readonly snapshotId: string;
  readonly path: string;
  readonly against: "base" | "live";
  readonly loading: boolean;
  readonly error: string | null;
  readonly data: DeskSnapshotFileDiffResponse | null;
}

export interface RequestedFileTarget {
  readonly path: string;
  readonly line?: number | undefined;
  readonly endLine?: number | undefined;
  readonly nonce: number;
}

export interface LocatedTurnFlash {
  readonly blockKey: string;
  readonly messageId: string | null;
  readonly checkpointId: string | null;
  readonly nonce: number;
}

export interface InspectorState {
  readonly open: boolean;
  readonly tab: InspectorTab;
  readonly requestedFileTarget: RequestedFileTarget | null;
  readonly branchDiff: BranchDiffPreview | null;
  readonly workspaceRefreshTick: number;
  readonly locatedTurn: LocatedTurnFlash | null;
}

export interface InspectorStore {
  readonly cell: StoreCell<InspectorState>;
  setOpen(open: boolean): void;
  setTab(tab: InspectorTab): void;
  toggleFiles(): void;
  toggleMemory(): void;
  clearBranchDiff(): void;
  bumpWorkspaceRefresh(): void;
  openFile(relPath?: string, topicId?: string, line?: number, endLine?: number): void;
  openMemory(topicId?: string): void;
  inspectSnapshotDiff(params: {
    topicId: string;
    snapshotId: string;
    path: string;
    branchLabel: string;
    against?: "base" | "live";
  }): Promise<void>;
  flashLocatedTurn(target: Omit<LocatedTurnFlash, "nonce">): void;
  clearLocatedTurn(): void;
  dispose(): void;
}

export function createInspectorStore(
  api: DeskApi,
  initial: { readonly open: boolean; readonly tab: InspectorTab },
  onSelectTopic: (topicId: string) => void,
): InspectorStore {
  const cell = createStoreCell<InspectorState>({
    open: initial.open,
    tab: initial.tab,
    requestedFileTarget: null,
    branchDiff: null,
    workspaceRefreshTick: 0,
    locatedTurn: null,
  });
  let locateTimer: ReturnType<typeof setTimeout> | null = null;

  function clearLocateTimer(): void {
    if (locateTimer !== null) {
      clearTimeout(locateTimer);
      locateTimer = null;
    }
  }

  function openFile(relPath?: string, topicId?: string, line?: number, endLine?: number): void {
    if (topicId) onSelectTopic(topicId);
    cell.set((s) => ({
      ...s,
      open: true,
      tab: "files",
      branchDiff: null,
      ...(relPath
        ? { requestedFileTarget: { path: relPath, line, endLine, nonce: Date.now() } }
        : {}),
    }));
  }

  function openMemory(topicId?: string): void {
    if (topicId) onSelectTopic(topicId);
    cell.set((s) => (s.open && s.tab === "memory" ? s : { ...s, open: true, tab: "memory" }));
  }

  return {
    cell,
    setOpen: (open) => cell.set((s) => (s.open === open ? s : { ...s, open })),
    setTab: (tab) => cell.set((s) => (s.tab === tab ? s : { ...s, tab })),
    toggleFiles() {
      const s = cell.get();
      if (s.open && s.tab === "files") cell.set({ ...s, open: false });
      else openFile();
    },
    toggleMemory() {
      const s = cell.get();
      if (s.open && s.tab === "memory") cell.set({ ...s, open: false });
      else openMemory();
    },
    clearBranchDiff: () =>
      cell.set((s) => (s.branchDiff === null ? s : { ...s, branchDiff: null })),
    bumpWorkspaceRefresh: () =>
      cell.set((s) => ({ ...s, workspaceRefreshTick: s.workspaceRefreshTick + 1 })),
    openFile,
    openMemory,
    async inspectSnapshotDiff(params) {
      const against = params.against ?? "base";
      onSelectTopic(params.topicId);
      cell.set((s) => ({
        ...s,
        open: true,
        tab: "files",
        branchDiff: {
          branchLabel: params.branchLabel,
          snapshotId: params.snapshotId,
          path: params.path,
          against,
          loading: true,
          error: null,
          data: null,
        },
      }));
      try {
        const data = await api.getSnapshotFileDiff(
          params.topicId,
          params.snapshotId,
          params.path,
          against,
        );
        cell.set((s) =>
          s.branchDiff?.snapshotId === params.snapshotId && s.branchDiff.path === params.path
            ? { ...s, branchDiff: { ...s.branchDiff, loading: false, data } }
            : s,
        );
      } catch (err) {
        const code = err instanceof DeskHttpError ? err.code : "";
        const error =
          code === "snapshot_not_found"
            ? "该候选分支快照不存在或已被清理。"
            : code === "workspace_not_bound"
              ? "当前项目未绑定本地工作区目录。"
              : "读取分支文件差异失败。";
        cell.set((s) =>
          s.branchDiff?.snapshotId === params.snapshotId && s.branchDiff.path === params.path
            ? { ...s, branchDiff: { ...s.branchDiff, loading: false, error } }
            : s,
        );
      }
    },
    flashLocatedTurn(target) {
      clearLocateTimer();
      cell.set((s) => ({ ...s, locatedTurn: { ...target, nonce: Date.now() } }));
      locateTimer = setTimeout(() => {
        locateTimer = null;
        cell.set((s) => (s.locatedTurn === null ? s : { ...s, locatedTurn: null }));
      }, 3000);
    },
    clearLocatedTurn() {
      clearLocateTimer();
      cell.set((s) => (s.locatedTurn === null ? s : { ...s, locatedTurn: null }));
    },
    dispose: clearLocateTimer,
  };
}
