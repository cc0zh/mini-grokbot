"use client";

import { useMemo, useState } from "react";
import type { DeskUpdateMemoryBody, MemoryItem } from "../../contracts/memory-schemas.js";
import { extractWorkspaceFilePaths } from "../state/message-formatters.js";
import { Badge } from "../ui/badge.js";
import { Button } from "../ui/button.js";

export function MemoryItemCard({
  item,
  scopeText,
  onUpdate,
  onPinAsRule,
  onDelete,
  onInspectFile,
}: {
  readonly item: MemoryItem;
  readonly scopeText: string;
  readonly onUpdate: (memoryId: string, body: DeskUpdateMemoryBody) => Promise<unknown>;
  readonly onPinAsRule: (memoryId: string) => Promise<unknown>;
  readonly onDelete: (item: MemoryItem) => Promise<void>;
  readonly onInspectFile?: ((relPath: string) => void) | undefined;
}) {
  const [isEditing, setIsEditing] = useState(false);
  const [editSummary, setEditSummary] = useState(item.summary);
  const [editDetail, setEditDetail] = useState(item.detail);

  const canPin = item.kind === "experience" && item.status === "active";
  const relatedPaths = useMemo(
    () => extractWorkspaceFilePaths(`${item.summary}\n${item.detail}`),
    [item.summary, item.detail],
  );

  return (
    <div
      data-testid={`memory-item-${item.id}`}
      data-memory-kind={item.kind}
      data-memory-status={item.status}
      data-memory-source={item.source}
      className="desk-mrp__card"
    >
      <div className="desk-mrp__badges">
        <Badge tone={item.kind === "rule" ? "blue" : "neutral"}>
          {item.kind === "rule" ? "规则" : "经验"}
        </Badge>
        <Badge tone="outline">{scopeText}</Badge>
        <Badge tone={item.source === "owner" ? "green" : "outline"}>
          {item.source === "owner" ? "手动添加" : "自动沉淀"}
        </Badge>
        {item.status === "superseded" ? <Badge tone="outline">已替换</Badge> : null}
      </div>

      {isEditing ? (
        <div className="desk-mrp__edit">
          <input
            type="text"
            maxLength={80}
            data-testid={`memory-edit-summary-${item.id}`}
            value={editSummary}
            onChange={(e) => setEditSummary(e.target.value)}
            className="desk-mrp__input"
          />
          <textarea
            rows={2}
            data-testid={`memory-edit-detail-${item.id}`}
            value={editDetail}
            onChange={(e) => setEditDetail(e.target.value)}
            className="desk-mrp__textarea"
          />
          <div className="desk-mrp__form-foot">
            <Button variant="ghost" size="xs" onClick={() => setIsEditing(false)}>
              取消
            </Button>
            <Button
              variant="primary"
              size="xs"
              data-testid={`memory-edit-save-${item.id}`}
              onClick={() => {
                const sum = editSummary.trim();
                if (!sum) return;
                void onUpdate(item.id, {
                  summary: sum,
                  detail: editDetail.trim() || sum,
                }).then(() => setIsEditing(false));
              }}
            >
              保存
            </Button>
          </div>
        </div>
      ) : (
        <>
          <p className="desk-mrp__sum">{item.summary}</p>
          {item.detail && item.detail !== item.summary ? (
            <p className="desk-mrp__det">{item.detail}</p>
          ) : null}
          {relatedPaths.length > 0 ? (
            <div className="desk-mrp__paths">
              {relatedPaths.map((relPath) => (
                <button
                  key={relPath}
                  type="button"
                  data-testid={`memory-path-${item.id}`}
                  onClick={() => onInspectFile?.(relPath)}
                  className="desk-mrp__path-chip"
                >
                  {relPath}
                </button>
              ))}
            </div>
          ) : null}
          <div className="desk-mrp__card-actions">
            {canPin ? (
              <button
                type="button"
                data-testid={`drawer-pin-memory-${item.id}`}
                onClick={() => void onPinAsRule(item.id)}
                className="desk-mrp__act desk-mrp__act--blue"
              >
                设为规则
              </button>
            ) : null}
            <button
              type="button"
              data-testid={`drawer-edit-memory-${item.id}`}
              onClick={() => {
                setEditSummary(item.summary);
                setEditDetail(item.detail);
                setIsEditing(true);
              }}
              className="desk-mrp__act"
            >
              修改
            </button>
            <button
              type="button"
              data-testid={`drawer-delete-memory-${item.id}`}
              onClick={() => void onDelete(item)}
              className="desk-mrp__act desk-mrp__act--red"
            >
              删除
            </button>
          </div>
        </>
      )}
    </div>
  );
}
