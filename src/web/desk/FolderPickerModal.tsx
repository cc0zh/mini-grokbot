import { ArrowUp, Check, Folder, Loader2, X } from "lucide-react";
import { AnimatePresence, motion } from "motion/react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { deskBrowseDirectoriesResponseSchema } from "../../contracts/index.js";

export type BrowseDirectoriesResult = ReturnType<typeof deskBrowseDirectoriesResponseSchema.parse>;

function normalizePathKey(p: string): string {
  return /^[a-zA-Z]:[\\/]/.test(p) ? p.toLowerCase() : p;
}

export function FolderPickerModal({
  open,
  initialPath,
  browseDirectories,
  onSelect,
  onClose,
}: {
  open: boolean;
  initialPath?: string;
  browseDirectories: (dirPath?: string, showHidden?: boolean) => Promise<BrowseDirectoriesResult>;
  onSelect: (absPath: string) => void;
  onClose: () => void;
}) {
  const [data, setData] = useState<BrowseDirectoriesResult | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const [filter, setFilter] = useState("");
  const [pathInput, setPathInput] = useState("");
  const [showHidden, setShowHidden] = useState(false);
  const requestIdRef = useRef(0);

  const loadDir = useCallback(
    async (targetPath?: string, allowFallbackToHome = false, hidden = showHidden) => {
      const reqId = ++requestIdRef.current;
      setLoading(true);
      setError("");
      try {
        const res = await browseDirectories(targetPath, hidden);
        if (requestIdRef.current !== reqId) return;
        setData(res);
        setPathInput(res.currentPath);
        setFilter("");
      } catch {
        if (requestIdRef.current !== reqId) return;
        if (allowFallbackToHome && targetPath) {
          try {
            const fallback = await browseDirectories(undefined, hidden);
            if (requestIdRef.current !== reqId) return;
            setData(fallback);
            setPathInput(fallback.currentPath);
            setFilter("");
            return;
          } catch {
            // Fall through to error message below.
          }
        }
        if (requestIdRef.current === reqId) {
          setError("无法读取该目录，请检查路径是否存在或是否有访问权限。");
        }
      } finally {
        if (requestIdRef.current === reqId) {
          setLoading(false);
        }
      }
    },
    [browseDirectories, showHidden],
  );

  useEffect(() => {
    if (!open) return;
    const reqId = ++requestIdRef.current;
    setError("");
    setFilter("");
    setShowHidden(false);
    setLoading(true);
    const trimmed = initialPath?.trim() || undefined;
    setPathInput(trimmed ?? "");
    void browseDirectories(trimmed, false)
      .then((res) => {
        if (requestIdRef.current === reqId) {
          setData(res);
          setPathInput(res.currentPath);
        }
      })
      .catch(async () => {
        if (requestIdRef.current !== reqId) return;
        if (trimmed) {
          try {
            const fallback = await browseDirectories(undefined, false);
            if (requestIdRef.current === reqId) {
              setData(fallback);
              setPathInput(fallback.currentPath);
            }
            return;
          } catch {
            // Fall through to error message below.
          }
        }
        if (requestIdRef.current === reqId) {
          setError("无法读取本地目录列表，请检查服务权限。");
        }
      })
      .finally(() => {
        if (requestIdRef.current === reqId) setLoading(false);
      });
  }, [open, initialPath, browseDirectories]);

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        onClose();
      }
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [open, onClose]);

  const filteredEntries = useMemo(() => {
    const entries = data?.entries ?? [];
    const q = filter.trim().toLowerCase();
    if (!q) return entries;
    return entries.filter((entry) => entry.name.toLowerCase().includes(q));
  }, [data?.entries, filter]);

  return (
    <AnimatePresence>
      {open ? (
        <motion.div
          key="folder-picker-backdrop"
          role="dialog"
          aria-modal="true"
          aria-label="选择本地文件夹"
          data-testid="folder-picker-modal"
          initial={{ opacity: 0 }}
          animate={{ opacity: 1 }}
          exit={{ opacity: 0 }}
          transition={{ duration: 0.14 }}
          onClick={(e) => {
            e.stopPropagation();
            if (e.target === e.currentTarget) onClose();
          }}
          className="fixed inset-0 z-[60] flex items-center justify-center bg-overlay p-4"
        >
          <motion.div
            initial={{ opacity: 0, scale: 0.96, y: 6 }}
            animate={{ opacity: 1, scale: 1, y: 0 }}
            exit={{ opacity: 0, scale: 0.97, y: 4 }}
            transition={{ type: "spring", stiffness: 500, damping: 36, mass: 0.7 }}
            onClick={(e) => e.stopPropagation()}
            className="apple-vibrancy-sheet flex w-full max-w-[32rem] flex-col rounded-2xl p-5"
          >
            <div className="mb-3 flex items-center justify-between">
              <h3 className="text-title font-semibold tracking-[-0.015em] text-foreground">
                选择本地文件夹
              </h3>
              <button
                type="button"
                aria-label="关闭目录选择"
                onClick={onClose}
                className="apple-press grid size-7 place-items-center rounded-lg text-muted-foreground hover:bg-secondary hover:text-foreground"
              >
                <X size={15} />
              </button>
            </div>

            {data && data.roots.length > 0 ? (
              <div className="mb-3 flex flex-wrap gap-1.5">
                {data.roots.map((root) => {
                  const isActive =
                    normalizePathKey(data.currentPath) === normalizePathKey(root.path);
                  return (
                    <button
                      key={root.path}
                      type="button"
                      onClick={() => void loadDir(root.path)}
                      className={`apple-press rounded-lg px-2.5 py-1 text-[11px] font-medium transition ${
                        isActive
                          ? "bg-primary text-primary-foreground"
                          : "bg-secondary text-muted-foreground hover:text-foreground"
                      }`}
                    >
                      {root.label}
                    </button>
                  );
                })}
              </div>
            ) : null}

            <div className="mb-2.5 flex items-center gap-2">
              <button
                type="button"
                data-testid="folder-picker-up-btn"
                disabled={loading || !data?.parentPath}
                onClick={() => {
                  if (data?.parentPath) void loadDir(data.parentPath, false, showHidden);
                }}
                title="返回上级目录"
                className="apple-press inline-flex shrink-0 items-center gap-1 rounded-xl border border-input bg-background px-2.5 py-1.5 text-caption font-medium text-foreground hover:bg-secondary disabled:opacity-40"
              >
                <ArrowUp size={13} />
                <span>上级</span>
              </button>
              <div className="flex min-w-0 flex-1 items-center gap-1.5">
                <input
                  type="text"
                  data-testid="folder-picker-path-input"
                  aria-label="当前目录路径"
                  value={pathInput}
                  onChange={(e) => setPathInput(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter") {
                      e.preventDefault();
                      const trimmed = pathInput.trim();
                      if (trimmed) void loadDir(trimmed, false, showHidden);
                    }
                  }}
                  placeholder="输入或粘贴目录路径（支持隐藏目录）…"
                  className="min-w-0 flex-1 rounded-xl border border-input bg-background px-3 py-1.5 font-mono text-[11px] text-foreground placeholder:text-faint-foreground focus:border-primary focus:outline-none focus:ring-2 focus:ring-primary/20"
                />
                <button
                  type="button"
                  data-testid="folder-picker-go-btn"
                  disabled={loading || !pathInput.trim()}
                  onClick={() => {
                    const trimmed = pathInput.trim();
                    if (trimmed) void loadDir(trimmed, false, showHidden);
                  }}
                  className="apple-press shrink-0 rounded-xl border border-input bg-secondary px-2.5 py-1.5 text-caption font-medium text-foreground hover:bg-secondary/80 disabled:opacity-40"
                >
                  进入
                </button>
              </div>
            </div>

            <div className="mb-2.5 flex items-center gap-2">
              <input
                type="text"
                value={filter}
                onChange={(e) => setFilter(e.target.value)}
                placeholder="筛选当前目录子文件夹…"
                className="min-w-0 flex-1 rounded-xl border border-input bg-background px-3 py-1.5 text-caption text-foreground placeholder:text-faint-foreground focus:border-primary focus:outline-none focus:ring-2 focus:ring-primary/20"
              />
              <label className="inline-flex shrink-0 cursor-pointer items-center gap-1.5 text-[11px] text-muted-foreground select-none">
                <input
                  type="checkbox"
                  data-testid="folder-picker-show-hidden-toggle"
                  checked={showHidden}
                  onChange={(e) => {
                    const nextShowHidden = e.target.checked;
                    setShowHidden(nextShowHidden);
                    void loadDir(
                      data?.currentPath || pathInput.trim() || undefined,
                      false,
                      nextShowHidden,
                    );
                  }}
                  className="rounded border-input"
                />
                <span>显示隐藏目录</span>
              </label>
            </div>

            <div className="relative h-60 overflow-y-auto rounded-xl border border-border bg-background/70 p-1.5">
              {loading ? (
                <div className="flex h-full items-center justify-center gap-2 text-caption text-muted-foreground">
                  <Loader2 size={14} className="animate-spin" />
                  <span>正在读取目录…</span>
                </div>
              ) : error ? (
                <div className="flex h-full flex-col items-center justify-center gap-2 px-4 text-center text-caption text-destructive">
                  <span>{error}</span>
                  <button
                    type="button"
                    onClick={() => void loadDir(undefined)}
                    className="rounded-lg bg-secondary px-2.5 py-1 text-[11px] text-foreground hover:bg-secondary/80"
                  >
                    回到主目录
                  </button>
                </div>
              ) : filteredEntries.length === 0 ? (
                <div className="flex h-full items-center justify-center px-4 text-center text-caption text-faint-foreground">
                  {filter.trim()
                    ? "没有匹配的文件夹"
                    : "当前目录下没有子文件夹，可直接点击下方「选择此文件夹」"}
                </div>
              ) : (
                <div className="space-y-0.5">
                  {filteredEntries.map((entry) => (
                    <div
                      key={entry.path}
                      className="group flex items-center justify-between gap-2 rounded-lg px-2 py-1.5 transition hover:bg-secondary/80"
                    >
                      <button
                        type="button"
                        onClick={() => void loadDir(entry.path)}
                        className="flex min-w-0 flex-1 items-center gap-2 text-left text-caption text-foreground"
                      >
                        <Folder size={14} className="shrink-0 text-primary/80" />
                        <span className="truncate">{entry.name}</span>
                      </button>
                      <button
                        type="button"
                        onClick={() => {
                          onSelect(entry.path);
                          onClose();
                        }}
                        className="apple-press shrink-0 rounded-md bg-secondary px-2 py-0.5 text-[11px] font-medium text-muted-foreground opacity-85 transition group-hover:bg-primary group-hover:text-primary-foreground group-hover:opacity-100"
                      >
                        选择
                      </button>
                    </div>
                  ))}
                </div>
              )}
            </div>

            <div className="mt-4 flex items-center justify-between gap-3">
              <span
                title={data?.currentPath ?? ""}
                className="min-w-0 flex-1 truncate font-mono text-[11px] text-muted-foreground"
              >
                {data?.currentPath ?? ""}
              </span>
              <div className="flex shrink-0 items-center gap-2">
                <button
                  type="button"
                  onClick={onClose}
                  className="apple-press rounded-xl px-3 py-1.5 text-caption font-medium text-muted-foreground hover:bg-secondary hover:text-foreground"
                >
                  取消
                </button>
                <button
                  type="button"
                  data-testid="folder-picker-confirm-btn"
                  disabled={loading || !data?.currentPath}
                  onClick={() => {
                    if (!data?.currentPath) return;
                    onSelect(data.currentPath);
                    onClose();
                  }}
                  className="apple-press inline-flex items-center gap-1 rounded-xl bg-primary px-3.5 py-1.5 text-caption font-medium text-primary-foreground hover:bg-primary-hover disabled:opacity-50"
                >
                  <Check size={13} />
                  <span>选择此文件夹</span>
                </button>
              </div>
            </div>
          </motion.div>
        </motion.div>
      ) : null}
    </AnimatePresence>
  );
}
