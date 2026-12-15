export const TOOL_OUTPUT_MAX_LINES = 2_000;
export const TOOL_OUTPUT_MAX_BYTES = 51_200;
export const TOOL_OUTPUT_SPILL_MAX_BYTES = 2 * 1024 * 1024;
export const TOOL_OUTPUT_SPILL_REL_DIR = ".mgb-tmp/tool-outputs";

const utf8Encoder = new TextEncoder();
const utf8ByteLength = (text: string): number => utf8Encoder.encode(text).length;

function sliceUtf8PrefixByCodePoints(text: string, maxBytes: number): string {
  if (maxBytes <= 0 || text.length === 0) return "";
  if (utf8ByteLength(text) <= maxBytes) return text;
  let lo = 0;
  let hi = text.length;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if (utf8ByteLength(text.slice(0, mid)) <= maxBytes) {
      lo = mid;
    } else {
      hi = mid - 1;
    }
  }
  let end = lo;
  if (end > 0 && end < text.length) {
    const prev = text.charCodeAt(end - 1);
    const next = text.charCodeAt(end);
    if (prev >= 0xd800 && prev <= 0xdbff && next >= 0xdc00 && next <= 0xdfff) {
      end -= 1;
    }
  }
  return text.slice(0, end);
}

function sliceUtf8SuffixByCodePoints(text: string, maxBytes: number): string {
  if (maxBytes <= 0 || text.length === 0) return "";
  if (utf8ByteLength(text) <= maxBytes) return text;
  let lo = 0;
  let hi = text.length;
  while (lo < hi) {
    const mid = Math.floor((lo + hi) / 2);
    if (utf8ByteLength(text.slice(mid)) <= maxBytes) {
      hi = mid;
    } else {
      lo = mid + 1;
    }
  }
  let start = lo;
  if (start > 0 && start < text.length) {
    const prev = text.charCodeAt(start - 1);
    const cur = text.charCodeAt(start);
    if (prev >= 0xd800 && prev <= 0xdbff && cur >= 0xdc00 && cur <= 0xdfff) {
      start += 1;
    }
  }
  return text.slice(start);
}

function countNormalizedLines(normalizedText: string): number {
  if (normalizedText.length === 0) return 0;
  return normalizedText.split("\n").length;
}

function formatTruncationFooter(
  totalLines: number,
  totalBytes: number,
  spillRelPath?: string,
  options?: {
    readonly captureTruncated?: boolean;
    readonly spillFailed?: boolean;
  },
): string {
  const captureTruncated = options?.captureTruncated === true;
  const spillFailed = options?.spillFailed === true;
  let pathHint = "";
  if (spillRelPath) {
    const inspectHint = `use read_project_file(path="${spillRelPath}", offset=1, limit=200) or grep_project_files(pattern="...", path="${spillRelPath}") to inspect`;
    pathHint = captureTruncated
      ? `; output incomplete (2 MiB capture limit reached); captured output saved to ${spillRelPath} — ${inspectHint}`
      : `; full output saved to ${spillRelPath} — ${inspectHint}`;
  } else if (spillFailed) {
    pathHint = captureTruncated
      ? "; output incomplete (2 MiB capture limit reached; spill to disk failed)"
      : "; output incomplete (spill to disk failed)";
  } else if (captureTruncated) {
    pathHint = "; output incomplete (2 MiB capture limit reached)";
  }
  return `\n...[truncated: ${totalLines} lines, ${totalBytes}B${pathHint}]`;
}

function takeHeadLines(lines: readonly string[], maxLines: number, maxBytes: number): string {
  if (maxLines <= 0 || maxBytes <= 0 || lines.length === 0) return "";
  const picked: string[] = [];
  let usedBytes = 0;
  for (let i = 0; i < lines.length && picked.length < maxLines; i += 1) {
    const line = lines[i] ?? "";
    const addBytes = utf8ByteLength(line) + (picked.length > 0 ? 1 : 0);
    if (usedBytes + addBytes > maxBytes) {
      if (picked.length === 0) {
        return sliceUtf8PrefixByCodePoints(line, maxBytes);
      }
      break;
    }
    picked.push(line);
    usedBytes += addBytes;
  }
  return picked.join("\n");
}

function takeTailLines(lines: readonly string[], maxLines: number, maxBytes: number): string {
  if (maxLines <= 0 || maxBytes <= 0 || lines.length === 0) return "";
  const pickedReversed: string[] = [];
  let usedBytes = 0;
  for (let i = lines.length - 1; i >= 0 && pickedReversed.length < maxLines; i -= 1) {
    const line = lines[i] ?? "";
    const addBytes = utf8ByteLength(line) + (pickedReversed.length > 0 ? 1 : 0);
    if (usedBytes + addBytes > maxBytes) {
      if (pickedReversed.length === 0) {
        return sliceUtf8SuffixByCodePoints(line, maxBytes);
      }
      break;
    }
    pickedReversed.push(line);
    usedBytes += addBytes;
  }
  return pickedReversed.reverse().join("\n");
}

export function truncateToolOutputText(
  text: string,
  options: {
    readonly mode: "head" | "head_tail";
    readonly maxLines?: number;
    readonly maxBytes?: number;
    readonly spillRelPath?: string;
    readonly captureTruncated?: boolean;
    readonly spillFailed?: boolean;
  },
): {
  readonly text: string;
  readonly truncated: boolean;
  readonly totalLines: number;
  readonly totalBytes: number;
} {
  const maxLines = Math.max(10, Math.trunc(options.maxLines ?? TOOL_OUTPUT_MAX_LINES));
  const maxBytes = Math.max(512, Math.trunc(options.maxBytes ?? TOOL_OUTPUT_MAX_BYTES));
  const totalBytes = utf8ByteLength(text);
  const normalized = text.replace(/\r\n/g, "\n");
  const totalLines = countNormalizedLines(normalized);

  if (totalLines <= maxLines && totalBytes <= maxBytes && !options.captureTruncated) {
    return { text, truncated: false, totalLines, totalBytes };
  }

  const footer = formatTruncationFooter(totalLines, totalBytes, options.spillRelPath, {
    ...(options.captureTruncated ? { captureTruncated: true } : {}),
    ...(options.spillFailed ? { spillFailed: true } : {}),
  });
  const footerBytes = utf8ByteLength(footer);
  const bodyMaxBytes = Math.max(128, maxBytes - footerBytes);
  const bodyMaxLines = Math.max(2, maxLines - 1);
  const lines = normalized.split("\n");

  if (options.mode === "head") {
    const head = takeHeadLines(lines, bodyMaxLines, bodyMaxBytes);
    return {
      text: `${head}${footer}`,
      truncated: true,
      totalLines,
      totalBytes,
    };
  }

  const sep = "\n...[omitted middle]...\n";
  const sepBytes = utf8ByteLength(sep);
  const halfBytes = Math.max(64, Math.floor((bodyMaxBytes - sepBytes) / 2));
  const halfLines = Math.max(1, Math.floor((bodyMaxLines - 1) / 2));
  const head = takeHeadLines(lines, halfLines, halfBytes);
  const tail = takeTailLines(
    lines,
    Math.max(1, bodyMaxLines - 1 - halfLines),
    bodyMaxBytes - sepBytes - utf8ByteLength(head),
  );
  return {
    text: `${head}${sep}${tail}${footer}`,
    truncated: true,
    totalLines,
    totalBytes,
  };
}
