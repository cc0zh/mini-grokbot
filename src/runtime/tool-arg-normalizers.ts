function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function safeParseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

export function normalizeWritePageArgs(raw: unknown): unknown {
  const decoded = typeof raw === "string" ? safeParseJson(raw) : raw;
  if (!isPlainRecord(decoded)) return decoded;

  const rec: Record<string, unknown> = { ...decoded };
  if (rec.topicId === undefined && typeof rec.topic_id === "string") {
    rec.topicId = rec.topic_id;
  }
  delete rec.topic_id;
  if (rec.pageId === undefined && typeof rec.page_id === "string") {
    rec.pageId = rec.page_id;
  }
  delete rec.page_id;

  if (typeof rec.change === "string") {
    const parsedChange = safeParseJson(rec.change);
    if (isPlainRecord(parsedChange)) {
      rec.change = parsedChange;
    }
  }

  if (rec.change === undefined && typeof rec.operation === "string") {
    const flatKeys = [
      "operation",
      "blocks",
      "expectedVersion",
      "expected_version",
      "blockId",
      "block_id",
      "afterBlockId",
      "after_block_id",
      "text",
    ] as const;
    const builtChange: Record<string, unknown> = {};
    for (const key of flatKeys) {
      if (rec[key] !== undefined) {
        builtChange[key] = rec[key];
        delete rec[key];
      }
    }
    rec.change = builtChange;
  }

  if (isPlainRecord(rec.change)) {
    const change: Record<string, unknown> = { ...rec.change };
    if (change.expectedVersion === undefined && change.expected_version !== undefined) {
      change.expectedVersion = change.expected_version;
    }
    delete change.expected_version;
    if (change.blockId === undefined && typeof change.block_id === "string") {
      change.blockId = change.block_id;
    }
    delete change.block_id;
    if (change.afterBlockId === undefined && change.after_block_id !== undefined) {
      change.afterBlockId = change.after_block_id;
    }
    delete change.after_block_id;

    if (typeof change.blocks === "string" && change.blocks.trim().length > 0) {
      change.blocks = [change.blocks];
    } else if (Array.isArray(change.blocks)) {
      change.blocks = change.blocks.map((item) =>
        isPlainRecord(item) && typeof item.text === "string" ? item.text : item,
      );
    }

    if (typeof change.expectedVersion === "string" && /^\d+$/.test(change.expectedVersion.trim())) {
      change.expectedVersion = Number.parseInt(change.expectedVersion.trim(), 10);
    }
    rec.change = change;
  }

  return rec;
}

export function normalizeRequestUserDecisionArgs(raw: unknown): unknown {
  const decoded = typeof raw === "string" ? safeParseJson(raw) : raw;
  if (!isPlainRecord(decoded)) return decoded;

  const out: Record<string, unknown> = {};
  const qCandidate =
    typeof decoded.question === "string"
      ? decoded.question
      : typeof decoded.needs_user_input === "string"
        ? decoded.needs_user_input
        : typeof decoded.prompt === "string"
          ? decoded.prompt
          : undefined;
  if (qCandidate !== undefined) {
    out.question = qCandidate.trim().slice(0, 300);
  }
  if (typeof decoded.options === "string" && decoded.options.trim().length > 0) {
    out.options = decoded.options
      .split(/\r?\n/)
      .map((item) => item.trim())
      .filter(Boolean)
      .slice(0, 4)
      .map((item) => item.slice(0, 120));
  } else if (Array.isArray(decoded.options)) {
    out.options = decoded.options
      .filter((item): item is string => typeof item === "string" && item.trim().length > 0)
      .slice(0, 4)
      .map((item) => item.trim().slice(0, 120));
  }
  if (typeof decoded.summary === "string" && decoded.summary.trim().length > 0) {
    out.summary = decoded.summary.trim().slice(0, 300);
  }
  return out;
}
