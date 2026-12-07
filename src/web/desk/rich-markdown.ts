export interface PmJsonNode {
  type?: string;
  text?: string;
  attrs?: Record<string, unknown>;
  marks?: Array<{ type: string }>;
  content?: PmJsonNode[];
}

function escapeHtml(str: string): string {
  return str.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
}

function inlineFormat(raw: string): string {
  const escaped = escapeHtml(raw);
  const codeSpans: string[] = [];
  const withPlaceholders = escaped.replace(/`([^`]+)`/g, (_full, code: string) => {
    const token = `@@MCODE${codeSpans.length}@@`;
    codeSpans.push(`<code>${code}</code>`);
    return token;
  });
  const formatted = withPlaceholders
    .replace(/\*\*(.+?)\*\*/g, "<strong>$1</strong>")
    .replace(/(^|[^*])\*([^*]+)\*/g, "$1<em>$2</em>");
  return formatted.replace(/@@MCODE(\d+)@@/g, (_full, idxText: string) => {
    const idx = Number.parseInt(idxText, 10);
    return codeSpans[idx] ?? "";
  });
}

export function markdownToInitialHtml(text: string): string {
  const lines = text.split(/\r?\n/);
  const htmlParts: string[] = [];
  let inList = false;
  let quoteLines: string[] = [];

  const closeList = () => {
    if (inList) {
      htmlParts.push("</ul>");
      inList = false;
    }
  };

  const closeQuote = () => {
    if (quoteLines.length > 0) {
      htmlParts.push(
        `<blockquote>${quoteLines.map((q) => `<p>${inlineFormat(q)}</p>`).join("")}</blockquote>`,
      );
      quoteLines = [];
    }
  };

  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) {
      closeList();
      closeQuote();
      continue;
    }
    const quoteMatch = /^>\s?(.*)$/.exec(trimmed);
    if (quoteMatch) {
      closeList();
      quoteLines.push(quoteMatch[1] ?? "");
      continue;
    }
    closeQuote();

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
  closeQuote();
  return htmlParts.join("") || "<p></p>";
}

export function serializePmJsonToMarkdown(doc: PmJsonNode): string {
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

const PAGE_REF_PATTERN = /\[\[([^\]|\n]+?)(?:\|([^\]\n]+?))?\]\]/g;

export function linkifyPageRefsForMarkdown(text: string): string {
  const parts = text.split(/(`+[^`]*`+)/g);
  return parts
    .map((part, index) => {
      if (index % 2 === 1) return part;
      return part.replace(PAGE_REF_PATTERN, (_full, rawId: string, rawLabel?: string) => {
        const pageId = rawId.trim();
        const label = (rawLabel ?? rawId).trim();
        return `[${label}](#page-ref=${encodeURIComponent(pageId)})`;
      });
    })
    .join("");
}

export function extractPageRefIds(text: string): string[] {
  const found: string[] = [];
  for (const match of text.matchAll(PAGE_REF_PATTERN)) {
    const pageId = match[1]?.trim();
    if (pageId && !found.includes(pageId)) found.push(pageId);
  }
  return found;
}
