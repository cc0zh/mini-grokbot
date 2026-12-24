type SqlToken =
  | { readonly kind: "word"; readonly value: string; readonly upper: string }
  | { readonly kind: "ident"; readonly value: string }
  | { readonly kind: "string" }
  | { readonly kind: "blob" }
  | { readonly kind: "number" }
  | { readonly kind: "param" }
  | { readonly kind: "punct"; readonly value: "(" | ")" | "," | ";" | "." }
  | { readonly kind: "op"; readonly value: string };

const ALLOWED_KERNEL_FK_TABLES = new Set(["topics", "threads", "decisions"]);

const CLAUSE_TERMINATORS = new Set([
  "WHERE",
  "GROUP",
  "HAVING",
  "WINDOW",
  "ORDER",
  "LIMIT",
  "UNION",
  "INTERSECT",
  "EXCEPT",
  "SET",
  "RETURNING",
  "VALUES",
  "ON",
  "USING",
]);

const JOIN_KEYWORDS = new Set([
  "JOIN",
  "INNER",
  "LEFT",
  "RIGHT",
  "FULL",
  "OUTER",
  "CROSS",
  "NATURAL",
]);

const CONFLICT_ACTIONS = new Set(["ABORT", "FAIL", "IGNORE", "REPLACE", "ROLLBACK"]);

const COMPOUND_KEYWORDS = new Set(["UNION", "INTERSECT", "EXCEPT"]);

const ALIAS_STOP_WORDS = new Set([...CLAUSE_TERMINATORS, ...JOIN_KEYWORDS, "INDEXED", "NOT", "AS"]);

function isWord(tok: SqlToken | undefined, upper?: string): tok is SqlToken & { kind: "word" } {
  return tok?.kind === "word" && (upper === undefined || tok.upper === upper);
}

function isPunct(
  tok: SqlToken | undefined,
  value: "(" | ")" | "," | ";" | ".",
): tok is SqlToken & { kind: "punct" } {
  return tok?.kind === "punct" && tok.value === value;
}

function isIdentLike(
  tok: SqlToken | undefined,
): tok is SqlToken & ({ kind: "word" } | { kind: "ident" }) {
  return tok?.kind === "word" || tok?.kind === "ident";
}

function fail(badge: string, reason: string): never {
  throw Error(`Module "${badge}" SQL guard rejected statement: ${reason}`);
}

/**
 * Lexes SQLite SQL while stripping line/block comments and string/blob literal contents.
 * Fails closed on unterminated comments, literals, quoted identifiers, or unknown characters.
 */
function tokenizeSql(sql: string, badge: string): SqlToken[] {
  const tokens: SqlToken[] = [];
  const n = sql.length;
  let i = 0;

  while (i < n) {
    const ch = sql[i]!;

    // Whitespace
    if (ch === " " || ch === "\t" || ch === "\r" || ch === "\n" || ch === "\f") {
      i++;
      continue;
    }

    // Line comment: -- ...
    if (ch === "-" && sql[i + 1] === "-") {
      i += 2;
      while (i < n && sql[i] !== "\n") i++;
      continue;
    }

    // Block comment: /* ... */
    if (ch === "/" && sql[i + 1] === "*") {
      i += 2;
      let closed = false;
      while (i + 1 < n) {
        if (sql[i] === "*" && sql[i + 1] === "/") {
          i += 2;
          closed = true;
          break;
        }
        i++;
      }
      if (!closed) fail(badge, "unterminated block comment");
      continue;
    }

    // Blob literal: X'...' or x'...'
    if ((ch === "X" || ch === "x") && sql[i + 1] === "'") {
      i += 2;
      let closed = false;
      while (i < n) {
        if (sql[i] === "'") {
          i++;
          closed = true;
          break;
        }
        i++;
      }
      if (!closed) fail(badge, "unterminated blob literal");
      tokens.push({ kind: "blob" });
      continue;
    }

    // String literal: '...' with '' escape
    if (ch === "'") {
      i++;
      let closed = false;
      while (i < n) {
        if (sql[i] === "'") {
          if (sql[i + 1] === "'") {
            i += 2;
            continue;
          }
          i++;
          closed = true;
          break;
        }
        i++;
      }
      if (!closed) fail(badge, "unterminated string literal");
      tokens.push({ kind: "string" });
      continue;
    }

    // Double-quoted identifier: "..." with "" escape
    if (ch === '"') {
      i++;
      let val = "";
      let closed = false;
      while (i < n) {
        if (sql[i] === '"') {
          if (sql[i + 1] === '"') {
            val += '"';
            i += 2;
            continue;
          }
          i++;
          closed = true;
          break;
        }
        val += sql[i];
        i++;
      }
      if (!closed || !val) fail(badge, "invalid double-quoted identifier");
      tokens.push({ kind: "ident", value: val });
      continue;
    }

    // Backtick-quoted identifier: `...` with `` escape
    if (ch === "`") {
      i++;
      let val = "";
      let closed = false;
      while (i < n) {
        if (sql[i] === "`") {
          if (sql[i + 1] === "`") {
            val += "`";
            i += 2;
            continue;
          }
          i++;
          closed = true;
          break;
        }
        val += sql[i];
        i++;
      }
      if (!closed || !val) fail(badge, "invalid backtick-quoted identifier");
      tokens.push({ kind: "ident", value: val });
      continue;
    }

    // Bracket-quoted identifier: [...]
    if (ch === "[") {
      i++;
      let val = "";
      let closed = false;
      while (i < n) {
        if (sql[i] === "]") {
          i++;
          closed = true;
          break;
        }
        val += sql[i];
        i++;
      }
      if (!closed || !val) fail(badge, "invalid bracket-quoted identifier");
      tokens.push({ kind: "ident", value: val });
      continue;
    }

    // Bind parameters: ?, ?123, :name, @name, $name
    if (ch === "?") {
      i++;
      while (i < n && sql[i]! >= "0" && sql[i]! <= "9") i++;
      tokens.push({ kind: "param" });
      continue;
    }
    if ((ch === ":" || ch === "@" || ch === "$") && /[A-Za-z_]/.test(sql[i + 1] ?? "")) {
      i += 2;
      while (i < n && /[A-Za-z0-9_$]/.test(sql[i]!)) i++;
      tokens.push({ kind: "param" });
      continue;
    }

    // Number literal
    if (
      (ch >= "0" && ch <= "9") ||
      (ch === "." && (sql[i + 1] ?? "") >= "0" && (sql[i + 1] ?? "") <= "9")
    ) {
      if (ch === "0" && (sql[i + 1] === "x" || sql[i + 1] === "X")) {
        i += 2;
        while (i < n && /[0-9A-Fa-f]/.test(sql[i]!)) i++;
      } else {
        while (i < n && sql[i]! >= "0" && sql[i]! <= "9") i++;
        if (sql[i] === ".") {
          i++;
          while (i < n && sql[i]! >= "0" && sql[i]! <= "9") i++;
        }
        if (sql[i] === "e" || sql[i] === "E") {
          i++;
          if (sql[i] === "+" || sql[i] === "-") i++;
          while (i < n && sql[i]! >= "0" && sql[i]! <= "9") i++;
        }
      }
      tokens.push({ kind: "number" });
      continue;
    }

    // Unquoted identifier or keyword
    if (/[A-Za-z_]/.test(ch)) {
      const start = i;
      i++;
      while (i < n && /[A-Za-z0-9_$]/.test(sql[i]!)) i++;
      const value = sql.slice(start, i);
      tokens.push({ kind: "word", value, upper: value.toUpperCase() });
      continue;
    }

    // Significant punctuation
    if (ch === "(" || ch === ")" || ch === "," || ch === ";" || ch === ".") {
      tokens.push({ kind: "punct", value: ch });
      i++;
      continue;
    }

    // Multi-char operators
    const two = sql.slice(i, i + 2);
    const three = sql.slice(i, i + 3);
    if (three === "->>") {
      tokens.push({ kind: "op", value: three });
      i += 3;
      continue;
    }
    if (
      two === "!=" ||
      two === "<>" ||
      two === "<=" ||
      two === ">=" ||
      two === "||" ||
      two === "<<" ||
      two === ">>" ||
      two === "->" ||
      two === "=="
    ) {
      tokens.push({ kind: "op", value: two });
      i += 2;
      continue;
    }

    // Single-char operators
    if ("=<>+-*/%|&~!".includes(ch)) {
      tokens.push({ kind: "op", value: ch });
      i++;
      continue;
    }

    fail(badge, `unexpected character "${ch}"`);
  }

  return tokens;
}

function splitStatements(tokens: readonly SqlToken[]): SqlToken[][] {
  const statements: SqlToken[][] = [];
  let current: SqlToken[] = [];
  for (const tok of tokens) {
    if (isPunct(tok, ";")) {
      if (current.length > 0) {
        statements.push(current);
        current = [];
      }
    } else {
      current.push(tok);
    }
  }
  if (current.length > 0) statements.push(current);
  return statements;
}

function findMatchingParen(tokens: readonly SqlToken[], openIdx: number, badge: string): number {
  let depth = 0;
  for (let i = openIdx; i < tokens.length; i++) {
    const tok = tokens[i];
    if (isPunct(tok, "(")) depth++;
    else if (isPunct(tok, ")")) {
      depth--;
      if (depth === 0) return i;
    }
  }
  fail(badge, "unbalanced parentheses");
}

function expectUnqualifiedTable(
  tokens: readonly SqlToken[],
  pos: number,
  allowedTables: ReadonlySet<string>,
  badge: string,
  disallowCall = false,
): { table: string; nextPos: number } {
  const tok = tokens[pos];
  if (!isIdentLike(tok)) fail(badge, "expected table identifier");
  if (isPunct(tokens[pos + 1], ".")) {
    fail(badge, `schema-qualified table reference "${tok.value}" is not allowed`);
  }
  if (disallowCall && isPunct(tokens[pos + 1], "(")) {
    fail(badge, `table-valued function "${tok.value}" is not allowed`);
  }
  const table = tok.value.toLowerCase();
  if (!allowedTables.has(table)) {
    fail(badge, `access to unowned table "${tok.value}" is forbidden`);
  }
  return { table, nextPos: pos + 1 };
}

function scanExpressionRange(
  tokens: readonly SqlToken[],
  start: number,
  end: number,
  ownedTables: ReadonlySet<string>,
  cteNames: ReadonlySet<string>,
  badge: string,
): void {
  let i = start;
  while (i < end) {
    const tok = tokens[i];
    if (isWord(tok, "LOAD_EXTENSION") && isPunct(tokens[i + 1], "(")) {
      fail(badge, "load_extension is forbidden");
    }
    if (isPunct(tok, "(")) {
      const closeIdx = findMatchingParen(tokens, i, badge);
      if (closeIdx >= end) fail(badge, "unbalanced parentheses in expression");
      const inner = tokens.slice(i + 1, closeIdx);
      if (isWord(inner[0], "SELECT") || isWord(inner[0], "WITH")) {
        validateQueryTokens(inner, ownedTables, cteNames, badge);
      } else {
        scanExpressionRange(tokens, i + 1, closeIdx, ownedTables, cteNames, badge);
      }
      i = closeIdx + 1;
      continue;
    }
    i++;
  }
}

function parseFromClause(
  tokens: readonly SqlToken[],
  start: number,
  ownedTables: ReadonlySet<string>,
  cteNames: ReadonlySet<string>,
  badge: string,
): number {
  const allowedTables = new Set([...ownedTables, ...cteNames]);
  let pos = start;

  const parseTableOrSubquery = () => {
    if (pos >= tokens.length) fail(badge, "unexpected end of FROM clause");

    if (isPunct(tokens[pos], "(")) {
      const closeIdx = findMatchingParen(tokens, pos, badge);
      const inner = tokens.slice(pos + 1, closeIdx);
      if (inner.length === 0) fail(badge, "empty parenthesized FROM item");
      if (isWord(inner[0], "SELECT") || isWord(inner[0], "WITH")) {
        validateQueryTokens(inner, ownedTables, cteNames, badge);
      } else {
        // Parenthesized join / table list, e.g. FROM (a JOIN b ON ...)
        const consumed = parseFromClause(inner, 0, ownedTables, cteNames, badge);
        if (consumed !== inner.length) {
          fail(badge, "unrecognized parenthesized FROM expression");
        }
      }
      pos = closeIdx + 1;
    } else {
      const res = expectUnqualifiedTable(tokens, pos, allowedTables, badge, true);
      pos = res.nextPos;
    }

    // Optional [AS] alias
    if (isWord(tokens[pos], "AS")) {
      pos++;
      if (!isIdentLike(tokens[pos])) fail(badge, "expected table alias after AS");
      pos++;
    } else if (
      isIdentLike(tokens[pos]) &&
      !(
        tokens[pos]!.kind === "word" &&
        ALIAS_STOP_WORDS.has((tokens[pos] as { upper: string }).upper)
      )
    ) {
      pos++;
    }

    // Optional INDEXED BY <idx> or NOT INDEXED
    if (isWord(tokens[pos], "INDEXED") && isWord(tokens[pos + 1], "BY")) {
      pos += 2;
      if (!isIdentLike(tokens[pos])) fail(badge, "expected index name after INDEXED BY");
      pos++;
    } else if (isWord(tokens[pos], "NOT") && isWord(tokens[pos + 1], "INDEXED")) {
      pos += 2;
    }
  };

  parseTableOrSubquery();

  while (pos < tokens.length) {
    if (isPunct(tokens[pos], ",")) {
      pos++;
      parseTableOrSubquery();
      continue;
    }

    const joinStart = tokens[pos];
    if (isWord(joinStart) && JOIN_KEYWORDS.has(joinStart.upper)) {
      let sawJoin = false;
      while (pos < tokens.length) {
        const cur = tokens[pos];
        if (!isWord(cur) || !JOIN_KEYWORDS.has(cur.upper)) break;
        if (cur.upper === "JOIN") {
          sawJoin = true;
          pos++;
          break;
        }
        pos++;
      }
      if (!sawJoin) fail(badge, "malformed JOIN clause");
      parseTableOrSubquery();

      if (isWord(tokens[pos], "ON")) {
        pos++;
        const exprStart = pos;
        let depth = 0;
        while (pos < tokens.length) {
          const tok = tokens[pos];
          if (isPunct(tok, "(")) depth++;
          else if (isPunct(tok, ")")) {
            if (depth === 0) break;
            depth--;
          } else if (depth === 0) {
            if (
              isPunct(tok, ",") ||
              (tok?.kind === "word" &&
                (JOIN_KEYWORDS.has(tok.upper) || CLAUSE_TERMINATORS.has(tok.upper)))
            ) {
              break;
            }
          }
          pos++;
        }
        scanExpressionRange(tokens, exprStart, pos, ownedTables, cteNames, badge);
      } else if (isWord(tokens[pos], "USING")) {
        pos++;
        if (!isPunct(tokens[pos], "(")) fail(badge, "expected '(' after USING");
        const closeIdx = findMatchingParen(tokens, pos, badge);
        scanExpressionRange(tokens, pos + 1, closeIdx, ownedTables, cteNames, badge);
        pos = closeIdx + 1;
      }
      continue;
    }

    break;
  }

  return pos;
}

function parseWithClause(
  tokens: readonly SqlToken[],
  start: number,
  ownedTables: ReadonlySet<string>,
  outerCtes: ReadonlySet<string>,
  badge: string,
): { cteNames: Set<string>; nextPos: number } {
  const cteNames = new Set(outerCtes);
  let pos = start + 1; // consume WITH
  if (isWord(tokens[pos], "RECURSIVE")) pos++;

  while (true) {
    const nameTok = tokens[pos];
    if (!isIdentLike(nameTok)) fail(badge, "expected CTE name in WITH clause");
    const cteName = nameTok.value.toLowerCase();
    pos++;

    // Optional column list (c1, c2)
    if (isPunct(tokens[pos], "(")) {
      const closeIdx = findMatchingParen(tokens, pos, badge);
      for (let i = pos + 1; i < closeIdx; i++) {
        if (!isIdentLike(tokens[i]) && !isPunct(tokens[i], ",")) {
          fail(badge, "invalid CTE column list");
        }
      }
      pos = closeIdx + 1;
    }

    if (!isWord(tokens[pos], "AS")) fail(badge, "expected AS in WITH clause");
    pos++;

    if (isWord(tokens[pos], "NOT") && isWord(tokens[pos + 1], "MATERIALIZED")) {
      pos += 2;
    } else if (isWord(tokens[pos], "MATERIALIZED")) {
      pos++;
    }

    if (!isPunct(tokens[pos], "(")) fail(badge, "expected '(' for CTE query");
    const closeIdx = findMatchingParen(tokens, pos, badge);
    const inner = tokens.slice(pos + 1, closeIdx);
    // Add CTE name before validating body to support WITH RECURSIVE self-references
    cteNames.add(cteName);
    validateQueryTokens(inner, ownedTables, cteNames, badge);
    pos = closeIdx + 1;

    if (isPunct(tokens[pos], ",")) {
      pos++;
      continue;
    }
    break;
  }

  return { cteNames, nextPos: pos };
}

function validateSelectArm(
  tokens: readonly SqlToken[],
  start: number,
  end: number,
  ownedTables: ReadonlySet<string>,
  cteNames: ReadonlySet<string>,
  badge: string,
): void {
  if (start >= end) fail(badge, "empty SELECT clause");

  if (isWord(tokens[start], "VALUES")) {
    scanExpressionRange(tokens, start + 1, end, ownedTables, cteNames, badge);
    return;
  }

  if (!isWord(tokens[start], "SELECT")) {
    fail(badge, "expected SELECT in query");
  }

  // Find top-level FROM inside [start + 1, end)
  const pos = start + 1;
  let fromIdx = -1;
  let depth = 0;
  for (let i = pos; i < end; i++) {
    const tok = tokens[i];
    if (isPunct(tok, "(")) depth++;
    else if (isPunct(tok, ")")) depth--;
    else if (depth === 0 && isWord(tok, "FROM")) {
      fromIdx = i;
      break;
    }
  }

  if (fromIdx === -1) {
    scanExpressionRange(tokens, pos, end, ownedTables, cteNames, badge);
    return;
  }

  // Scan projection expressions before FROM
  scanExpressionRange(tokens, pos, fromIdx, ownedTables, cteNames, badge);

  // Parse FROM table list
  const afterFrom = parseFromClause(
    tokens.slice(0, end),
    fromIdx + 1,
    ownedTables,
    cteNames,
    badge,
  );

  // Scan remaining clauses (WHERE, GROUP BY, HAVING, WINDOW, ORDER BY, LIMIT)
  scanExpressionRange(tokens, afterFrom, end, ownedTables, cteNames, badge);
}

function validateQueryTokens(
  tokens: readonly SqlToken[],
  ownedTables: ReadonlySet<string>,
  outerCtes: ReadonlySet<string>,
  badge: string,
): void {
  let pos = 0;
  let cteNames = outerCtes;
  if (isWord(tokens[0], "WITH")) {
    const parsed = parseWithClause(tokens, 0, ownedTables, outerCtes, badge);
    cteNames = parsed.cteNames;
    pos = parsed.nextPos;
  }

  // Split compound SELECT arms at top-level UNION / INTERSECT / EXCEPT
  let armStart = pos;
  let depth = 0;
  for (let i = pos; i < tokens.length; i++) {
    const tok = tokens[i];
    if (isPunct(tok, "(")) depth++;
    else if (isPunct(tok, ")")) depth--;
    else if (depth === 0 && tok?.kind === "word" && COMPOUND_KEYWORDS.has(tok.upper)) {
      validateSelectArm(tokens, armStart, i, ownedTables, cteNames, badge);
      if (isWord(tok, "UNION") && isWord(tokens[i + 1], "ALL")) {
        i++;
      }
      armStart = i + 1;
    }
  }
  validateSelectArm(tokens, armStart, tokens.length, ownedTables, cteNames, badge);
}

function validateInsertStatement(
  tokens: readonly SqlToken[],
  start: number,
  ownedTables: ReadonlySet<string>,
  cteNames: ReadonlySet<string>,
  badge: string,
): void {
  let pos = start;
  if (isWord(tokens[pos], "INSERT")) {
    pos++;
    if (isWord(tokens[pos], "OR")) {
      pos++;
      const action = tokens[pos];
      if (!isWord(action) || !CONFLICT_ACTIONS.has(action.upper)) {
        fail(badge, "invalid INSERT OR conflict clause");
      }
      pos++;
    }
  } else if (isWord(tokens[pos], "REPLACE")) {
    pos++;
  } else {
    fail(badge, "expected INSERT or REPLACE");
  }

  if (!isWord(tokens[pos], "INTO")) fail(badge, "expected INTO in INSERT statement");
  pos++;

  const res = expectUnqualifiedTable(tokens, pos, ownedTables, badge);
  pos = res.nextPos;

  // Optional AS alias
  if (isWord(tokens[pos], "AS")) {
    pos++;
    if (!isIdentLike(tokens[pos])) fail(badge, "expected alias after AS");
    pos++;
  }

  // Optional column list (...)
  if (isPunct(tokens[pos], "(")) {
    const closeIdx = findMatchingParen(tokens, pos, badge);
    for (let i = pos + 1; i < closeIdx; i++) {
      if (!isIdentLike(tokens[i]) && !isPunct(tokens[i], ",")) {
        fail(badge, "invalid INSERT column list");
      }
    }
    pos = closeIdx + 1;
  }

  if (isWord(tokens[pos], "DEFAULT") && isWord(tokens[pos + 1], "VALUES")) {
    scanExpressionRange(tokens, pos + 2, tokens.length, ownedTables, cteNames, badge);
    return;
  }

  if (isWord(tokens[pos], "VALUES")) {
    scanExpressionRange(tokens, pos + 1, tokens.length, ownedTables, cteNames, badge);
    return;
  }

  if (isWord(tokens[pos], "SELECT") || isWord(tokens[pos], "WITH")) {
    // Find optional top-level ON CONFLICT or RETURNING after SELECT
    let selectEnd = tokens.length;
    let depth = 0;
    for (let i = pos; i < tokens.length; i++) {
      const tok = tokens[i];
      if (isPunct(tok, "(")) depth++;
      else if (isPunct(tok, ")")) depth--;
      else if (
        depth === 0 &&
        ((isWord(tok, "ON") && isWord(tokens[i + 1], "CONFLICT")) || isWord(tok, "RETURNING"))
      ) {
        selectEnd = i;
        break;
      }
    }
    validateQueryTokens(tokens.slice(pos, selectEnd), ownedTables, cteNames, badge);
    if (selectEnd < tokens.length) {
      scanExpressionRange(tokens, selectEnd, tokens.length, ownedTables, cteNames, badge);
    }
    return;
  }

  fail(badge, "unrecognized INSERT source");
}

function validateUpdateStatement(
  tokens: readonly SqlToken[],
  start: number,
  ownedTables: ReadonlySet<string>,
  cteNames: ReadonlySet<string>,
  badge: string,
): void {
  let pos = start + 1; // consume UPDATE
  if (isWord(tokens[pos], "OR")) {
    pos++;
    const action = tokens[pos];
    if (!isWord(action) || !CONFLICT_ACTIONS.has(action.upper)) {
      fail(badge, "invalid UPDATE OR conflict clause");
    }
    pos++;
  }

  const res = expectUnqualifiedTable(tokens, pos, ownedTables, badge);
  pos = res.nextPos;

  // Optional [AS] alias
  if (isWord(tokens[pos], "AS")) {
    pos++;
    if (!isIdentLike(tokens[pos])) fail(badge, "expected table alias after AS");
    pos++;
  } else if (
    isIdentLike(tokens[pos]) &&
    !isWord(tokens[pos], "SET") &&
    !isWord(tokens[pos], "INDEXED") &&
    !isWord(tokens[pos], "NOT")
  ) {
    pos++;
  }

  // Optional INDEXED BY / NOT INDEXED
  if (isWord(tokens[pos], "INDEXED") && isWord(tokens[pos + 1], "BY")) {
    pos += 2;
    if (!isIdentLike(tokens[pos])) fail(badge, "expected index name");
    pos++;
  } else if (isWord(tokens[pos], "NOT") && isWord(tokens[pos + 1], "INDEXED")) {
    pos += 2;
  }

  if (!isWord(tokens[pos], "SET")) fail(badge, "expected SET in UPDATE statement");
  pos++;

  // Find optional top-level FROM clause in UPDATE ... SET ... FROM ... WHERE ...
  let fromIdx = -1;
  let depth = 0;
  for (let i = pos; i < tokens.length; i++) {
    const tok = tokens[i];
    if (isPunct(tok, "(")) depth++;
    else if (isPunct(tok, ")")) depth--;
    else if (depth === 0 && isWord(tok, "FROM")) {
      fromIdx = i;
      break;
    }
  }

  if (fromIdx === -1) {
    scanExpressionRange(tokens, pos, tokens.length, ownedTables, cteNames, badge);
    return;
  }

  scanExpressionRange(tokens, pos, fromIdx, ownedTables, cteNames, badge);
  const afterFrom = parseFromClause(tokens, fromIdx + 1, ownedTables, cteNames, badge);
  scanExpressionRange(tokens, afterFrom, tokens.length, ownedTables, cteNames, badge);
}

function validateDeleteStatement(
  tokens: readonly SqlToken[],
  start: number,
  ownedTables: ReadonlySet<string>,
  cteNames: ReadonlySet<string>,
  badge: string,
): void {
  let pos = start + 1; // consume DELETE
  if (!isWord(tokens[pos], "FROM")) fail(badge, "expected FROM in DELETE statement");
  pos++;

  const res = expectUnqualifiedTable(tokens, pos, ownedTables, badge);
  pos = res.nextPos;

  scanExpressionRange(tokens, pos, tokens.length, ownedTables, cteNames, badge);
}

function validatePragmaStatement(
  tokens: readonly SqlToken[],
  ownedTables: ReadonlySet<string>,
  badge: string,
): void {
  // Strictly allow only read-only: PRAGMA table_info(<owned>)
  if (
    tokens.length !== 5 ||
    !isWord(tokens[0], "PRAGMA") ||
    !isWord(tokens[1], "TABLE_INFO") ||
    !isPunct(tokens[2], "(") ||
    !isIdentLike(tokens[3]) ||
    !isPunct(tokens[4], ")")
  ) {
    fail(badge, "only read-only PRAGMA table_info(<owned_table>) is allowed");
  }
  const table = tokens[3].value.toLowerCase();
  if (!ownedTables.has(table)) {
    fail(badge, `PRAGMA table_info for unowned table "${tokens[3].value}" is forbidden`);
  }
}

function validateSingleModuleStatement(
  tokens: readonly SqlToken[],
  ownedTables: ReadonlySet<string>,
  badge: string,
): void {
  const first = tokens[0];
  if (!first || first.kind !== "word") {
    fail(badge, "unrecognized SQL statement");
  }

  if (first.upper === "PRAGMA") {
    validatePragmaStatement(tokens, ownedTables, badge);
    return;
  }

  let pos = 0;
  let cteNames: ReadonlySet<string> = new Set();
  if (first.upper === "WITH") {
    const parsed = parseWithClause(tokens, 0, ownedTables, cteNames, badge);
    cteNames = parsed.cteNames;
    pos = parsed.nextPos;
  }

  const head = tokens[pos];
  if (!head || head.kind !== "word") {
    fail(badge, "unrecognized SQL statement");
  }

  switch (head.upper) {
    case "SELECT":
      validateQueryTokens(tokens.slice(pos), ownedTables, cteNames, badge);
      return;
    case "INSERT":
    case "REPLACE":
      validateInsertStatement(tokens, pos, ownedTables, cteNames, badge);
      return;
    case "UPDATE":
      validateUpdateStatement(tokens, pos, ownedTables, cteNames, badge);
      return;
    case "DELETE":
      validateDeleteStatement(tokens, pos, ownedTables, cteNames, badge);
      return;
    default:
      fail(badge, `command "${head.upper}" is not allowed in module SQL`);
  }
}

/**
 * Validates SQL executed through module `sql.exec` or `sql.prepare`.
 * Fails closed on comments/literals anomalies, unrecognized commands,
 * disallowed PRAGMAs, multi-statement prepare, or unowned table references.
 */
export function validateModuleSql(
  sql: string,
  ownedTables: ReadonlySet<string>,
  badge: string,
  opts: { readonly allowMultiStatement: boolean },
): void {
  const tokens = tokenizeSql(sql, badge);
  const statements = splitStatements(tokens);
  if (statements.length === 0) {
    fail(badge, "empty SQL statement");
  }
  if (!opts.allowMultiStatement && statements.length > 1) {
    fail(badge, "multi-statement SQL is not allowed in prepare");
  }
  for (const stmt of statements) {
    validateSingleModuleStatement(stmt, ownedTables, badge);
  }
}

function assertNoSubqueriesAndValidateReferences(
  tokens: readonly SqlToken[],
  start: number,
  end: number,
  ownedTables: ReadonlySet<string>,
  badge: string,
): void {
  for (let i = start; i < end; i++) {
    const tok = tokens[i];
    if (isWord(tok, "SELECT") || isWord(tok, "WITH")) {
      fail(badge, "subqueries are not allowed in module schema DDL");
    }
    if (isWord(tok, "REFERENCES")) {
      const target = tokens[i + 1];
      if (!isIdentLike(target)) fail(badge, "expected table name after REFERENCES");
      if (isPunct(tokens[i + 2], ".")) {
        fail(badge, `schema-qualified REFERENCES target "${target.value}" is not allowed`);
      }
      const refTable = target.value.toLowerCase();
      if (!ownedTables.has(refTable) && !ALLOWED_KERNEL_FK_TABLES.has(refTable)) {
        fail(badge, `REFERENCES target "${target.value}" is not permitted`);
      }
      i++;
    }
  }
}

function validateCreateTableDdl(
  tokens: readonly SqlToken[],
  ownedTables: ReadonlySet<string>,
  badge: string,
): void {
  let pos = 2; // CREATE TABLE
  if (
    isWord(tokens[pos], "IF") &&
    isWord(tokens[pos + 1], "NOT") &&
    isWord(tokens[pos + 2], "EXISTS")
  ) {
    pos += 3;
  }

  const res = expectUnqualifiedTable(tokens, pos, ownedTables, badge);
  pos = res.nextPos;

  if (!isPunct(tokens[pos], "(")) {
    fail(badge, "CREATE TABLE must use column definition list");
  }
  const closeIdx = findMatchingParen(tokens, pos, badge);
  assertNoSubqueriesAndValidateReferences(tokens, pos + 1, closeIdx, ownedTables, badge);

  // Only allow STRICT and WITHOUT ROWID table options after ')'
  pos = closeIdx + 1;
  while (pos < tokens.length) {
    if (isPunct(tokens[pos], ",")) {
      pos++;
      continue;
    }
    if (isWord(tokens[pos], "STRICT")) {
      pos++;
      continue;
    }
    if (isWord(tokens[pos], "WITHOUT") && isWord(tokens[pos + 1], "ROWID")) {
      pos += 2;
      continue;
    }
    fail(badge, "unrecognized CREATE TABLE option");
  }
}

function validateCreateIndexDdl(
  tokens: readonly SqlToken[],
  ownedTables: ReadonlySet<string>,
  badge: string,
): void {
  let pos = 1; // after CREATE
  if (isWord(tokens[pos], "UNIQUE")) pos++;
  if (!isWord(tokens[pos], "INDEX")) fail(badge, "expected INDEX");
  pos++;

  if (
    isWord(tokens[pos], "IF") &&
    isWord(tokens[pos + 1], "NOT") &&
    isWord(tokens[pos + 2], "EXISTS")
  ) {
    pos += 3;
  }

  if (!isIdentLike(tokens[pos])) fail(badge, "expected index name");
  if (isPunct(tokens[pos + 1], ".")) fail(badge, "schema-qualified index name is not allowed");
  pos++;

  if (!isWord(tokens[pos], "ON")) fail(badge, "expected ON in CREATE INDEX");
  pos++;

  const res = expectUnqualifiedTable(tokens, pos, ownedTables, badge);
  pos = res.nextPos;

  if (!isPunct(tokens[pos], "(")) fail(badge, "expected '(' in CREATE INDEX");
  const closeIdx = findMatchingParen(tokens, pos, badge);
  assertNoSubqueriesAndValidateReferences(tokens, pos + 1, closeIdx, ownedTables, badge);
  pos = closeIdx + 1;

  if (pos < tokens.length) {
    if (!isWord(tokens[pos], "WHERE")) {
      fail(badge, "unrecognized trailing clause in CREATE INDEX");
    }
    assertNoSubqueriesAndValidateReferences(tokens, pos + 1, tokens.length, ownedTables, badge);
  }
}

function validateAlterTableDdl(
  tokens: readonly SqlToken[],
  ownedTables: ReadonlySet<string>,
  badge: string,
): void {
  if (!isWord(tokens[1], "TABLE")) fail(badge, "expected TABLE after ALTER");
  const res = expectUnqualifiedTable(tokens, 2, ownedTables, badge);
  let pos = res.nextPos;

  if (isWord(tokens[pos], "ADD")) {
    pos++;
    if (isWord(tokens[pos], "COLUMN")) pos++;
    if (pos >= tokens.length) fail(badge, "empty ALTER TABLE ADD COLUMN clause");
    assertNoSubqueriesAndValidateReferences(tokens, pos, tokens.length, ownedTables, badge);
    return;
  }

  if (isWord(tokens[pos], "DROP")) {
    pos++;
    if (isWord(tokens[pos], "COLUMN")) pos++;
    if (!isIdentLike(tokens[pos]) || pos + 1 !== tokens.length) {
      fail(badge, "invalid ALTER TABLE DROP COLUMN clause");
    }
    return;
  }

  if (isWord(tokens[pos], "RENAME")) {
    pos++;
    if (!isWord(tokens[pos], "COLUMN")) {
      fail(badge, "ALTER TABLE RENAME without COLUMN is not allowed");
    }
    pos++;
    if (
      !isIdentLike(tokens[pos]) ||
      !isWord(tokens[pos + 1], "TO") ||
      !isIdentLike(tokens[pos + 2]) ||
      pos + 3 !== tokens.length
    ) {
      fail(badge, "invalid ALTER TABLE RENAME COLUMN clause");
    }
    return;
  }

  fail(badge, "unsupported ALTER TABLE operation");
}

function validateSingleSchemaStatement(
  tokens: readonly SqlToken[],
  ownedTables: ReadonlySet<string>,
  badge: string,
): void {
  const first = tokens[0];
  if (!first || first.kind !== "word") {
    fail(badge, "unrecognized schema DDL statement");
  }

  if (first.upper === "CREATE") {
    if (isWord(tokens[1], "TABLE")) {
      validateCreateTableDdl(tokens, ownedTables, badge);
      return;
    }
    if (isWord(tokens[1], "INDEX") || (isWord(tokens[1], "UNIQUE") && isWord(tokens[2], "INDEX"))) {
      validateCreateIndexDdl(tokens, ownedTables, badge);
      return;
    }
    fail(badge, "only CREATE TABLE and CREATE [UNIQUE] INDEX are allowed in applyModuleSchema");
  }

  if (first.upper === "ALTER") {
    validateAlterTableDdl(tokens, ownedTables, badge);
    return;
  }

  fail(badge, `DDL command "${first.upper}" is not allowed in applyModuleSchema`);
}

/**
 * Validates `schemaSql` passed to `applyModuleSchema`.
 * Permits CREATE TABLE, CREATE [UNIQUE] INDEX, and ALTER TABLE column migrations
 * only on `ownedTables`, with REFERENCES allowed to `ownedTables` and kernel
 * tables (`topics`, `threads`, `decisions`).
 */
export function validateModuleSchemaSql(
  schemaSql: string,
  ownedTables: ReadonlySet<string>,
  badge: string,
): void {
  const tokens = tokenizeSql(schemaSql, badge);
  const statements = splitStatements(tokens);
  if (statements.length === 0) {
    fail(badge, "empty schema SQL");
  }
  for (const stmt of statements) {
    validateSingleSchemaStatement(stmt, ownedTables, badge);
  }
}
