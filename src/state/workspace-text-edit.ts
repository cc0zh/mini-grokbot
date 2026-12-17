import type {
  EditProjectFileInput,
  ProjectFileEditHunk,
} from "../contracts/workspace-edit-types.js";

const MAX_WORKSPACE_FILE_EDITS = 24;

export type WorkspaceEditFailureReason = "old_text_not_found" | "old_text_not_unique";
export type WorkspaceFileEditOptions = Omit<EditProjectFileInput, "path">;

export type AtomicWorkspaceEditOutcome =
  | {
      readonly ok: true;
      readonly finalContent: string;
      readonly replacements: number;
      readonly appliedEdits: number;
      readonly diffPreview: string;
    }
  | {
      readonly ok: false;
      readonly code: "invalid_edit" | "not_found" | "ambiguous_match";
      readonly reason?: WorkspaceEditFailureReason;
      readonly failedEditIndex?: number;
      readonly matchCount?: number;
      readonly message: string;
    };

function escapeRegExpLiteral(raw: string): string {
  return raw.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function normalizeWorkspaceEditHunks(
  input: WorkspaceFileEditOptions,
):
  | { readonly ok: true; readonly hunks: readonly ProjectFileEditHunk[] }
  | { readonly ok: false; readonly failedEditIndex?: number; readonly message: string } {
  const hasSingle =
    input.oldText !== undefined || input.newText !== undefined || input.replaceAll !== undefined;
  const hasEdits = input.edits !== undefined;
  if (hasSingle && hasEdits) {
    return {
      ok: false,
      message: "Provide either oldText/newText or edits[], not both.",
    };
  }
  if (hasEdits) {
    const list = input.edits ?? [];
    if (!Array.isArray(list) || list.length === 0 || list.length > MAX_WORKSPACE_FILE_EDITS) {
      return {
        ok: false,
        message: `edits[] must contain between 1 and ${MAX_WORKSPACE_FILE_EDITS} edit blocks.`,
      };
    }
    for (let i = 0; i < list.length; i += 1) {
      const hunk = list[i];
      if (!hunk?.oldText || typeof hunk.newText !== "string") {
        return {
          ok: false,
          failedEditIndex: i,
          message: `Edit #${i}: oldText must be non-empty and newText must be a string.`,
        };
      }
    }
    return { ok: true, hunks: list };
  }
  if (!input.oldText || typeof input.newText !== "string") {
    return { ok: false, failedEditIndex: 0, message: "oldText must be non-empty." };
  }
  return {
    ok: true,
    hunks: [
      {
        oldText: input.oldText,
        newText: input.newText,
        ...(input.replaceAll !== undefined ? { replaceAll: input.replaceAll } : {}),
      },
    ],
  };
}

function findExactMatchSpans(
  working: string,
  normOld: string,
): Array<{ readonly start: number; readonly end: number }> {
  const spans: Array<{ readonly start: number; readonly end: number }> = [];
  let cursor = 0;
  while (true) {
    const idx = working.indexOf(normOld, cursor);
    if (idx === -1) break;
    spans.push({ start: idx, end: idx + normOld.length });
    cursor = idx + normOld.length;
  }
  return spans;
}

function buildLosslessTrailingWsRegex(normOld: string): RegExp | null {
  if (normOld.trim().length === 0) return null;
  const oldLines = normOld.split("\n");
  const strippedLines = oldLines.map((line) => line.replace(/[ \t]+$/g, ""));
  const lastIdx = oldLines.length - 1;
  const parts: string[] = [];
  for (let i = 0; i < lastIdx; i += 1) {
    parts.push(`${escapeRegExpLiteral(strippedLines[i] ?? "")}[ \\t]*\\n`);
  }
  const lastRaw = oldLines[lastIdx] ?? "";
  const lastStripped = strippedLines[lastIdx] ?? "";
  if (lastRaw.length > 0) {
    const escapedLast = escapeRegExpLiteral(lastStripped);
    const tailAnchor = lastRaw !== lastStripped ? "[ \\t]*(?=\\n|$)" : "(?:[ \\t]+(?=\\n|$))?";
    parts.push(`${escapedLast}${tailAnchor}`);
  }
  return new RegExp(parts.join(""), "g");
}

function findHunkMatchSpans(
  working: string,
  normOld: string,
): Array<{ readonly start: number; readonly end: number }> {
  const exact = findExactMatchSpans(working, normOld);
  if (exact.length > 0) return exact;
  const fallbackRe = buildLosslessTrailingWsRegex(normOld);
  if (!fallbackRe) return [];
  const spans: Array<{ readonly start: number; readonly end: number }> = [];
  for (const match of working.matchAll(fallbackRe)) {
    const matched = match[0] ?? "";
    if (matched.length === 0 || match.index === undefined) continue;
    spans.push({ start: match.index, end: match.index + matched.length });
  }
  return spans;
}

function applySpansReplacement(
  working: string,
  spans: ReadonlyArray<{ readonly start: number; readonly end: number }>,
  normNew: string,
): string {
  let out = "";
  let cursor = 0;
  for (const span of spans) {
    out += working.slice(cursor, span.start) + normNew;
    cursor = span.end;
  }
  return out + working.slice(cursor);
}

export function applyAtomicWorkspaceEdits(
  rawText: string,
  input: WorkspaceFileEditOptions,
): AtomicWorkspaceEditOutcome {
  const parsedHunks = normalizeWorkspaceEditHunks(input);
  if (!parsedHunks.ok) {
    return {
      ok: false,
      code: "invalid_edit",
      ...(parsedHunks.failedEditIndex !== undefined
        ? { failedEditIndex: parsedHunks.failedEditIndex }
        : {}),
      message: parsedHunks.message,
    };
  }

  const hasBom = rawText.startsWith("\uFEFF");
  const rawBody = hasBom ? rawText.slice(1) : rawText;
  const eol = rawBody.includes("\r\n") ? "\r\n" : "\n";
  let working = rawBody.replace(/\r\n/g, "\n");
  let totalReplacements = 0;
  const diffSections: string[] = [];

  for (let i = 0; i < parsedHunks.hunks.length; i += 1) {
    const hunk = parsedHunks.hunks[i] as ProjectFileEditHunk;
    const rawOld =
      hasBom && hunk.oldText.startsWith("\uFEFF") ? hunk.oldText.slice(1) : hunk.oldText;
    const normOld = rawOld.replace(/\r\n/g, "\n");
    const normNew = hunk.newText.replace(/\r\n/g, "\n");
    const spans = findHunkMatchSpans(working, normOld);
    const matchCount = spans.length;
    if (matchCount === 0) {
      return {
        ok: false,
        code: "not_found",
        reason: "old_text_not_found",
        failedEditIndex: i,
        matchCount: 0,
        message: `Edit #${i} oldText not found in file; zero changes were written.`,
      };
    }
    if (matchCount > 1 && hunk.replaceAll !== true) {
      return {
        ok: false,
        code: "ambiguous_match",
        reason: "old_text_not_unique",
        failedEditIndex: i,
        matchCount,
        message: `Edit #${i} oldText matched ${matchCount} locations; include more context or set replaceAll: true.`,
      };
    }
    const targetSpans = hunk.replaceAll ? spans : spans.slice(0, 1);
    working = applySpansReplacement(working, targetSpans, normNew);
    totalReplacements += targetSpans.length;
    diffSections.push(
      [
        ...normOld.split("\n").map((l) => `- ${l}`),
        ...normNew.split("\n").map((l) => `+ ${l}`),
      ].join("\n"),
    );
  }

  const restoredBody = eol === "\r\n" ? working.replace(/\n/g, "\r\n") : working;
  const finalContent = hasBom ? `\uFEFF${restoredBody}` : restoredBody;
  const diffLines = diffSections.join("\n@@\n");
  const diffPreview = diffLines.length > 600 ? `${diffLines.slice(0, 599)}…` : diffLines;
  return {
    ok: true,
    finalContent,
    replacements: totalReplacements,
    appliedEdits: parsedHunks.hunks.length,
    diffPreview,
  };
}
