"use client";

import type { DeskTopicView } from "../../contracts/desk-views.js";
import type {
  DeskCreateMemoryBody,
  DeskOpenMemoryMirrorBody,
  DeskOpenMemoryMirrorResponse,
  DeskUpdateMemoryBody,
  MemoryItem,
} from "../../contracts/memory-schemas.js";
import type { DeskApi } from "../state/desk-api.js";
import type { FileTouchEntry } from "../state/desk-update-router.js";
import type { InspectorTab } from "../state/parsers.js";
import type { BranchDiffPreview, RequestedFileTarget } from "../state/use-desk-store.js";
import { IconButton } from "../ui/icon-button.js";
import { Icon } from "../ui/icons.js";
import { SegmentedControl } from "../ui/segmented-control.js";
import { MemoryRulesPane } from "./MemoryRulesPane.js";
import { WorkspaceFilesPane } from "./WorkspaceFilesPane.js";

export interface ContextInspectorProps {
  readonly api: DeskApi;
  readonly tab: InspectorTab;
  readonly topics: readonly DeskTopicView[];
  readonly currentTopic: DeskTopicView | null;
  readonly refreshTick: number;
  readonly requestedFileTarget: RequestedFileTarget | null;
  readonly branchDiff: BranchDiffPreview | null;
  readonly fileTouches: ReadonlyMap<string, FileTouchEntry>;
  readonly memoryItems: readonly MemoryItem[];
  readonly memorySearchQuery: string;
  readonly onChangeTab: (tab: InspectorTab) => void;
  readonly onClose: () => void;
  readonly onClearBranchDiff: () => void;
  readonly onOpenTopicSettings: (topicId: string) => void;
  readonly onInspectFile: (relPath: string, topicId?: string) => void;
  readonly onLocateTurn: (touch: FileTouchEntry) => void;
  readonly onChangeMemorySearch: (q: string) => void;
  readonly onCreateMemory: (body: DeskCreateMemoryBody) => Promise<unknown>;
  readonly onUpdateMemory: (id: string, body: DeskUpdateMemoryBody) => Promise<unknown>;
  readonly onPinMemoryAsRule: (id: string) => Promise<unknown>;
  readonly onDeleteMemory: (id: string) => Promise<unknown>;
  readonly onOpenMemoryMirror: (
    body: DeskOpenMemoryMirrorBody,
  ) => Promise<DeskOpenMemoryMirrorResponse>;
}

export function ContextInspector(props: ContextInspectorProps) {
  return (
    <section aria-label="右侧上下文检视器" data-testid="context-inspector" className="desk-ci">
      <style href="ui-desk-context-inspector" precedence="default">
        {css}
      </style>
      <div className="desk-ci__head">
        <SegmentedControl
          size="sm"
          variant="tray"
          value={props.tab}
          onChange={props.onChangeTab}
          options={[
            { value: "files", label: "文件与变更", testId: "inspector-tab-files" },
            { value: "memory", label: "记忆与规则", testId: "inspector-tab-memory" },
          ]}
        />
        <IconButton
          icon={<Icon name="x" size={14} />}
          label="关闭上下文检视器"
          size="sm"
          data-testid="close-context-inspector-btn"
          onClick={props.onClose}
        />
      </div>

      {props.tab === "files" ? (
        <WorkspaceFilesPane
          api={props.api}
          topic={props.currentTopic}
          refreshTick={props.refreshTick}
          requestedFileTarget={props.requestedFileTarget}
          branchDiff={props.branchDiff}
          fileTouches={props.fileTouches}
          onClearBranchDiff={props.onClearBranchDiff}
          onOpenTopicSettings={props.onOpenTopicSettings}
          onLocateTurn={props.onLocateTurn}
        />
      ) : (
        <MemoryRulesPane
          topics={props.topics}
          currentTopic={props.currentTopic}
          items={props.memoryItems}
          searchQuery={props.memorySearchQuery}
          onChangeSearchQuery={props.onChangeMemorySearch}
          onCreate={props.onCreateMemory}
          onUpdate={props.onUpdateMemory}
          onPinAsRule={props.onPinMemoryAsRule}
          onDelete={props.onDeleteMemory}
          onOpenMirror={props.onOpenMemoryMirror}
          onInspectFile={props.onInspectFile}
        />
      )}
    </section>
  );
}

const css = /* css */ `
.desk-ci {
  display: flex;
  flex-direction: column;
  width: 100%;
  height: 100%;
  min-height: 0;
  background: var(--aui-sidebar);
}
.desk-ci__head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  height: 44px;
  padding: 0 12px;
  border-bottom: 1px solid var(--border);
  flex: none;
}
`;
