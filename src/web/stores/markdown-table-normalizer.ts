const FENCE_OPEN_RE = /^[ \t]{0,3}(`{3,}|~{3,})/;
const TABLE_SEP_LINE_RE =
  /^[ \t]*(?:>[ \t]*)*\|?(?:[ \t]*:?-{3,}:?[ \t]*\|)+[ \t]*(?::?-{3,}:?[ \t]*)?$/;
const SINGLE_COL_TABLE_SEP_RE = /^[ \t]*(?:>[ \t]*)*\|[ \t]*:?-{3,}:?[ \t]*\|[ \t]*$/;

function isTableSeparatorLine(line: string): boolean {
  return line.includes("|") && (TABLE_SEP_LINE_RE.test(line) || SINGLE_COL_TABLE_SEP_RE.test(line));
}

function findInlineCodeClose(line: string, ticks: string, contentStart: number): number {
  const tickCount = ticks.length;
  let searchPos = contentStart;
  while (searchPos < line.length) {
    const idx = line.indexOf(ticks, searchPos);
    if (idx < 0) return -1;
    const prevIsTick = idx > contentStart && line[idx - 1] === "`";
    const nextIsTick = line[idx + tickCount] === "`";
    if (!prevIsTick && !nextIsTick) return idx;
    searchPos = idx + 1;
  }
  return -1;
}

function escapePipesInInlineCode(line: string): string {
  if (!line.includes("`") || !line.includes("|")) return line;
  let out = "";
  let i = 0;
  while (i < line.length) {
    if (line[i] !== "`") {
      out += line[i];
      i += 1;
      continue;
    }
    let tickCount = 0;
    while (i + tickCount < line.length && line[i + tickCount] === "`") {
      tickCount += 1;
    }
    const ticks = "`".repeat(tickCount);
    const contentStart = i + tickCount;
    const closePos = findInlineCodeClose(line, ticks, contentStart);
    if (closePos < 0) {
      out += ticks;
      i = contentStart;
      continue;
    }
    const inner = line.slice(contentStart, closePos).replace(/(?<!\\)\|/g, "\\|");
    out += `${ticks}${inner}${ticks}`;
    i = closePos + tickCount;
  }
  return out;
}

export function transformLinesOutsideFences(
  text: string,
  onOutsideLine: (line: string, index: number, lines: readonly string[], out: string[]) => void,
): string {
  const lines = text.replace(/\r\n/g, "\n").split("\n");
  const out: string[] = [];
  let fenceChar = "";
  let fenceLen = 0;
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i] ?? "";
    const fenceMatch = FENCE_OPEN_RE.exec(line);
    if (!fenceChar) {
      if (fenceMatch?.[1]) {
        fenceChar = fenceMatch[1][0] ?? "";
        fenceLen = fenceMatch[1].length;
        out.push(line);
        continue;
      }
      onOutsideLine(line, i, lines, out);
      continue;
    }
    out.push(line);
    if (
      fenceMatch?.[1] &&
      fenceMatch[1][0] === fenceChar &&
      fenceMatch[1].length >= fenceLen &&
      line.slice(fenceMatch[0].length).trim().length === 0
    ) {
      fenceChar = "";
      fenceLen = 0;
    }
  }
  return out.join("\n");
}

export function normalizeMarkdownTables(text: string): string {
  if (!text.includes("|")) return text;
  let inTable = false;
  return transformLinesOutsideFences(text, (line, i, lines, out) => {
    if (!inTable) {
      const nextLine = lines[i + 1];
      const nextIsTableSep =
        nextLine !== undefined && !FENCE_OPEN_RE.test(nextLine) && isTableSeparatorLine(nextLine);
      if (line.includes("|") && line.trim().length > 0 && nextIsTableSep) {
        const prevOut = out.at(-1);
        if (prevOut !== undefined && prevOut.trim().length > 0) {
          out.push("");
        }
        out.push(escapePipesInInlineCode(line));
        inTable = true;
        return;
      }
      out.push(line);
      return;
    }
    if (line.trim().length === 0 || !line.includes("|")) {
      inTable = false;
      out.push(line);
      return;
    }
    out.push(escapePipesInInlineCode(line));
  });
}
