import assert from "node:assert/strict";
import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const SRC_DIR = path.join(ROOT, "src");
const SERVER_PLANES = new Set(["state", "governance", "runtime", "orchestration", "transport"]);

// Columns stored via encodeText(JSON.stringify) / read via decodeText(JSON.parse).
const ENCODED_COLUMNS = new Map([
  ["topics", new Set(["title", "memory_doc"])],
  ["messages", new Set(["text"])],
  ["runs", new Set(["submission_id"])],
  ["schedules", new Set(["task_prompt"])],
  ["runtime_queue", new Set(["text"])],
  ["threads", new Set(["handoff_summary"])],
  ["checkpoints", new Set(["intent_summary", "decision_notes"])],
  ["memory_items", new Set(["summary", "detail"])],
]);

const toPosix = (p) => path.relative(ROOT, p).split(path.sep).join("/");

function walkTsFiles(dir, out = []) {
  for (const entry of readdirSync(dir)) {
    const full = path.join(dir, entry);
    const st = statSync(full);
    if (st.isDirectory()) {
      walkTsFiles(full, out);
    } else if (/\.tsx?$/.test(entry) && !entry.endsWith(".d.ts")) {
      out.push(full);
    }
  }
  return out;
}

function lineOf(sf, pos) {
  return sf.getLineAndCharacterOfPosition(pos).line + 1;
}

function unwrapExpr(node) {
  let cur = node;
  while (
    cur &&
    (ts.isParenthesizedExpression(cur) ||
      ts.isAsExpression(cur) ||
      ts.isSatisfiesExpression(cur) ||
      ts.isNonNullExpression(cur))
  ) {
    cur = cur.expression;
  }
  return cur;
}

function containsCallTo(root, fnName) {
  let found = false;
  const visit = (node) => {
    if (found) return;
    if (ts.isCallExpression(node)) {
      const target = unwrapExpr(node.expression);
      if (ts.isIdentifier(target) && target.text === fnName) {
        found = true;
        return;
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(root);
  return found;
}

function containsReqJsonCall(root) {
  let found = false;
  const visit = (node) => {
    if (found) return;
    if (
      ts.isCallExpression(node) &&
      ts.isPropertyAccessExpression(node.expression) &&
      node.expression.name.text === "json" &&
      ts.isPropertyAccessExpression(node.expression.expression) &&
      node.expression.expression.name.text === "req"
    ) {
      found = true;
      return;
    }
    ts.forEachChild(node, visit);
  };
  visit(root);
  return found;
}

function checkTransportRoundTrip(relPath, sf) {
  if (!relPath.startsWith("src/transport/") || !relPath.endsWith(".ts")) {
    return [];
  }
  const violations = [];
  const visit = (node) => {
    if (
      ts.isCallExpression(node) &&
      ts.isPropertyAccessExpression(node.expression) &&
      ts.isIdentifier(node.expression.expression) &&
      node.expression.expression.text === "app" &&
      /^(?:post|put|patch)$/i.test(node.expression.name.text) &&
      node.arguments.length >= 2
    ) {
      const handler = node.arguments[node.arguments.length - 1];
      const line = lineOf(sf, node.getStart(sf));
      if (containsReqJsonCall(handler) && !containsCallTo(handler, "canRoundTripJson")) {
        violations.push({
          rule: "ROUNDTRIP_JSON",
          file: relPath,
          line,
          message: `${node.expression.name.text.toUpperCase()} JSON route reads c.req.json() without recursive canRoundTripJson(body.data) check`,
        });
      }
      if (containsCallTo(handler, "canRoundTripText")) {
        violations.push({
          rule: "ROUNDTRIP_JSON",
          file: relPath,
          line,
          message: `${node.expression.name.text.toUpperCase()} route uses per-field canRoundTripText() instead of recursive canRoundTripJson(body.data)`,
        });
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return violations;
}

function isEncodeTextCall(expr) {
  const clean = unwrapExpr(expr);
  if (!clean) return false;
  if (ts.isCallExpression(clean)) {
    const callee = unwrapExpr(clean.expression);
    return ts.isIdentifier(callee) && callee.text === "encodeText";
  }
  if (ts.isConditionalExpression(clean)) {
    return isEncodeTextCall(clean.whenTrue) && isEncodeTextCall(clean.whenFalse);
  }
  return false;
}

function sqlTemplateToString(node) {
  const clean = unwrapExpr(node);
  if (!clean) return null;
  if (ts.isStringLiteralLike(clean)) return clean.text;
  if (ts.isTemplateExpression(clean)) {
    let out = clean.head.text;
    for (const span of clean.templateSpans) {
      out += `__EXPR__${span.literal.text}`;
    }
    return out;
  }
  return null;
}

function splitTopLevelSql(text) {
  const parts = [];
  let cur = "";
  let depth = 0;
  let inSingle = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (inSingle) {
      cur += ch;
      if (ch === "'" && text[i + 1] === "'") {
        cur += "'";
        i++;
      } else if (ch === "'") {
        inSingle = false;
      }
      continue;
    }
    if (ch === "'") {
      inSingle = true;
      cur += ch;
    } else if (ch === "(") {
      depth++;
      cur += ch;
    } else if (ch === ")") {
      depth = Math.max(0, depth - 1);
      cur += ch;
    } else if (ch === "," && depth === 0) {
      parts.push(cur.trim());
      cur = "";
    } else {
      cur += ch;
    }
  }
  if (cur.trim()) parts.push(cur.trim());
  return parts;
}

function extractParenGroup(text, openIndex) {
  let depth = 0;
  let inSingle = false;
  for (let i = openIndex; i < text.length; i++) {
    const ch = text[i];
    if (inSingle) {
      if (ch === "'" && text[i + 1] === "'") i++;
      else if (ch === "'") inSingle = false;
      continue;
    }
    if (ch === "'") inSingle = true;
    else if (ch === "(") depth++;
    else if (ch === ")") {
      depth--;
      if (depth === 0) return { content: text.slice(openIndex + 1, i), endIndex: i };
    }
  }
  return null;
}

function countSqlPlaceholders(expr) {
  let count = 0;
  let inSingle = false;
  for (let i = 0; i < expr.length; i++) {
    const ch = expr[i];
    if (inSingle) {
      if (ch === "'" && expr[i + 1] === "'") i++;
      else if (ch === "'") inSingle = false;
      continue;
    }
    if (ch === "'") inSingle = true;
    else if (ch === "?") count++;
  }
  return count;
}

function normalizeSqlCol(raw) {
  return raw
    .trim()
    .replace(/^[`"[]|[`"\]]$/g, "")
    .toLowerCase();
}

function auditSqlStatement({ sql, args, relPath, line }) {
  const violations = [];

  // Match INSERT [OR ...] INTO <table> (<cols>) VALUES (<vals>) [ON CONFLICT ...]
  const insertHead =
    /\bINSERT(?:\s+OR\s+(?:IGNORE|REPLACE|ABORT|FAIL|ROLLBACK))?\s+INTO\s+([a-zA-Z0-9_]+)\s*\(/gi;
  for (const match of sql.matchAll(insertHead)) {
    const table = match[1].toLowerCase();
    const encodedCols = ENCODED_COLUMNS.get(table);
    if (!encodedCols) continue;
    const colsGroup = extractParenGroup(sql, match.index + match[0].length - 1);
    if (!colsGroup) continue;
    const afterCols = sql.slice(colsGroup.endIndex + 1);
    const valuesMatch = /^\s*VALUES\s*\(/i.exec(afterCols);
    if (!valuesMatch) continue; // INSERT ... SELECT migration copy
    const valsOpenIndex = colsGroup.endIndex + 1 + valuesMatch[0].length - 1;
    const valsGroup = extractParenGroup(sql, valsOpenIndex);
    if (!valsGroup) continue;

    const cols = splitTopLevelSql(colsGroup.content).map(normalizeSqlCol);
    const vals = splitTopLevelSql(valsGroup.content);
    let placeholderIdx = countSqlPlaceholders(sql.slice(0, match.index));
    const pairCount = Math.min(cols.length, vals.length);
    for (let i = 0; i < pairCount; i++) {
      const col = cols[i];
      const valExpr = vals[i];
      const placeholdersHere = countSqlPlaceholders(valExpr);
      if (encodedCols.has(col)) {
        if (valExpr !== "?" || placeholdersHere !== 1) {
          violations.push({
            rule: "ENCODED_SQL_TEXT",
            file: relPath,
            line,
            message: `INSERT into encoded column ${table}.${col} must bind '?' with encodeText(...), got SQL expression ${JSON.stringify(valExpr)}`,
          });
        } else if (!args[placeholderIdx] || !isEncodeTextCall(args[placeholderIdx])) {
          violations.push({
            rule: "ENCODED_SQL_TEXT",
            file: relPath,
            line,
            message: `INSERT into encoded column ${table}.${col} binds argument #${placeholderIdx + 1} without encodeText(...)`,
          });
        }
      }
      placeholderIdx += placeholdersHere;
    }

    const trailing = sql.slice(valsGroup.endIndex + 1);
    const upsertSet = /\bDO\s+UPDATE\s+SET\s+([\s\S]+?)(?:\s+WHERE\b|\s+RETURNING\b|$)/i.exec(
      trailing,
    );
    if (upsertSet) {
      for (const assign of splitTopLevelSql(upsertSet[1])) {
        const eqIdx = assign.indexOf("=");
        if (eqIdx <= 0) continue;
        const col = normalizeSqlCol(assign.slice(0, eqIdx));
        const rhs = assign.slice(eqIdx + 1).trim();
        const placeholdersHere = countSqlPlaceholders(rhs);
        if (encodedCols.has(col) && !/^excluded\./i.test(rhs)) {
          if (rhs !== "?" || placeholdersHere !== 1) {
            violations.push({
              rule: "ENCODED_SQL_TEXT",
              file: relPath,
              line,
              message: `UPSERT SET on encoded column ${table}.${col} must bind '?' with encodeText(...)`,
            });
          } else if (!args[placeholderIdx] || !isEncodeTextCall(args[placeholderIdx])) {
            violations.push({
              rule: "ENCODED_SQL_TEXT",
              file: relPath,
              line,
              message: `UPSERT SET on encoded column ${table}.${col} binds argument #${placeholderIdx + 1} without encodeText(...)`,
            });
          }
        }
        placeholderIdx += placeholdersHere;
      }
    }
  }

  // Match UPDATE <table> SET <assignments> [WHERE ... | RETURNING ...]
  const updateHead = /\bUPDATE\s+([a-zA-Z0-9_]+)\s+SET\s+([\s\S]+?)(?=\bWHERE\b|\bRETURNING\b|$)/gi;
  for (const match of sql.matchAll(updateHead)) {
    const table = match[1].toLowerCase();
    const encodedCols = ENCODED_COLUMNS.get(table);
    if (!encodedCols) continue;
    // Skip ON CONFLICT DO UPDATE (handled above).
    if (/\bDO\s+UPDATE\s*$/i.test(sql.slice(0, match.index))) continue;
    let placeholderIdx = countSqlPlaceholders(sql.slice(0, match.index));
    for (const assign of splitTopLevelSql(match[2])) {
      const eqIdx = assign.indexOf("=");
      if (eqIdx <= 0) continue;
      const col = normalizeSqlCol(assign.slice(0, eqIdx));
      const rhs = assign.slice(eqIdx + 1).trim();
      const placeholdersHere = countSqlPlaceholders(rhs);
      if (encodedCols.has(col)) {
        if (rhs !== "?" || placeholdersHere !== 1) {
          violations.push({
            rule: "ENCODED_SQL_TEXT",
            file: relPath,
            line,
            message: `UPDATE on encoded column ${table}.${col} must bind '?' with encodeText(...), got SQL expression ${JSON.stringify(rhs)}`,
          });
        } else if (!args[placeholderIdx] || !isEncodeTextCall(args[placeholderIdx])) {
          violations.push({
            rule: "ENCODED_SQL_TEXT",
            file: relPath,
            line,
            message: `UPDATE on encoded column ${table}.${col} binds argument #${placeholderIdx + 1} without encodeText(...)`,
          });
        }
      }
      placeholderIdx += placeholdersHere;
    }
  }

  return violations;
}

function extractPreparedSql(callExpr) {
  if (!callExpr || !ts.isCallExpression(callExpr)) return null;
  const callee = unwrapExpr(callExpr.expression);
  if (
    ts.isPropertyAccessExpression(callee) &&
    callee.name.text === "prepare" &&
    callExpr.arguments.length >= 1
  ) {
    return sqlTemplateToString(callExpr.arguments[0]);
  }
  if (ts.isIdentifier(callee) && callee.text === "stmt" && callExpr.arguments.length >= 2) {
    return sqlTemplateToString(callExpr.arguments[1]);
  }
  return null;
}

function checkEncodedSqlWrites(relPath, sf) {
  if (!relPath.startsWith("src/state/")) return [];
  const violations = [];
  const scopes = [new Map()];

  const lookupStmtSql = (name) => {
    for (let i = scopes.length - 1; i >= 0; i--) {
      if (scopes[i].has(name)) return scopes[i].get(name);
    }
    return null;
  };

  const visit = (node) => {
    const opensScope = ts.isBlock(node) || ts.isFunctionLike(node);
    if (opensScope) scopes.push(new Map());

    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer) {
      const sql = extractPreparedSql(unwrapExpr(node.initializer));
      if (sql) scopes[scopes.length - 1].set(node.name.text, sql);
    }

    if (
      ts.isCallExpression(node) &&
      ts.isPropertyAccessExpression(node.expression) &&
      /^(?:run|get|all)$/.test(node.expression.name.text)
    ) {
      const target = unwrapExpr(node.expression.expression);
      let sql = extractPreparedSql(target);
      if (!sql && target && ts.isIdentifier(target)) {
        sql = lookupStmtSql(target.text);
      }
      if (sql) {
        violations.push(
          ...auditSqlStatement({
            sql,
            args: [...node.arguments],
            relPath,
            line: lineOf(sf, node.getStart(sf)),
          }),
        );
      }
    }

    ts.forEachChild(node, visit);
    if (opensScope) scopes.pop();
  };
  visit(sf);
  return violations;
}

function hasUnrefInNode(root, targetName) {
  let found = false;
  const visit = (node) => {
    if (found) return;
    if (
      ts.isCallExpression(node) &&
      ts.isPropertyAccessExpression(node.expression) &&
      node.expression.name.text === "unref"
    ) {
      const receiver = unwrapExpr(node.expression.expression);
      if (receiver && ts.isIdentifier(receiver) && receiver.text === targetName) {
        found = true;
        return;
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(root);
  return found;
}

function checkTimersUnref(relPath, sf) {
  const plane = relPath.split("/")[1] ?? "";
  if (!SERVER_PLANES.has(plane)) return [];
  const violations = [];

  const visit = (node) => {
    if (ts.isCallExpression(node)) {
      const callee = unwrapExpr(node.expression);
      const isGlobalTimer =
        callee &&
        ts.isIdentifier(callee) &&
        (callee.text === "setTimeout" || callee.text === "setInterval");
      if (isGlobalTimer) {
        const directParent = node.parent;
        const chainedUnref =
          ts.isPropertyAccessExpression(directParent) &&
          directParent.name.text === "unref" &&
          ts.isCallExpression(directParent.parent);
        let varUnref = false;
        if (
          !chainedUnref &&
          ts.isVariableDeclaration(directParent) &&
          ts.isIdentifier(directParent.name)
        ) {
          let block = directParent.parent;
          while (block && !ts.isBlock(block) && !ts.isSourceFile(block)) block = block.parent;
          if (block) varUnref = hasUnrefInNode(block, directParent.name.text);
        }
        if (!chainedUnref && !varUnref) {
          violations.push({
            rule: "TIMER_UNREF",
            file: relPath,
            line: lineOf(sf, node.getStart(sf)),
            message: `${callee.text}(...) in server code must call .unref() so shutdown never hangs`,
          });
        }
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return violations;
}

function isCatchChained(expr) {
  const clean = unwrapExpr(expr);
  return Boolean(
    clean &&
      ts.isCallExpression(clean) &&
      ts.isPropertyAccessExpression(clean.expression) &&
      clean.expression.name.text === "catch",
  );
}

function checkFloatingVoidCalls(relPath, sf) {
  const plane = relPath.split("/")[1] ?? "";
  if (!SERVER_PLANES.has(plane)) return [];
  const violations = [];
  const visit = (node) => {
    if (ts.isVoidExpression(node)) {
      const operand = unwrapExpr(node.expression);
      if (operand && ts.isCallExpression(operand) && !isCatchChained(operand)) {
        violations.push({
          rule: "FLOATING_ASYNC",
          file: relPath,
          line: lineOf(sf, node.getStart(sf)),
          message:
            "Avoid bare `void asyncCall()`; wrap with runGuarded(...) or handle rejections with .catch(...)",
        });
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return violations;
}

const BANNED_MOCK_IDENTIFIER_RE = /^(?:fauxProvider|fauxAssistantMessage|DESK_MOCK_.*)$/;

function checkNoMockInSrc(relPath, sf) {
  const violations = [];
  if (/mock/i.test(relPath)) {
    violations.push({
      rule: "NO_MOCK_IN_SRC",
      file: relPath,
      line: 1,
      message: `Mock/fake source files are forbidden inside src/: ${relPath}`,
    });
  }
  const visit = (node) => {
    if (ts.isIdentifier(node) && BANNED_MOCK_IDENTIFIER_RE.test(node.text)) {
      violations.push({
        rule: "NO_MOCK_IN_SRC",
        file: relPath,
        line: lineOf(sf, node.getStart(sf)),
        message: `Forbidden mock/faux identifier \`${node.text}\` inside src/`,
      });
    } else if (ts.isStringLiteralLike(node) && node.text.trim().toLowerCase() === "mock") {
      violations.push({
        rule: "NO_MOCK_IN_SRC",
        file: relPath,
        line: lineOf(sf, node.getStart(sf)),
        message: `Forbidden "mock" mode string literal inside src/`,
      });
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return violations;
}

export function auditFile(relPath, sourceText) {
  const kind = relPath.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS;
  const sf = ts.createSourceFile(relPath, sourceText, ts.ScriptTarget.Latest, true, kind);
  return [
    ...checkTransportRoundTrip(relPath, sf),
    ...checkEncodedSqlWrites(relPath, sf),
    ...checkTimersUnref(relPath, sf),
    ...checkFloatingVoidCalls(relPath, sf),
    ...checkNoMockInSrc(relPath, sf),
  ];
}

function runSelfTests() {
  const negativeCases = [
    {
      name: "ROUNDTRIP_JSON catches mutation route omitting canRoundTripJson",
      file: "src/transport/service.ts",
      expectedRule: "ROUNDTRIP_JSON",
      code: `
        app.post("/api/v1/desk/attention/:id/resolve", async (c) => {
          const body = schema.safeParse(await c.req.json().catch(() => undefined));
          if (!body.success) return c.json({ error: { code: "invalid_request" } }, 400);
          return c.json({ ok: true }, 200);
        });
      `,
    },
    {
      name: "ROUNDTRIP_JSON auto-scans newly named src/transport/*.ts route modules",
      file: "src/transport/custom-routes.ts",
      expectedRule: "ROUNDTRIP_JSON",
      code: `
        app.patch("/api/v1/desk/custom/:id", async (c) => {
          const body = schema.safeParse(await c.req.json().catch(() => undefined));
          if (!body.success) return c.json({ error: { code: "invalid_request" } }, 400);
          return c.json({ ok: true }, 200);
        });
      `,
    },
    {
      name: "ENCODED_SQL_TEXT catches 2abecf4-style unencoded INSERT into topics",
      file: "src/state/db.ts",
      expectedRule: "ENCODED_SQL_TEXT",
      code: `
        db.prepare(
          "INSERT OR IGNORE INTO topics (id, title, memory_doc) VALUES ('default', ?, ?)",
        ).run("默认主题", "");
      `,
    },
    {
      name: "ENCODED_SQL_TEXT catches unencoded INSERT into runtime_queue",
      file: "src/state/runtime-state.ts",
      expectedRule: "ENCODED_SQL_TEXT",
      code: `
        db.prepare(
          "INSERT INTO runtime_queue (queue_kind, scope_key, item_key, flag, text, payload_json, created_at) VALUES ('user_queue', ?, ?, 0, ?, ?, ?)",
        ).run(threadId, itemKey, text, payloadJson, now);
      `,
    },
    {
      name: "ENCODED_SQL_TEXT catches unencoded stmt(db, sql) INSERT into topics",
      file: "src/state/command-desk.ts",
      expectedRule: "ENCODED_SQL_TEXT",
      code: `
        stmt(
          this.db,
          "INSERT INTO topics (id, title, memory_doc) VALUES (?, ?, ?)",
        ).run(id, topic.title, encodeText(topic.memoryDoc));
      `,
    },
    {
      name: "TIMER_UNREF catches server setTimeout missing .unref()",
      file: "src/orchestration/desk-events.ts",
      expectedRule: "TIMER_UNREF",
      code: `
        function waitKeepalive() {
          const timer = setTimeout(() => {}, 15000);
          return timer;
        }
      `,
    },
    {
      name: "FLOATING_ASYNC catches bare void runWorkerInBackground() without .catch()",
      file: "src/orchestration/desk-coordinator.ts",
      expectedRule: "FLOATING_ASYNC",
      code: `
        function scheduleWork() {
          setImmediate(() => void this.runWorkerInBackground("w1", "task"));
        }
      `,
    },
    {
      name: "NO_MOCK_IN_SRC catches fauxProvider and mock string literal inside src/",
      file: "src/runtime/model-config.ts",
      expectedRule: "NO_MOCK_IN_SRC",
      code: `
        const mode = env.AI_MODE ?? "mock";
        const provider = fauxProvider();
      `,
    },
  ];

  for (const tc of negativeCases) {
    const hits = auditFile(tc.file, tc.code);
    assert(
      hits.some((h) => h.rule === tc.expectedRule),
      `Negative self-test failed (${tc.name}): expected ${tc.expectedRule}, got ${JSON.stringify(hits)}`,
    );
    console.log(`PASS [self-test catch] ${tc.name} -> ${tc.expectedRule}`);
  }

  const positiveCases = [
    {
      name: "ROUNDTRIP_JSON allows recursive canRoundTripJson(body.data)",
      file: "src/transport/service.ts",
      code: `
        app.post("/api/v1/desk/attention/:id/resolve", async (c) => {
          const body = schema.safeParse(await c.req.json().catch(() => undefined));
          if (!body.success || !canRoundTripJson(body.data)) {
            return c.json({ error: { code: "invalid_request" } }, 400);
          }
          return c.json({ ok: true }, 200);
        });
      `,
    },
    {
      name: "ENCODED_SQL_TEXT allows encodeText-bound INSERT and UPDATE",
      file: "src/state/command-desk.ts",
      code: `
        db.prepare(
          "INSERT INTO topics (id, title, memory_doc) VALUES (?, ?, ?)",
        ).run(id, encodeText(title), encodeText(memoryDoc));
        db.prepare("UPDATE topics SET title = ?, memory_doc = ? WHERE id = ?")
          .run(encodeText("Title"), encodeText("memo"), topicId);
        db.prepare(
          "INSERT INTO runtime_queue (queue_kind, scope_key, item_key, flag, text, payload_json, created_at) VALUES ('user_queue', ?, ?, 0, ?, ?, ?)",
        ).run(threadId, itemKey, encodeText(text), payloadJson, now);
        stmt(
          this.db,
          "INSERT INTO topics (id, title, memory_doc) VALUES (?, ?, ?)",
        ).run(id, encodeText(topic.title), encodeText(topic.memoryDoc));
      `,
    },
    {
      name: "TIMER_UNREF allows chained .unref()",
      file: "src/orchestration/desk-events.ts",
      code: `
        function waitKeepalive() {
          const timer = setTimeout(() => {}, 15000).unref();
          return timer;
        }
      `,
    },
    {
      name: "FLOATING_ASYNC allows runGuarded wrapper and .catch()",
      file: "src/orchestration/desk-coordinator.ts",
      code: `
        function scheduleWork() {
          setImmediate(() => this.runGuarded("bg", () => this.runWorkerInBackground("w1", "task")));
          void this.runWorkerInBackground("w2", "task").catch(() => {});
        }
      `,
    },
  ];

  for (const tc of positiveCases) {
    const hits = auditFile(tc.file, tc.code);
    assert.deepEqual(
      hits,
      [],
      `Positive self-test failed (${tc.name}): unexpected violations ${JSON.stringify(hits)}`,
    );
    console.log(`PASS [self-test allow] ${tc.name}`);
  }
}

const args = new Set(process.argv.slice(2));
if (args.has("--self-test")) {
  runSelfTests();
}

const files = walkTsFiles(SRC_DIR).sort();
const allViolations = [];
for (const abs of files) {
  const rel = toPosix(abs);
  allViolations.push(...auditFile(rel, readFileSync(abs, "utf8")));
}

if (allViolations.length > 0) {
  console.error(`🔴 RED — V2 invariant violations (${allViolations.length}):`);
  for (const v of allViolations) {
    console.error(`  ❌ [${v.rule}] ${v.file}:${v.line} — ${v.message}`);
  }
  process.exitCode = 1;
} else {
  console.log(
    `🟢 GREEN — V2 invariants OK (${files.length} files: ROUNDTRIP_JSON, ENCODED_SQL_TEXT, TIMER_UNREF, FLOATING_ASYNC, NO_MOCK_IN_SRC)`,
  );
}
