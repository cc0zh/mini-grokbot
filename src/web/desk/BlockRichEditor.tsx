import { EditorContent, useEditor } from "@tiptap/react";
import StarterKit from "@tiptap/starter-kit";
import { Bold, Check, Code, Italic, List } from "lucide-react";
import { useEffect } from "react";

function markdownToInitialHtml(text: string): string {
  const escapeHtml = (str: string) =>
    str.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");

  const lines = text.split(/\r?\n/);
  const htmlParts: string[] = [];
  let inList = false;

  const closeList = () => {
    if (inList) {
      htmlParts.push("</ul>");
      inList = false;
    }
  };

  const inlineFormat = (raw: string) =>
    escapeHtml(raw)
      .replace(/\*\*(.+?)\*\*/g, "<strong>$1</strong>")
      .replace(/\*(.+?)\*/g, "<em>$1</em>")
      .replace(/`([^`]+)`/g, "<code>$1</code>");

  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) {
      closeList();
      continue;
    }
    const hMatch = /^(#{1,3})\s+(.+)$/.exec(trimmed);
    if (hMatch) {
      closeList();
      const level = hMatch[1]?.length ?? 2;
      htmlParts.push(`<h${level}>${inlineFormat(hMatch[2] ?? "")}</h${level}>`);
      continue;
    }
    const liMatch = /^[-*]\s+(.+)$/.exec(trimmed);
    if (liMatch && !/^\[[ xX]\]\s+/.test(liMatch[1] ?? "")) {
      if (!inList) {
        htmlParts.push("<ul>");
        inList = true;
      }
      htmlParts.push(`<li><p>${inlineFormat(liMatch[1] ?? "")}</p></li>`);
      continue;
    }
    closeList();
    htmlParts.push(`<p>${inlineFormat(line)}</p>`);
  }
  closeList();
  return htmlParts.join("") || "<p></p>";
}

interface PmJsonNode {
  type?: string;
  text?: string;
  attrs?: Record<string, unknown>;
  marks?: Array<{ type: string }>;
  content?: PmJsonNode[];
}

function serializeProseMirrorToMarkdown(editor: NonNullable<ReturnType<typeof useEditor>>): string {
  const doc = editor.getJSON() as PmJsonNode;
  const blocks: string[] = [];

  const renderInline = (
    nodes?: Array<{ type?: string; text?: string; marks?: Array<{ type: string }> }>,
  ): string => {
    if (!nodes) return "";
    return nodes
      .map((node) => {
        if (node.type === "hardBreak") return "\n";
        let out = node.text ?? "";
        for (const mark of node.marks ?? []) {
          if (mark.type === "bold") out = `**${out}**`;
          else if (mark.type === "italic") out = `*${out}*`;
          else if (mark.type === "code") out = `\`${out}\``;
        }
        return out;
      })
      .join("");
  };

  for (const node of doc.content ?? []) {
    if (node.type === "heading") {
      const level = typeof node.attrs?.level === "number" ? node.attrs.level : 2;
      blocks.push(`${"#".repeat(level)} ${renderInline(node.content as never)}`);
    } else if (node.type === "bulletList") {
      const items = (node.content ?? []).map((li) => {
        const firstP = li.content?.[0];
        return `- ${renderInline(firstP?.content as never)}`;
      });
      blocks.push(items.join("\n"));
    } else if (node.type === "orderedList") {
      const items = (node.content ?? []).map((li, idx) => {
        const firstP = li.content?.[0];
        return `${idx + 1}. ${renderInline(firstP?.content as never)}`;
      });
      blocks.push(items.join("\n"));
    } else if (node.type === "codeBlock") {
      const code = (node.content ?? []).map((n) => n.text ?? "").join("");
      blocks.push(`\`\`\`\n${code}\n\`\`\``);
    } else if (node.type === "blockquote") {
      const text = (node.content ?? [])
        .map((p) => `> ${renderInline(p.content as never)}`)
        .join("\n");
      blocks.push(text);
    } else {
      blocks.push(renderInline(node.content as never));
    }
  }

  return blocks.join("\n").trim();
}

/**
 * Single-block TipTap (ProseMirror) WYSIWYG editor bound 1:1 to a Living Page blockId.
 * Preserves deterministic blockId + expectedBlockVersion optimistic locking and native CJK IME.
 */
export function BlockRichEditor({
  blockId,
  initialText,
  saving,
  onSave,
  onCancel,
}: {
  blockId: string;
  initialText: string;
  saving: boolean;
  onSave: (nextMarkdown: string) => void;
  onCancel: () => void;
}) {
  const editor = useEditor({
    extensions: [StarterKit],
    content: markdownToInitialHtml(initialText),
    autofocus: "end",
    editorProps: {
      attributes: {
        "data-testid": `block-edit-input-${blockId}`,
        class: "min-h-[3.5rem] px-3.5 py-2.5 focus:outline-none",
      },
      handleKeyDown: (_view, event) => {
        if ((event.metaKey || event.ctrlKey) && event.key === "Enter") {
          event.preventDefault();
          if (editor) {
            const md = serializeProseMirrorToMarkdown(editor);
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
    const md = serializeProseMirrorToMarkdown(editor);
    if (md) onSave(md);
  };

  return (
    <div className="tiptap-block-editor overflow-hidden rounded-xl border border-primary/40 bg-background shadow-sm ring-2 ring-primary/12">
      {/* Subtle WYSIWYG Formatting Toolbar */}
      <div className="flex items-center justify-between gap-2 border-b border-border/80 bg-secondary/45 px-2.5 py-1.5">
        <div className="flex items-center gap-0.5">
          <button
            type="button"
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
