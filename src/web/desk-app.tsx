import { useCallback, useEffect, useState } from "react";
import type { BlindReviewCard, Checkpoint, Law, Project } from "../contracts/index.js";

interface ProjectView extends Project {
  latestCheckpoint: Checkpoint | null;
  activeLaws: Law[];
}

export function CommandDeskApp({
  request,
  credential,
}: {
  request: typeof fetch;
  credential: string;
}) {
  const [projects, setProjects] = useState<ProjectView[]>([]);
  const [selectedId, setSelectedId] = useState<string>("");
  const [command, setCommand] = useState("");
  const [busy, setBusy] = useState(false);
  const [card, setCard] = useState<BlindReviewCard | null>(null);
  const [rewindReason, setRewindReason] = useState("");
  const [explainFile, setExplainFile] = useState("");
  const [lineage, setLineage] = useState<
    Array<{ checkpointId: string; kind: string; intent: string; why: string }>
  >([]);
  const [statusMsg, setStatusMsg] = useState("");

  const headers = {
    Authorization: `Bearer ${credential}`,
    "Content-Type": "application/json",
  };

  const refreshProjects = useCallback(async () => {
    const res = await request("/api/v3/projects", {
      headers: { Authorization: `Bearer ${credential}` },
    });
    if (!res.ok) return;
    const data = (await res.json()) as { projects: ProjectView[] };
    setProjects(data.projects);
    setSelectedId((prev) => prev || data.projects[0]?.id || "");
  }, [credential, request]);

  useEffect(() => {
    void refreshProjects();
  }, [refreshProjects]);

  const submitCommand = async () => {
    const text = command.trim();
    if (!text || busy) return;
    setBusy(true);
    setStatusMsg("");
    try {
      const res = await request("/api/v3/submit", {
        method: "POST",
        headers,
        body: JSON.stringify({ command: text, projectId: selectedId || undefined }),
      });
      const data = (await res.json()) as BlindReviewCard;
      if (res.ok) {
        setCard(data);
        setCommand("");
        await refreshProjects();
      } else {
        setStatusMsg("执行失败，请检查门禁或项目配置。");
      }
    } finally {
      setBusy(false);
    }
  };

  const inspectFile = async (projId: string, relFile: string) => {
    setExplainFile(relFile);
    const res = await request(
      `/api/v3/explain?project=${encodeURIComponent(projId)}&file=${encodeURIComponent(relFile)}`,
      { headers: { Authorization: `Bearer ${credential}` } },
    );
    if (res.ok) {
      const data = (await res.json()) as {
        lineage: Array<{ checkpointId: string; kind: string; intent: string; why: string }>;
      };
      setLineage(data.lineage);
    }
  };

  const runRewind = async (checkpointId: string) => {
    const res = await request("/api/v3/rewind", {
      method: "POST",
      headers,
      body: JSON.stringify({ checkpointId, reason: rewindReason.trim() }),
    });
    const data = (await res.json()) as {
      ok: boolean;
      diskDiff?: number;
      compiledLawIds?: string[];
    };
    if (data.ok) {
      setStatusMsg(
        `原子回滚完成 (diskDiff=${data.diskDiff ?? 0})，新编译物理定律 ${data.compiledLawIds?.length ?? 0} 条。`,
      );
      setRewindReason("");
      await refreshProjects();
    }
  };

  const activeProj = projects.find((p) => p.id === selectedId) ?? projects[0] ?? null;

  return (
    <div
      data-testid="desk-sidebar"
      className="flex h-screen bg-background text-foreground font-sans text-sm"
    >
      <aside className="w-64 border-r border-border p-4 flex flex-col gap-3">
        <div className="font-semibold tracking-tight text-base">mini-grokbot v3</div>
        <div className="text-xs text-muted-foreground">项目工作区 ({projects.length})</div>
        <div className="flex flex-col gap-1">
          {projects.map((p) => (
            <button
              key={p.id}
              type="button"
              onClick={() => setSelectedId(p.id)}
              className={`text-left px-2.5 py-1.5 rounded-[6px] border ${
                activeProj?.id === p.id
                  ? "border-primary bg-secondary font-medium"
                  : "border-transparent hover:bg-secondary/60"
              }`}
            >
              <div>{p.name}</div>
              <div className="text-[11px] text-muted-foreground">
                物理定律 {p.activeLaws.length} 条
              </div>
            </button>
          ))}
        </div>
        {activeProj && activeProj.activeLaws.length > 0 ? (
          <div className="mt-4 border-t border-border pt-3">
            <div className="text-xs font-medium mb-1.5">已固化物理定律</div>
            <ul className="space-y-1 text-xs text-muted-foreground">
              {activeProj.activeLaws.map((law) => (
                <li key={law.id} className="truncate">
                  [{law.ruleType}] {JSON.stringify(law.spec)}
                </li>
              ))}
            </ul>
          </div>
        ) : null}
      </aside>

      <main className="flex-1 flex flex-col p-6 max-w-4xl mx-auto w-full gap-5 overflow-auto">
        <div className="flex gap-2">
          <textarea
            rows={1}
            value={command}
            onChange={(e) => setCommand(e.currentTarget.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && !e.shiftKey) {
                e.preventDefault();
                void submitCommand();
              }
            }}
            placeholder="输入一句话指令（如：字节后端全套）..."
            className="flex-1 rounded-[6px] border border-border bg-background px-3 py-2 text-sm focus:outline-none focus:border-primary"
          />
          <button
            type="button"
            disabled={busy || !command.trim()}
            onClick={() => void submitCommand()}
            className="rounded-[6px] bg-primary text-primary-foreground px-4 py-2 text-sm font-medium disabled:opacity-50"
          >
            {busy ? "执行中..." : "派发"}
          </button>
        </div>

        {statusMsg ? (
          <div className="rounded-[6px] border border-border bg-secondary/50 px-3 py-2 text-xs">
            {statusMsg}
          </div>
        ) : null}

        {card ? (
          <section
            data-testid="blind-review-card"
            className="rounded-[6px] border border-border p-4 space-y-3"
          >
            <div className="flex items-center justify-between">
              <div className="font-semibold">{card.intentResolved}</div>
              <div className="text-xs text-muted-foreground">
                {card.elapsedMs}ms · 门禁核验 {card.lawsVerified} 条 · 自动修复 {card.repairRounds}{" "}
                次
              </div>
            </div>
            <p className="text-xs text-muted-foreground">{card.why}</p>
            <div>
              <div className="text-xs font-medium mb-1">改了哪些文件（点选 1 跳溯源）</div>
              <div className="flex flex-wrap gap-2">
                {card.changedFiles.map((f) => (
                  <button
                    key={f.file}
                    type="button"
                    onClick={() => void inspectFile(card.projectId, f.file)}
                    className="rounded-[6px] border border-border px-2.5 py-1 text-xs hover:bg-secondary"
                  >
                    {f.file} ({f.bytes}B · {f.sha256})
                  </button>
                ))}
              </div>
            </div>

            {card.evidence.length > 0 ? (
              <div>
                <div className="text-xs font-medium mb-1">1 跳原始证据</div>
                <ul className="space-y-1 text-xs text-muted-foreground">
                  {card.evidence.slice(0, 5).map((ev) => (
                    <li key={`${ev.artifact}-${ev.source}`}>
                      {ev.artifact} ← {ev.source}
                    </li>
                  ))}
                </ul>
              </div>
            ) : null}

            <div className="pt-2 border-t border-border flex gap-2 items-center">
              <input
                type="text"
                value={rewindReason}
                onChange={(e) => setRewindReason(e.currentTarget.value)}
                placeholder="反悔原因（如：禁止赋能，不超过200字）"
                className="flex-1 rounded-[6px] border border-border px-2.5 py-1 text-xs"
              />
              <button
                type="button"
                onClick={() => void runRewind(card.checkpointId)}
                className="rounded-[6px] border border-border px-3 py-1 text-xs hover:bg-secondary"
              >
                原子 Rewind + 编译定律
              </button>
            </div>
          </section>
        ) : null}

        {explainFile ? (
          <section className="rounded-[6px] border border-border p-4 space-y-2">
            <div className="text-xs font-semibold">Explain 溯源：{explainFile}</div>
            <ul className="space-y-1 text-xs text-muted-foreground">
              {lineage.map((item) => (
                <li key={item.checkpointId}>
                  [{item.kind}] {item.intent} — {item.why}
                </li>
              ))}
            </ul>
          </section>
        ) : null}
      </main>
    </div>
  );
}
