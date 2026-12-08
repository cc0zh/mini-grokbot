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
