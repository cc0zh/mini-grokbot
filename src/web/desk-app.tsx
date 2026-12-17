"use client";

import { useEffect, useMemo } from "react";
import type { DeskTopicView } from "../shared/http.js";
import type { Schedule } from "../shared/schedule-protocol.js";
import { ContextInspector } from "./desk/ContextInspector.js";
import { DeskComposer } from "./desk/DeskComposer.js";
import { DeskTopbar } from "./desk/DeskTopbar.js";
import { CreateTopicDialog, TopicSettingsDialog } from "./desk/ProjectDialogs.js";
import { SchedulePanelDialog } from "./desk/SchedulePanelDialog.js";
import { SidebarNav } from "./desk/SidebarNav.js";
import { StreamTimeline } from "./desk/StreamTimeline.js";
import {
  createDeskStores,
  DeskStoresContext,
  useDeskStores,
  useSessionSlice,
  useUiSlice,
} from "./stores/desk-stores.js";
import { deskStorage } from "./stores/parsers.js";
import { markDeskRender, useStoreSlice } from "./stores/store-cell.js";
import { ResizableThreeColumnShell } from "./ui/resizable.js";
import { SelectionQuotePopover } from "./ui/selection-quote-popover.js";

const EMPTY_TOPICS: readonly DeskTopicView[] = [];
const EMPTY_SCHEDULES: readonly Schedule[] = [];

function DeskDialogs() {
  const stores = useDeskStores();
  const createTopicOpen = useUiSlice((s) => s.createTopicOpen);
  const editingTopicId = useUiSlice((s) => s.editingTopicId);
  const schedulesOpen = useUiSlice((s) => s.schedulesOpen);
  const topics = useSessionSlice((s) => s.desk?.topics ?? EMPTY_TOPICS);
  const schedules = useSessionSlice((s) => s.desk?.schedules ?? EMPTY_SCHEDULES);
  const effectiveTopicId = useSessionSlice((s) => s.effectiveTopicId);
  const editingTopic = useMemo(
    () => (editingTopicId ? (topics.find((t) => t.id === editingTopicId) ?? null) : null),
    [topics, editingTopicId],
  );

  return (
    <>
      <CreateTopicDialog
        open={createTopicOpen}
        api={stores.api}
        onClose={() => stores.setCreateTopicOpen(false)}
        onCreated={stores.activateCreatedTopic}
      />

      <TopicSettingsDialog
        topic={editingTopic}
        api={stores.api}
        onClose={() => stores.setEditingTopicId(null)}
        onUpdated={() => void stores.refreshDeskAndSession()}
      />

      <SchedulePanelDialog
        open={schedulesOpen}
        api={stores.api}
        topics={topics}
        defaultTopicId={effectiveTopicId}
        schedules={schedules}
        onClose={() => stores.setSchedulesOpen(false)}
        onMutated={() => stores.refreshDeskAndSession()}
        onJumpToWorker={stores.jumpToCoworker}
      />
    </>
  );
}

export function CommandDeskApp({
  request,
  credential,
}: {
  readonly request: typeof fetch;
  readonly credential: string;
}) {
  markDeskRender("CommandDeskApp");
  const stores = useMemo(() => createDeskStores(request, credential), [request, credential]);
  const sidebarOpen = useStoreSlice(stores.ui, (s) => s.sidebarOpen);
  const inspectorOpen = useStoreSlice(stores.inspector.cell, (s) => s.open);
  const initialRightWidth = useMemo(() => deskStorage.readInspectorWidth(364, 290, 580), []);

  useEffect(() => stores.start(), [stores]);

  useEffect(() => {
    const syncVisibility = () => {
      document.documentElement.dataset.pageHidden = document.hidden ? "true" : "false";
    };
    syncVisibility();
    document.addEventListener("visibilitychange", syncVisibility);
    return () => document.removeEventListener("visibilitychange", syncVisibility);
  }, []);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (!(e.metaKey || e.ctrlKey) || e.altKey) return;
      if (!e.shiftKey && (e.key === "\\" || e.code === "Backslash")) {
        e.preventDefault();
        stores.toggleSidebar();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [stores]);

  return (
    <DeskStoresContext value={stores}>
      <ResizableThreeColumnShell
        data-testid="command-desk-shell"
        leftOpen={sidebarOpen}
        leftWidthPx={236}
        centerTestId="desk-center"
        rightOpen={inspectorOpen}
        rightTestId="desk-right-inspector-pane"
        defaultRightWidthPx={initialRightWidth}
        minRightWidthPx={290}
        maxRightWidthPx={580}
        onRightWidthChange={deskStorage.writeInspectorWidth}
        left={<SidebarNav />}
        center={
          <>
            <DeskTopbar />
            <StreamTimeline />
            <DeskComposer />
          </>
        }
        right={<ContextInspector />}
      />

      <DeskDialogs />
      <SelectionQuotePopover onQuote={stores.addQuote} />
    </DeskStoresContext>
  );
}
