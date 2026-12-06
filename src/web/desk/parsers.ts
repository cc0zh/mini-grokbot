export function parseChecklistBlock(
  text: string,
): { isChecklist: true; label: string } | { isChecklist: false } {
  const match = /^(?:-\s*\[[ xX]\]\s*|\[[ xX]\]\s*|☐\s*|☑\s*)(.+)$/s.exec(text);
  if (!match) return { isChecklist: false };
  return { isChecklist: true, label: match[1] ?? text };
}

export function unescapePromptText(value: string): string {
  return value
    .replaceAll("&quot;", '"')
    .replaceAll("&lt;", "<")
    .replaceAll("&gt;", ">")
    .replaceAll("&amp;", "&");
}

export function readXmlAttr(attrText: string, name: string): string {
  const match = new RegExp(`${name}="([^"]*)"`).exec(attrText);
  return match?.[1] ? unescapePromptText(match[1]) : "";
}

export function parseDeskDispatch(text: string): {
  topicId: string;
  topicTitle: string;
  workerSessionId: string;
  brief: string;
  prompt: string;
} | null {
  const trimmed = text.trim();
  const match = /^<desk-dispatch\s+([^>]*)>([\s\S]*?)<\/desk-dispatch>$/.exec(trimmed);
  if (!match) return null;
  const attrs = match[1] ?? "";
  return {
    topicId: readXmlAttr(attrs, "topicId"),
    topicTitle: readXmlAttr(attrs, "topicTitle"),
    workerSessionId: readXmlAttr(attrs, "workerSessionId"),
    brief: readXmlAttr(attrs, "brief"),
    prompt: unescapePromptText((match[2] ?? "").trim()),
  };
}

export function parseDeskUpdates(text: string): {
  count: number;
  summary: string;
  items: Array<{
    kind: string;
    topicId: string;
    topicTitle: string;
    workerSessionId: string;
    pageId: string;
    pageTitle: string;
    pageVersion: string;
    content: string;
  }>;
} | null {
  const trimmed = text.trim();
  const match = /^<desk-updates\s+([^>]*)>([\s\S]*?)<\/desk-updates>$/.exec(trimmed);
  if (!match) return null;
  const attrs = match[1] ?? "";
  const body = match[2] ?? "";
  const items: Array<{
    kind: string;
    topicId: string;
    topicTitle: string;
    workerSessionId: string;
    pageId: string;
    pageTitle: string;
    pageVersion: string;
    content: string;
  }> = [];
  for (const itemMatch of body.matchAll(/<update\s+([^>]*)>([\s\S]*?)<\/update>/g)) {
    const itemAttrs = itemMatch[1] ?? "";
    const itemBody = itemMatch[2] ?? "";
    const untrusted = /<untrusted-content\b[^>]*>([\s\S]*?)<\/untrusted-content>/.exec(itemBody);
    items.push({
      kind: readXmlAttr(itemAttrs, "kind"),
      topicId: readXmlAttr(itemAttrs, "topicId"),
      topicTitle: readXmlAttr(itemAttrs, "topicTitle"),
      workerSessionId: readXmlAttr(itemAttrs, "workerSessionId"),
      pageId: readXmlAttr(itemAttrs, "pageId"),
      pageTitle: readXmlAttr(itemAttrs, "pageTitle"),
      pageVersion: readXmlAttr(itemAttrs, "pageVersion"),
      content: unescapePromptText((untrusted?.[1] ?? itemBody).trim()),
    });
  }
  const parsedCount = Number(readXmlAttr(attrs, "count"));
  return {
    count: Number.isFinite(parsedCount) && parsedCount > 0 ? parsedCount : items.length,
    summary: readXmlAttr(attrs, "summary") || `${items.length} 条后台动态`,
    items,
  };
}

export interface ParsedAnnotationFastLane {
  topicTitle: string;
  pageId: string;
  items: Array<{
    index: number;
    excerpt: string;
    note: string;
  }>;
}

/**
 * Parses internal fast-lane annotation dispatch messages so the user timeline
 * shows a clean human-readable revision card without exposing UUIDs or prompt scaffolding.
 */
export function parseAnnotationFastLane(text: string): ParsedAnnotationFastLane | null {
  const trimmed = text.trim();
  const headerMatch =
    /^请向主题「([^」]+)」的\s*Worker\s*派发原地修订任务（page_id=([^，）]+)[^）]*）：/.exec(
      trimmed,
    );
  if (!headerMatch) return null;

  const topicTitle = headerMatch[1]?.trim() ?? "";
  const pageId = headerMatch[2]?.trim() ?? "";
  const items: ParsedAnnotationFastLane["items"] = [];
  const lineRegex =
    /^(\d+)\.\s*区块\s+blockId="[^"]+"\s*（摘录：「([^」]*)」）\s*->\s*批注：([\s\S]+)$/;

  for (const rawLine of trimmed.split(/\r?\n/).slice(1)) {
    const lineMatch = lineRegex.exec(rawLine.trim());
    if (!lineMatch) continue;
    items.push({
      index: Number(lineMatch[1]),
      excerpt: (lineMatch[2] ?? "").trim(),
      note: (lineMatch[3] ?? "").trim(),
    });
  }

  if (items.length === 0) return null;
  return { topicTitle, pageId, items };
}
