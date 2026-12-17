"use client";

import { useDeskStores, useInspectorSlice } from "../stores/desk-stores.js";
import { markDeskRender } from "../stores/store-cell.js";
import { IconButton } from "../ui/icon-button.js";
import { Icon } from "../ui/icons.js";
import { SegmentedControl } from "../ui/segmented-control.js";
import { MemoryRulesPane } from "./MemoryRulesPane.js";
import { WorkspaceFilesPane } from "./WorkspaceFilesPane.js";

export function ContextInspector() {
  markDeskRender("ContextInspector");
  const { inspector } = useDeskStores();
  const tab = useInspectorSlice((s) => s.tab);

  return (
    <section aria-label="右侧上下文检视器" data-testid="context-inspector" className="desk-ci">
      <style href="ui-desk-context-inspector" precedence="default">
        {css}
      </style>
      <div className="desk-ci__head">
        <SegmentedControl
          size="sm"
          variant="tray"
          value={tab}
          onChange={inspector.setTab}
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
          onClick={() => inspector.setOpen(false)}
        />
      </div>

      {tab === "files" ? <WorkspaceFilesPane /> : <MemoryRulesPane />}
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
