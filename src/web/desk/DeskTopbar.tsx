"use client";

import type { DeskTopicView, DeskWorkerSummary } from "../../contracts/index.js";
import type { InspectorTab } from "../state/parsers.js";
import { Badge } from "../ui/badge.js";
import { Button } from "../ui/button.js";
import { IconButton } from "../ui/icon-button.js";
import { Icon } from "../ui/icons.js";
import { AGENT_TYPE_LABEL, WORKER_STATE_META } from "./meta.js";

export interface DeskTopbarProps {
  readonly activeThreadId: string;
  readonly effectiveTopic: DeskTopicView | null;
  readonly activeWorker: DeskWorkerSummary | null;
  readonly sidebarOpen: boolean;
  readonly inspectorOpen: boolean;
  readonly inspectorTab: InspectorTab;
  readonly busyActionId: string | null;
  readonly showReturnToSecretary: boolean;
  readonly onReturnToSecretary: () => void;
  readonly onToggleSidebar: () => void;
  readonly onToggleFilesInspector: () => void;
  readonly onToggleMemoryInspector: () => void;
  readonly onStopWorker: (workerId: string) => void;
  readonly onOpenTopicSettings: (topicId: string) => void;
}

export function DeskTopbar({
  activeThreadId,
  effectiveTopic,
  activeWorker,
  sidebarOpen,
  inspectorOpen,
  inspectorTab,
  busyActionId,
  showReturnToSecretary,
  onReturnToSecretary,
  onToggleSidebar,
  onToggleFilesInspector,
  onToggleMemoryInspector,
  onStopWorker,
  onOpenTopicSettings,
}: DeskTopbarProps) {
  const isSecretary = activeThreadId === "secretary";
  const workerMeta = activeWorker ? WORKER_STATE_META[activeWorker.workerState] : null;
  const filesActive = inspectorOpen && inspectorTab === "files";
  const memoryActive = inspectorOpen && inspectorTab === "memory";

  return (
    <header
      data-testid="desk-topbar"
      data-active-thread={activeThreadId}
      data-worker-state={activeWorker?.workerState}
      className="desk-tb"
    >
      <style href="ui-desk-topbar" precedence="default">
        {css}
      </style>
      <div className="desk-tb__left">
        {!sidebarOpen ? (
          <IconButton
            icon={<Icon name="panel-left" size={14} />}
            label="展开左侧导航栏 (⌘\)"
            size="sm"
            data-testid="expand-sidebar-btn"
            onClick={onToggleSidebar}
          />
        ) : null}
        {!isSecretary && showReturnToSecretary ? (
          <Button
            variant="ghost"
            size="sm"
            data-testid="return-to-secretary-btn"
            icon={<Icon name="arrow-left" size={13} />}
            onClick={onReturnToSecretary}
            className="desk-tb__back"
          >
            返回秘书
          </Button>
        ) : null}
        {isSecretary ? (
          <>
            <h1 className="desk-tb__title">常驻秘书</h1>
            {effectiveTopic ? (
              <button
                type="button"
                onClick={() => onOpenTopicSettings(effectiveTopic.id)}
                className="desk-tb__crumb"
              >
                <span>当前项目：{effectiveTopic.title}</span>
              </button>
            ) : null}
          </>
        ) : (
          <>
            {effectiveTopic ? (
              <span className="desk-tb__project">{effectiveTopic.title} /</span>
            ) : null}
            <h1 className="desk-tb__title">{activeWorker?.name ?? "执行代理"}</h1>
            {activeWorker ? (
              <Badge tone="outline">{AGENT_TYPE_LABEL[activeWorker.agentType]}</Badge>
            ) : null}
            {workerMeta ? (
              <Badge tone={workerMeta.tone} dot={activeWorker?.workerState === "running"}>
                {workerMeta.label}
              </Badge>
            ) : null}
            {activeWorker?.activeSnapshotId ? (
              <Badge tone="blue" icon={<Icon name="branch" size={11} />}>
                COW 分叉沙箱
              </Badge>
            ) : null}
          </>
        )}
      </div>

      <div className="desk-tb__right">
        {activeWorker && activeWorker.workerState === "running" ? (
          <Button
            variant="danger"
            size="sm"
            data-testid="topbar-stop-worker-btn"
            loading={busyActionId === activeWorker.id}
            icon={<Icon name="stop" size={11} />}
            onClick={() => onStopWorker(activeWorker.id)}
          >
            停止运行
          </Button>
        ) : null}

        <Button
          variant={filesActive ? "secondary" : "ghost"}
          size="sm"
          data-testid="toggle-workspace-btn"
          aria-pressed={filesActive}
          icon={<Icon name="folder-open" size={13.5} />}
          onClick={onToggleFilesInspector}
        >
          文件与变更
        </Button>

        <Button
          variant={memoryActive ? "secondary" : "ghost"}
          size="sm"
          data-testid="open-memory-drawer-btn"
          aria-pressed={memoryActive}
          icon={<Icon name="book" size={13.5} />}
          onClick={onToggleMemoryInspector}
        >
          记忆与规则
        </Button>
      </div>
    </header>
  );
}

const css = /* css */ `
.desk-tb {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  height: 44px;
  padding: 0 18px;
  border-bottom: 1px solid var(--border);
  background: var(--aui-canvas);
  flex: none;
}
.desk-tb__left {
  display: flex;
  align-items: center;
  gap: 8px;
  min-width: 0;
  flex: 1;
}
.desk-tb__project {
  font-size: 12.5px;
  color: var(--aui-muted);
  white-space: nowrap;
}
.desk-tb__title {
  margin: 0;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-size: 13.5px;
  font-weight: 600;
  color: var(--aui-ink-strong);
}
.desk-tb__crumb {
  height: 22px;
  padding: 0 8px;
  border: 0;
  border-radius: 5px;
  background: var(--aui-subtle);
  color: var(--aui-muted);
  font: inherit;
  font-size: 11.5px;
  cursor: pointer;
}
.desk-tb__crumb:hover {
  background: var(--aui-subtle-strong);
  color: var(--aui-ink);
}
.desk-tb__back {
  flex: none;
  color: var(--aui-muted);
}
.desk-tb__right {
  display: flex;
  align-items: center;
  gap: 6px;
  flex: none;
}
`;
