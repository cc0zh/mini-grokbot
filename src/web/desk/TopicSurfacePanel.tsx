import {
  AlertTriangle,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  ExternalLink,
  Lock,
  Play,
  RefreshCw,
  ShieldAlert,
} from "lucide-react";
import { useState } from "react";
import type {
  DeskResolveTopicDecisionBody,
  DeskSupersedeTopicDecisionBody,
  DeskTopicTrackActionBody,
  TopicDecision,
  TopicSurfaceSnapshot,
  TopicTrack,
} from "../../contracts/index.js";

function trackDotClass(status: TopicTrack["status"]): string {
  if (status === "blocked") return "bg-destructive";
  if (status === "running") return "bg-primary";
  if (status === "done") return "bg-success";
  return "bg-muted-foreground/50";
}

function trackActionLabel(status: TopicTrack["status"]): string {
  if (status === "blocked") return "解阻";
  if (status === "running") return "重推";
  return "推进";
}

export function TopicSurfacePanel({
  topicTitle,
  surface,
  busyActionId,
  onResolveDecision,
  onSupersedeDecision,
  onTrackAction,
  onReverifyClaim,
}: {
  topicTitle: string;
  surface: TopicSurfaceSnapshot | null;
  busyActionId: string | null;
  onResolveDecision: (decisionId: string, body: DeskResolveTopicDecisionBody) => Promise<unknown>;
  onSupersedeDecision: (
    decisionId: string,
    body: DeskSupersedeTopicDecisionBody,
  ) => Promise<unknown>;
  onTrackAction: (trackId: string, body: DeskTopicTrackActionBody) => Promise<unknown>;
  onReverifyClaim: (claimId: string) => Promise<unknown>;
}) {
  const [showDoneTracks, setShowDoneTracks] = useState(false);
  const [showPinnedList, setShowPinnedList] = useState(false);
  const [showVerifiedClaims, setShowVerifiedClaims] = useState(false);
  const [supersedingId, setSupersedingId] = useState<string | null>(null);
  const [supersedeText, setSupersedeText] = useState("");

  if (!surface) {
    return (
      <div
        data-testid="topic-surface-panel"
        className="flex flex-1 items-center justify-center px-4 text-caption text-muted-foreground"
      >
        正在加载「{topicTitle}」作战态…
      </div>
    );
  }

  const openDecisions = surface.decisions.filter((d) => d.status === "open");
  const pinnedDecisions = surface.decisions.filter((d) => d.status === "pinned");
  const activeTracks = surface.tracks.filter((t) => t.status !== "done");
  const doneTracks = surface.tracks.filter((t) => t.status === "done");
  const flaggedClaims = surface.claims.filter((c) => c.status !== "verified");
  const verifiedClaims = surface.claims.filter((c) => c.status === "verified");

  const handleOpenSupersede = (decision: TopicDecision) => {
    setSupersedingId(decision.id);
    setSupersedeText(decision.decisionText || decision.question);
  };

  const handleConfirmSupersede = async (decisionId: string) => {
    const trimmed = supersedeText.trim();
    if (!trimmed) return;
    await onSupersedeDecision(decisionId, {
      decisionText: trimmed,
      dispatchFollowup: true,
    });
    setSupersedingId(null);
    setSupersedeText("");
  };

  const isEmpty =
    openDecisions.length === 0 &&
    pinnedDecisions.length === 0 &&
    surface.tracks.length === 0 &&
    surface.claims.length === 0;

  return (
    <div
      data-testid="topic-surface-panel"
      className="flex flex-1 flex-col gap-3 overflow-y-auto px-4 py-3 text-body-sm"
    >
      {isEmpty ? (
        <div className="rounded-md border border-border bg-surface-1 px-3 py-4 text-caption text-muted-foreground">
          「{topicTitle}」尚无决策分歧、推进轨道或存疑论断。向秘书派活后，Worker 会自动沉淀到这里。
        </div>
      ) : null}

      {/* 1. Open Questions (Pinned to top when > 0) */}
      {openDecisions.length > 0 ? (
        <section data-testid="surface-open-decisions" className="flex flex-col gap-2">
          <div className="flex items-center justify-between text-caption font-semibold text-warning">
            <span className="inline-flex items-center gap-1.5">
              <AlertTriangle size={13} />
              <span>待拍板 ({openDecisions.length})</span>
            </span>
          </div>
          <div className="flex flex-col gap-1.5">
            {openDecisions.map((decision) => {
              const busy = busyActionId === decision.id;
              return (
                <div
                  key={decision.id}
                  data-testid={`open-decision-${decision.id}`}
                  className="rounded-md border border-warning/35 bg-surface-1 px-2.5 py-2"
                >
                  <p className="text-[13px] font-medium leading-snug text-foreground">
                    {decision.question}
                  </p>
                  <div className="mt-1.5 flex flex-wrap gap-1.5">
                    {decision.options.length > 0 ? (
                      decision.options.map((opt) => (
                        <button
                          key={opt.id}
                          type="button"
                          disabled={busy}
                          data-action="decide"
                          data-decision-id={decision.id}
                          data-option-id={opt.id}
                          title={opt.tradeoff || opt.label}
                          onClick={() =>
                            void onResolveDecision(decision.id, {
                              chosenOptionId: opt.id,
                              dispatchFollowup: true,
                            })
                          }
                          className="inline-flex items-center gap-1 rounded-[5px] border border-border-strong bg-surface-2 px-2 py-1 text-[12px] font-medium text-foreground transition hover:border-primary hover:bg-primary hover:text-primary-foreground disabled:opacity-50"
                        >
                          <span>{opt.label}</span>
                        </button>
                      ))
                    ) : (
                      <button
                        type="button"
                        disabled={busy}
                        data-action="decide"
                        data-decision-id={decision.id}
                        onClick={() =>
                          void onResolveDecision(decision.id, {
                            decisionText: decision.question,
                            dispatchFollowup: true,
                          })
                        }
                        className="inline-flex items-center gap-1 rounded-[5px] bg-primary px-2 py-1 text-[12px] font-medium text-primary-foreground hover:bg-primary-hover disabled:opacity-50"
                      >
                        确认锁定
                      </button>
                    )}
                  </div>
                </div>
              );
            })}
          </div>
        </section>
      ) : null}

      {/* 2. Tracks */}
      {surface.tracks.length > 0 ? (
        <section data-testid="surface-tracks" className="flex flex-col gap-1.5">
          <div className="flex items-center justify-between text-caption font-semibold text-muted-foreground">
            <span>推进轨道 ({activeTracks.length})</span>
            {doneTracks.length > 0 ? (
              <button
                type="button"
                onClick={() => setShowDoneTracks((v) => !v)}
                className="inline-flex items-center gap-0.5 text-[11px] font-normal text-faint-foreground hover:text-foreground"
              >
                {showDoneTracks ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
                <span>已完成 {doneTracks.length}</span>
              </button>
            ) : null}
          </div>
          <div className="divide-y divide-border rounded-md border border-border bg-surface-1">
            {activeTracks.map((track) => {
              const busy = busyActionId === track.id;
              return (
                <div
                  key={track.id}
                  data-testid={`track-row-${track.id}`}
                  data-track-status={track.status}
                  className="flex items-center justify-between gap-2 px-2.5 py-1.5"
                >
                  <div className="flex min-w-0 items-center gap-2">
                    <span
                      className={`size-2 shrink-0 rounded-full ${trackDotClass(track.status)}`}
                    />
                    <div className="min-w-0">
                      <div className="truncate text-[13px] font-medium text-foreground">
                        {track.title}
                      </div>
                      {track.blockerReason ? (
                        <div className="truncate text-[11px] text-destructive">
                          {track.blockerReason}
                        </div>
                      ) : null}
                    </div>
                  </div>
                  <button
                    type="button"
                    disabled={busy}
                    data-action="rerun-track"
                    data-track-id={track.id}
                    onClick={() =>
                      void onTrackAction(track.id, {
                        action: track.status === "blocked" ? "unblock" : "run",
                      })
                    }
                    className="inline-flex shrink-0 items-center gap-1 rounded-[5px] border border-border-strong bg-surface-2 px-2 py-0.5 text-[11px] font-medium text-foreground transition hover:border-primary hover:text-primary disabled:opacity-50"
                  >
                    <Play size={10} />
                    <span>{trackActionLabel(track.status)}</span>
                  </button>
                </div>
              );
            })}
            {showDoneTracks
              ? doneTracks.map((track) => (
                  <div
                    key={track.id}
                    data-testid={`track-row-${track.id}`}
                    data-track-status="done"
                    className="flex items-center gap-2 px-2.5 py-1.5 text-muted-foreground"
                  >
                    <CheckCircle2 size={12} className="shrink-0 text-success" />
                    <span className="truncate text-[12px] line-through">{track.title}</span>
                  </div>
                ))
              : null}
          </div>
        </section>
      ) : null}

      {/* 3. Pinned Decisions */}
      {pinnedDecisions.length > 0 ? (
        <section data-testid="surface-pinned-decisions" className="flex flex-col gap-1.5">
          <button
            type="button"
            onClick={() => setShowPinnedList((v) => !v)}
            className="flex items-center justify-between text-caption font-semibold text-muted-foreground hover:text-foreground"
          >
            <span className="inline-flex items-center gap-1.5">
              <Lock size={12} className="text-success" />
              <span>已锁规则 ({pinnedDecisions.length})</span>
            </span>
            {showPinnedList ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
          </button>
          {showPinnedList ? (
            <div className="flex flex-col gap-1">
              {pinnedDecisions.map((decision) => {
                const isEditing = supersedingId === decision.id;
                return (
                  <div
                    key={decision.id}
                    data-testid={`pinned-decision-${decision.id}`}
                    className="rounded-md border border-border bg-surface-1 px-2.5 py-1.5"
                  >
                    <div className="flex items-center justify-between gap-2">
                      <span className="truncate text-[12px] text-foreground">
                        {decision.decisionText || decision.question}
                      </span>
                      {!isEditing ? (
                        <button
                          type="button"
                          data-action="supersede-decision"
                          data-decision-id={decision.id}
                          onClick={() => handleOpenSupersede(decision)}
                          className="shrink-0 text-[11px] text-muted-foreground hover:text-foreground"
                        >
                          改判
                        </button>
                      ) : null}
                    </div>
                    {isEditing ? (
                      <div className="mt-1.5 flex items-center gap-1.5">
                        <input
                          type="text"
                          value={supersedeText}
                          onChange={(e) => setSupersedeText(e.target.value)}
                          placeholder="输入新结论…"
                          className="min-w-0 flex-1 rounded-[5px] border border-input bg-surface-0 px-2 py-1 text-[12px] text-foreground focus:outline-none focus:ring-1 focus:ring-ring"
                        />
                        <button
                          type="button"
                          onClick={() => void handleConfirmSupersede(decision.id)}
                          className="rounded-[5px] bg-primary px-2 py-1 text-[11px] font-medium text-primary-foreground"
                        >
                          确认
                        </button>
                        <button
                          type="button"
                          onClick={() => setSupersedingId(null)}
                          className="rounded-[5px] px-1.5 py-1 text-[11px] text-muted-foreground hover:text-foreground"
                        >
                          取消
                        </button>
                      </div>
                    ) : null}
                  </div>
                );
              })}
            </div>
          ) : (
            <div className="flex flex-wrap gap-1">
              {pinnedDecisions.slice(0, 3).map((d) => (
                <button
                  key={d.id}
                  type="button"
                  onClick={() => {
                    setShowPinnedList(true);
                    handleOpenSupersede(d);
                  }}
                  title={d.decisionText || d.question}
                  className="max-w-full truncate rounded-[5px] border border-border bg-surface-1 px-2 py-0.5 text-[11px] text-foreground/90 hover:border-border-strong"
                >
                  {(d.decisionText || d.question).slice(0, 22)}
                </button>
              ))}
              {pinnedDecisions.length > 3 ? (
                <button
                  type="button"
                  onClick={() => setShowPinnedList(true)}
                  className="rounded-[5px] border border-border px-1.5 py-0.5 text-[11px] text-faint-foreground hover:text-foreground"
                >
                  +{pinnedDecisions.length - 3}
                </button>
              ) : null}
            </div>
          )}
        </section>
      ) : null}

      {/* 4. Flagged Claims */}
      {surface.claims.length > 0 ? (
        <section data-testid="surface-claims" className="flex flex-col gap-1.5">
          <div className="flex items-center justify-between text-caption font-semibold text-muted-foreground">
            <span className="inline-flex items-center gap-1.5">
              <ShieldAlert size={12} className="text-warning" />
              <span>存疑依据 ({flaggedClaims.length})</span>
            </span>
            {verifiedClaims.length > 0 ? (
              <button
                type="button"
                onClick={() => setShowVerifiedClaims((v) => !v)}
                className="inline-flex items-center gap-0.5 text-[11px] font-normal text-faint-foreground hover:text-foreground"
              >
                {showVerifiedClaims ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
                <span>已核实 {verifiedClaims.length}</span>
              </button>
            ) : null}
          </div>
          {flaggedClaims.length > 0 ? (
            <div className="divide-y divide-border rounded-md border border-border bg-surface-1">
              {flaggedClaims.map((claim) => {
                const busy = busyActionId === claim.id;
                return (
                  <div
                    key={claim.id}
                    data-testid={`claim-row-${claim.id}`}
                    data-claim-status={claim.status}
                    className="flex items-center justify-between gap-2 px-2.5 py-1.5"
                  >
                    <div className="min-w-0">
                      <div className="truncate text-[12px] text-foreground">{claim.statement}</div>
                      {claim.sourceUrl ? (
                        <a
                          href={claim.sourceUrl}
                          target="_blank"
                          rel="noreferrer"
                          className="inline-flex items-center gap-0.5 text-[11px] text-link hover:underline"
                        >
                          <span className="truncate">{claim.sourceLabel || claim.sourceUrl}</span>
                          <ExternalLink size={10} />
                        </a>
                      ) : null}
                    </div>
                    <button
                      type="button"
                      disabled={busy}
                      data-action="reverify-claim"
                      data-claim-id={claim.id}
                      onClick={() => void onReverifyClaim(claim.id)}
                      className="inline-flex shrink-0 items-center gap-1 rounded-[5px] border border-border-strong bg-surface-2 px-2 py-0.5 text-[11px] font-medium text-foreground transition hover:border-primary hover:text-primary disabled:opacity-50"
                    >
                      <RefreshCw size={10} />
                      <span>核实</span>
                    </button>
                  </div>
                );
              })}
            </div>
          ) : null}
          {showVerifiedClaims && verifiedClaims.length > 0 ? (
            <div className="divide-y divide-border rounded-md border border-border bg-surface-0">
              {verifiedClaims.map((claim) => (
                <div
                  key={claim.id}
                  data-testid={`claim-row-${claim.id}`}
                  data-claim-status="verified"
                  className="flex items-center gap-2 px-2.5 py-1.5 text-[12px] text-muted-foreground"
                >
                  <CheckCircle2 size={12} className="shrink-0 text-success" />
                  <span className="truncate">{claim.statement}</span>
                </div>
              ))}
            </div>
          ) : null}
        </section>
      ) : null}
    </div>
  );
}
