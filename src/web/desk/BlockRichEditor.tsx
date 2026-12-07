import { EditorContent, useEditor } from "@tiptap/react";
import StarterKit from "@tiptap/starter-kit";
import { Bold, Check, CheckSquare, Code, Heading2, Italic, List, Quote } from "lucide-react";
import { useEffect, useState } from "react";
import type { DeskPageSummary } from "../../contracts/index.js";
import {
  markdownToInitialHtml,
  type PmJsonNode,
  serializePmJsonToMarkdown,
} from "./rich-markdown.js";

/**
 * Single-block TipTap (ProseMirror) WYSIWYG editor bound 1:1 to a Living Page blockId.
 * Preserves deterministic blockId + expectedBlockVersion optimistic locking and native CJK IME.
 */
export function BlockRichEditor({
  blockId,
  initialText,
  siblingPages = [],
  saving,
  onSave,
  onCancel,
}: {
  blockId: string;
  initialText: string;
  siblingPages?: DeskPageSummary[];
  saving: boolean;
  onSave: (nextMarkdown: string) => void;
  onCancel: () => void;
}) {
  const [, setTxTick] = useState(0);
  const editor = useEditor({
    extensions: [StarterKit],
    content: markdownToInitialHtml(initialText),
    autofocus: "end",
    onTransaction: () => setTxTick((t) => t + 1),
    editorProps: {
      attributes: {
        "data-testid": `block-edit-input-${blockId}`,
        class: "min-h-[3.5rem] px-3.5 py-2.5 focus:outline-none",
      },
      handleKeyDown: (_view, event) => {
        if ((event.metaKey || event.ctrlKey) && event.key === "Enter") {
          event.preventDefault();
          if (editor) {
            const md = serializePmJsonToMarkdown(editor.getJSON() as PmJsonNode);
            if (md) onSave(md);
          }
          return true;
        }
        if (event.key === "Escape") {
          event.preventDefault();
          onCancel();
          return true;
        }
        return false;
      },
    },
  });

  useEffect(() => {
    return () => {
      editor?.destroy();
    };
  }, [editor]);

  const handleSave = () => {
    if (!editor || saving) return;
    const md = serializePmJsonToMarkdown(editor.getJSON() as PmJsonNode);
    if (md) onSave(md);
  };

  const toggleChecklistPrefix = () => {
    if (!editor) return;
    const current = serializePmJsonToMarkdown(editor.getJSON() as PmJsonNode);
    const next = /^(?:-\s*\[[ xX]\]\s*|\[[ xX]\]\s*)/.test(current)
      ? current.replace(/^(?:-\s*\[[ xX]\]\s*|\[[ xX]\]\s*)/, "")
      : `- [ ] ${current || "待办事项"}`;
    editor.commands.setContent(markdownToInitialHtml(next));
  };

  return (
    <div className="tiptap-block-editor overflow-hidden rounded-xl border border-primary/40 bg-background shadow-sm ring-2 ring-primary/12">
      {/* Subtle WYSIWYG Formatting Toolbar */}
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border/80 bg-secondary/45 px-2.5 py-1.5">
        <div className="flex flex-wrap items-center gap-0.5">
          <button
            type="button"
            data-testid="fmt-h2"
            title="二级标题 H2"
            onMouseDown={(e) => {
              e.preventDefault();
              editor?.chain().focus().toggleHeading({ level: 2 }).run();
            }}
            className={`apple-press grid size-6 place-items-center rounded-md ${
              editor?.isActive("heading", { level: 2 })
                ? "bg-primary/15 text-primary"
                : "text-muted-foreground hover:bg-background hover:text-foreground"
            }`}
          >
            <Heading2 size={12} />
          </button>
          <button
            type="button"
            data-testid="fmt-bold"
            title="加粗 (⌘B)"
            onMouseDown={(e) => {
              e.preventDefault();
              editor?.chain().focus().toggleBold().run();
            }}
            className={`apple-press grid size-6 place-items-center rounded-md ${
              editor?.isActive("bold")
                ? "bg-primary/15 text-primary"
                : "text-muted-foreground hover:bg-background hover:text-foreground"
            }`}
          >
            <Bold size={12} />
          </button>
          <button
            type="button"
            data-testid="fmt-italic"
            title="斜体 (⌘I)"
            onMouseDown={(e) => {
              e.preventDefault();
              editor?.chain().focus().toggleItalic().run();
            }}
            className={`apple-press grid size-6 place-items-center rounded-md ${
              editor?.isActive("italic")
                ? "bg-primary/15 text-primary"
                : "text-muted-foreground hover:bg-background hover:text-foreground"
            }`}
          >
            <Italic size={12} />
          </button>
          <button
            type="button"
            data-testid="fmt-code"
            title="行内代码"
            onMouseDown={(e) => {
              e.preventDefault();
              editor?.chain().focus().toggleCode().run();
            }}
            className={`apple-press grid size-6 place-items-center rounded-md ${
              editor?.isActive("code")
                ? "bg-primary/15 text-primary"
                : "text-muted-foreground hover:bg-background hover:text-foreground"
            }`}
          >
            <Code size={12} />
          </button>
          <button
            type="button"
            data-testid="fmt-bullet"
            title="无序列表"
            onMouseDown={(e) => {
              e.preventDefault();
              editor?.chain().focus().toggleBulletList().run();
            }}
            className={`apple-press grid size-6 place-items-center rounded-md ${
              editor?.isActive("bulletList")
                ? "bg-primary/15 text-primary"
                : "text-muted-foreground hover:bg-background hover:text-foreground"
            }`}
          >
            <List size={12} />
          </button>
          <button
            type="button"
            data-testid="fmt-checklist"
            title="切换任务清单"
            onMouseDown={(e) => {
              e.preventDefault();
              toggleChecklistPrefix();
            }}
            className="apple-press grid size-6 place-items-center rounded-md text-muted-foreground hover:bg-background hover:text-foreground"
          >
            <CheckSquare size={12} />
          </button>
          <button
            type="button"
            data-testid="fmt-quote"
            title="引用块"
            onMouseDown={(e) => {
              e.preventDefault();
              editor?.chain().focus().toggleBlockquote().run();
            }}
            className={`apple-press grid size-6 place-items-center rounded-md ${
              editor?.isActive("blockquote")
                ? "bg-primary/15 text-primary"
                : "text-muted-foreground hover:bg-background hover:text-foreground"
            }`}
          >
            <Quote size={12} />
          </button>
          {siblingPages.length > 0 ? (
            <select
              data-testid="insert-page-ref-select"
              defaultValue=""
              onChange={(e) => {
                const targetId = e.target.value;
                if (!targetId || !editor) return;
                const found = siblingPages.find((p) => p.id === targetId);
                if (found) {
                  editor.chain().focus().insertContent(` [[${found.id}|${found.title}]] `).run();
                }
                e.target.value = "";
              }}
              className="ml-1 rounded-md border border-border bg-background px-1.5 py-0.5 text-[11px] text-muted-foreground focus:border-primary focus:outline-none"
            >
              <option value="">插入页引用…</option>
              {siblingPages.map((sibling) => (
                <option key={sibling.id} value={sibling.id}>
                  {sibling.title}
                </option>
              ))}
            </select>
          ) : null}
        </div>
        <span className="text-[11px] text-faint-foreground">⌘Enter 保存 · Esc 取消</span>
      </div>

      <EditorContent editor={editor} />

      <div className="flex items-center justify-end gap-2 border-t border-border/60 bg-secondary/25 px-3 py-1.5">
        <button
          type="button"
          onClick={onCancel}
          className="apple-press rounded-lg px-2.5 py-1 text-caption text-muted-foreground hover:bg-secondary hover:text-foreground"
        >
          取消
        </button>
        <button
          type="button"
          data-testid={`save-block-edit-${blockId}`}
          disabled={saving}
          onClick={handleSave}
          className="apple-press inline-flex items-center gap-1 rounded-lg bg-primary px-3 py-1 text-caption font-medium text-primary-foreground hover:bg-primary-hover disabled:opacity-60"
        >
          <Check size={12} />
          <span>保存</span>
        </button>
      </div>
    </div>
  );
}
