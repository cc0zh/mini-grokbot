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
    checkpointId?: string;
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
    checkpointId?: string;
    content: string;
  }> = [];
  for (const itemMatch of body.matchAll(/<update\s+([^>]*)>([\s\S]*?)<\/update>/g)) {
    const itemAttrs = itemMatch[1] ?? "";
    const itemBody = itemMatch[2] ?? "";
    const untrusted = /<untrusted-content\b[^>]*>([\s\S]*?)<\/untrusted-content>/.exec(itemBody);
    const checkpointId = readXmlAttr(itemAttrs, "checkpointId");
    items.push({
      kind: readXmlAttr(itemAttrs, "kind"),
      topicId: readXmlAttr(itemAttrs, "topicId"),
      topicTitle: readXmlAttr(itemAttrs, "topicTitle"),
      workerSessionId: readXmlAttr(itemAttrs, "workerSessionId"),
      ...(checkpointId ? { checkpointId } : {}),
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
