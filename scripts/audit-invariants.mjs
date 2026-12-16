import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { builtinModules } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const SRC_DIR = path.join(ROOT, "src");
const SERVER_PLANES = new Set(["state", "governance", "runtime", "orchestration", "transport"]);

// Columns stored via encodeText(JSON.stringify) / read via decodeText(JSON.parse).
const ENCODED_COLUMNS = new Map([
  ["topics", new Set(["title"])],
  ["threads", new Set(["handoff_summary"])],
  ["runs", new Set(["submission_id", "failure_detail"])],
  ["messages", new Set(["text", "thinking_text"])],
  ["session_mailbox", new Set(["text"])],
  ["schedules", new Set(["task_prompt"])],
  ["checkpoints", new Set(["intent_summary", "decision_notes"])],
  ["memory_items", new Set(["summary", "detail", "keywords"])],
  ["memory_tombstones", new Set(["summary_excerpt"])],
  ["memory_compaction_dead_letters", new Set(["error_summary"])],
  ["tool_receipts", new Set(["args_summary", "replay_text"])],
  ["worker_ask_relays", new Set(["question", "answer"])],
  ["snapshots", new Set(["verify_summary"])],
  ["workflow_runs", new Set(["title"])],
]);

// Explicitly audited raw TEXT columns in src/state/db.ts (IDs, timestamps, enums, JSON, paths).
// Any new TEXT column in db.ts DDL not listed here or in ENCODED_COLUMNS fails ENCODED_SQL_TEXT.
const RAW_TEXT_COLUMNS = new Map([
  [
    "topics",
    new Set([
      "id",
      "capability_pack_ids",
      "workspace_path",
      "archived_at",
      "created_at",
      "updated_at",
    ]),
  ],
  [
    "threads",
    new Set([
      "id",
      "name",
      "session_kind",
      "agent_type",
      "topic_id",
      "parent_thread_id",
      "workflow_run_id",
      "workflow_node_id",
      "worker_state",
      "last_receipt_json",
      "handoff_boundary_msg_id",
      "meta_json",
      "last_heartbeat_at",
      "active_snapshot_id",
      "allowed_packs_json",
      "archived_at",
      "created_at",
      "updated_at",
    ]),
  ],
  [
    "runs",
    new Set([
      "thread_id",
      "id",
      "input_message_id",
      "owner_kind",
      "last_heartbeat_at",
      "status",
      "started_at",
      "ended_at",
      "failure_code",
    ]),
  ],
  ["messages", new Set(["thread_id", "id", "role", "sender_kind", "created_at", "run_id"])],
  [
    "session_mailbox",
    new Set([
      "target_thread_id",
      "signal_kind",
      "dedup_key",
      "fingerprint",
      "payload_json",
      "created_at",
      "updated_at",
    ]),
  ],
  [
    "attention_items",
    new Set([
      "id",
      "type",
      "status",
      "topic_id",
      "worker_session_id",
      "payload_json",
      "created_at",
      "updated_at",
      "resolved_at",
    ]),
  ],
  [
    "schedules",
    new Set([
      "id",
      "topic_id",
      "worker_session_id",
      "kind",
      "cron_expr",
      "run_at",
      "workflow_preset_id",
      "workflow_args_json",
      "status",
      "last_digest_hash",
      "last_run_at",
      "next_run_at",
      "created_at",
      "updated_at",
    ]),
  ],
  [
    "checkpoints",
    new Set([
      "id",
      "topic_id",
      "task_id",
      "parent_session_id",
      "origin_message_id",
      "stage",
      "kind",
      "files_json",
      "transcript_rel_path",
      "created_at",
    ]),
  ],
  [
    "rewind_journal",
    new Set(["id", "topic_id", "checkpoint_id", "stage_dir", "payload_json", "created_at"]),
  ],
  [
    "tool_receipts",
    new Set([
      "receipt_id",
      "thread_id",
      "run_id",
      "tool_name",
      "output_blob_id",
      "target_path",
      "file_sha256",
      "tool_call_id",
      "args_json",
      "created_at",
    ]),
  ],
  [
    "memory_items",
    new Set([
      "id",
      "scope",
      "topic_id",
      "kind",
      "rel_path",
      "file_sha256",
      "dirty_reason",
      "source",
      "checkpoint_id",
      "origin_message_id",
      "status",
      "superseded_by",
      "snapshot_id",
      "supersedes_target_id",
      "created_at",
      "updated_at",
    ]),
  ],
  ["memory_tombstones", new Set(["fingerprint", "scope", "topic_id", "created_at"])],
  ["memory_funnel_stats", new Set(["scope_key", "topic_id", "updated_at"])],
  ["memory_compaction_watermarks", new Set(["topic_id", "updated_at"])],
  [
    "memory_compaction_batches",
    new Set([
      "id",
      "topic_id",
      "created_ids_json",
      "prior_records_json",
      "status",
      "created_at",
      "rolled_back_at",
    ]),
  ],
  [
    "memory_compaction_dead_letters",
    new Set(["id", "topic_id", "raw_output_sha256", "created_at"]),
  ],
  [
    "snapshots",
    new Set([
      "id",
      "topic_id",
      "parent_snapshot_id",
      "owner_thread_id",
      "workflow_run_id",
      "branch_key",
      "sandbox_mode",
      "status",
      "sandbox_rel_dir",
      "base_manifest_json",
      "head_manifest_json",
      "read_set_json",
      "write_set_json",
      "verify_receipt_id",
      "created_at",
      "updated_at",
    ]),
  ],
  [
    "workflow_runs",
    new Set([
      "id",
      "topic_id",
      "root_snapshot_id",
      "origin_session_id",
      "origin_message_id",
      "preset_id",
      "preset_source",
      "trigger_source",
      "schedule_id",
      "blueprint_json",
      "node_states_json",
      "slot_threads_json",
      "edge_bounces_json",
      "status",
      "merged_checkpoint_id",
      "created_at",
      "updated_at",
    ]),
  ],
  [
    "worker_ask_relays",
    new Set([
      "ask_id",
      "target_thread_id",
      "worker_session_id",
      "topic_id",
      "status",
      "options_json",
      "receipt_ids_json",
      "attention_item_id",
      "created_at",
      "updated_at",
    ]),
  ],
]);

const toPosix = (p) => path.relative(ROOT, p).split(path.sep).join("/");

const isColocatedTestFile = (name) => /\.(?:test|spec)\.tsx?$/.test(name);

function walkTsFiles(dir, out = []) {
  for (const entry of readdirSync(dir)) {
    const full = path.join(dir, entry);
    const st = statSync(full);
    if (st.isDirectory()) {
      walkTsFiles(full, out);
    } else if (/\.tsx?$/.test(entry) && !entry.endsWith(".d.ts") && !isColocatedTestFile(entry)) {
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

function collectBindingNames(binding, out) {
  if (!binding) return;
  if (ts.isIdentifier(binding)) {
    out.add(binding.text);
  } else if (ts.isObjectBindingPattern(binding) || ts.isArrayBindingPattern(binding)) {
    for (const el of binding.elements) {
      if (ts.isBindingElement(el)) collectBindingNames(el.name, out);
    }
  }
}

function exprReferencesAny(root, names) {
  let hit = false;
  const visit = (node) => {
    if (hit) return;
    if (ts.isIdentifier(node) && names.has(node.text)) {
      hit = true;
      return;
    }
    ts.forEachChild(node, visit);
  };
  visit(root);
  return hit;
}

function isInsideCanRoundTripJson(node, stopAt) {
  let cur = node.parent;
  while (cur && cur !== stopAt) {
    if (ts.isCallExpression(cur)) {
      const callee = unwrapExpr(cur.expression);
      if (ts.isIdentifier(callee) && callee.text === "canRoundTripJson") return true;
    }
    cur = cur.parent;
  }
  return false;
}

function findEnclosingTargetNames(node, stopAt) {
  const names = new Set();
  let cur = node.parent;
  while (cur && cur !== stopAt) {
    if (ts.isVariableDeclaration(cur) && cur.initializer) {
      collectBindingNames(cur.name, names);
      return names;
    }
    if (
      ts.isBinaryExpression(cur) &&
      cur.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
      ts.isIdentifier(cur.left)
    ) {
      names.add(cur.left.text);
      return names;
    }
    cur = cur.parent;
  }
  return names;
}

function checkHandlerRoundTripFlow(handler) {
  const reqJsonCalls = [];
  const roundTripArgs = [];
  const varEdges = [];

  const visit = (node) => {
    if (
      ts.isCallExpression(node) &&
      ts.isPropertyAccessExpression(node.expression) &&
      node.expression.name.text === "json" &&
      ts.isPropertyAccessExpression(node.expression.expression) &&
      node.expression.expression.name.text === "req"
    ) {
      reqJsonCalls.push(node);
    } else if (ts.isCallExpression(node)) {
      const callee = unwrapExpr(node.expression);
      if (ts.isIdentifier(callee) && callee.text === "canRoundTripJson" && node.arguments[0]) {
        roundTripArgs.push(node.arguments[0]);
      }
    }
    if (ts.isVariableDeclaration(node) && node.initializer) {
      const lhs = new Set();
      collectBindingNames(node.name, lhs);
      if (lhs.size > 0) varEdges.push({ lhs, rhs: node.initializer });
    } else if (
      ts.isBinaryExpression(node) &&
      node.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
      ts.isIdentifier(node.left)
    ) {
      varEdges.push({ lhs: new Set([node.left.text]), rhs: node.right });
    }
    ts.forEachChild(node, visit);
  };
  visit(handler);

  if (reqJsonCalls.length === 0) return { hasReqJson: false, unvalidatedVars: [] };
  if (roundTripArgs.length === 0) return { hasReqJson: true, unvalidatedVars: null };

  const unvalidatedVars = [];
  for (const call of reqJsonCalls) {
    if (isInsideCanRoundTripJson(call, handler)) continue;
    const seeds = findEnclosingTargetNames(call, handler);
    if (seeds.size === 0) {
      unvalidatedVars.push("c.req.json()");
      continue;
    }
    const tainted = new Set(seeds);
    let grew = true;
    while (grew) {
      grew = false;
      for (const edge of varEdges) {
        if (exprReferencesAny(edge.rhs, tainted)) {
          for (const name of edge.lhs) {
            if (!tainted.has(name)) {
              tainted.add(name);
              grew = true;
            }
          }
        }
      }
    }
    const flowsToCheck = roundTripArgs.some((arg) => exprReferencesAny(arg, tainted));
    if (!flowsToCheck) {
      unvalidatedVars.push([...seeds].join(", "));
    }
  }
  return { hasReqJson: true, unvalidatedVars };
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
      const flow = checkHandlerRoundTripFlow(handler);
      if (flow.hasReqJson && flow.unvalidatedVars === null) {
        violations.push({
          rule: "ROUNDTRIP_JSON",
          file: relPath,
          line,
          message: `${node.expression.name.text.toUpperCase()} JSON route reads c.req.json() without recursive canRoundTripJson(body.data) check`,
        });
      } else if (flow.hasReqJson && flow.unvalidatedVars.length > 0) {
        violations.push({
          rule: "ROUNDTRIP_JSON",
          file: relPath,
          line,
          message: `${node.expression.name.text.toUpperCase()} JSON route parses c.req.json() (${flow.unvalidatedVars.join("; ")}) without flowing it into canRoundTripJson(...)`,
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
            message: `INSERT into encoded column ${table}.${col} binds argument #${placeholderIdx + 1} without encodeText(...). Fix: wrap argument #${placeholderIdx + 1} with encodeText(...) from src/state/sql-primitives.ts.`,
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
            message: `UPDATE on encoded column ${table}.${col} binds argument #${placeholderIdx + 1} without encodeText(...). Fix: wrap argument #${placeholderIdx + 1} with encodeText(...) from src/state/sql-primitives.ts.`,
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

function checkDbSchemaTextColumns(relPath, sf) {
  if (relPath !== "src/state/db.ts") return [];
  const violations = [];
  const checkCol = (table, col, line) => {
    if (/_v\d+$/.test(table)) return;
    const isEncoded = ENCODED_COLUMNS.get(table)?.has(col) ?? false;
    const isRaw = RAW_TEXT_COLUMNS.get(table)?.has(col) ?? false;
    if (!isEncoded && !isRaw) {
      violations.push({
        rule: "ENCODED_SQL_TEXT",
        file: relPath,
        line,
        message: `DDL TEXT column ${table}.${col} in src/state/db.ts is unregistered. Fix: register "${col}" under table "${table}" in ENCODED_COLUMNS (freeform/user text bound with encodeText()) or RAW_TEXT_COLUMNS (IDs/enums/timestamps/JSON) in scripts/audit-invariants.mjs.`,
      });
    }
  };

  const inspectSqlLiteral = (sql, line) => {
    const createRe = /\bCREATE\s+TABLE(?:\s+IF\s+NOT\s+EXISTS)?\s+([a-zA-Z0-9_]+)\s*\(/gi;
    for (const match of sql.matchAll(createRe)) {
      const table = match[1].toLowerCase();
      const bodyGroup = extractParenGroup(sql, match.index + match[0].length - 1);
      if (!bodyGroup) continue;
      for (const item of splitTopLevelSql(bodyGroup.content)) {
        if (/^(?:PRIMARY\s+KEY|UNIQUE|CHECK|FOREIGN\s+KEY|CONSTRAINT)\b/i.test(item)) continue;
        const colMatch = /^[`"[]?([a-zA-Z0-9_]+)[`"\]]?\s+TEXT\b/i.exec(item);
        if (colMatch) checkCol(table, colMatch[1].toLowerCase(), line);
      }
    }
    const alterRe =
      /\bALTER\s+TABLE\s+([a-zA-Z0-9_]+)\s+ADD\s+(?:COLUMN\s+)?[`"[]?([a-zA-Z0-9_]+)[`"\]]?\s+TEXT\b/gi;
    for (const match of sql.matchAll(alterRe)) {
      checkCol(match[1].toLowerCase(), match[2].toLowerCase(), line);
    }
  };

  const visit = (node) => {
    if (ts.isStringLiteralLike(node) || ts.isTemplateExpression(node)) {
      const sql = sqlTemplateToString(node);
      if (sql && /\b(?:CREATE\s+TABLE|ALTER\s+TABLE)\b/i.test(sql)) {
        inspectSqlLiteral(sql, lineOf(sf, node.getStart(sf)));
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return violations;
}

function checkEncodedSqlWrites(relPath, sf) {
  if (!relPath.startsWith("src/state/")) return [];
  const violations = checkDbSchemaTextColumns(relPath, sf);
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
            message: `${callee.text}(...) in server code must call .unref() so shutdown never hangs. Fix: chain .unref() on the timer handle.`,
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

function isPromiseLikeType(checker, type, anchor, seen = new Set()) {
  if (!type || seen.has(type)) return false;
  seen.add(type);
  if (
    type.flags &
    (ts.TypeFlags.Any | ts.TypeFlags.Unknown | ts.TypeFlags.Void | ts.TypeFlags.Never)
  ) {
    return false;
  }
  if (type.isUnion() || type.isIntersection()) {
    return type.types.some((t) => isPromiseLikeType(checker, t, anchor, seen));
  }
  const thenProp = checker.getPropertyOfType(type, "then");
  if (!thenProp) return false;
  const thenType = checker.getTypeOfSymbolAtLocation(thenProp, anchor);
  return checker.getSignaturesOfType(thenType, ts.SignatureKind.Call).length > 0;
}

function checkFloatingAsyncCalls(relPath, sf, checker) {
  const plane = relPath.split("/")[1] ?? "";
  if (!SERVER_PLANES.has(plane)) return [];
  const violations = [];

  const checkFloatingExpr = (rawExpr, nodeForLine) => {
    const expr = unwrapExpr(rawExpr);
    if (!expr) return;
    if (ts.isVoidExpression(expr)) {
      const operand = unwrapExpr(expr.expression);
      if (operand && ts.isCallExpression(operand) && !isCatchChained(operand)) {
        if (!checker) {
          violations.push({
            rule: "FLOATING_ASYNC",
            file: relPath,
            line: lineOf(sf, nodeForLine.getStart(sf)),
            message:
              "Avoid bare `void asyncCall()`; wrap with runGuarded(...) or handle rejections with .catch(...)",
          });
          return;
        }
        const opType = checker.getTypeAtLocation(operand);
        if (
          isPromiseLikeType(checker, opType, operand) ||
          (opType.flags & ts.TypeFlags.Any) !== 0
        ) {
          violations.push({
            rule: "FLOATING_ASYNC",
            file: relPath,
            line: lineOf(sf, nodeForLine.getStart(sf)),
            message:
              "Avoid bare `void asyncCall()`; wrap with runGuarded(...) or handle rejections with .catch(...)",
          });
        }
      }
      return;
    }

    if (!checker || ts.isAwaitExpression(expr) || isCatchChained(expr)) return;
    if (ts.isBinaryExpression(expr) && expr.operatorToken.kind === ts.SyntaxKind.EqualsToken) {
      return;
    }
    const exprType = checker.getTypeAtLocation(expr);
    if (isPromiseLikeType(checker, exprType, expr)) {
      violations.push({
        rule: "FLOATING_ASYNC",
        file: relPath,
        line: lineOf(sf, nodeForLine.getStart(sf)),
        message:
          "Avoid bare unawaited PromiseLike expression; await it, wrap with runGuarded(...), or handle rejections with .catch(...)",
      });
    }
  };

  const visit = (node) => {
    if (ts.isExpressionStatement(node)) {
      checkFloatingExpr(node.expression, node);
    } else if (ts.isArrowFunction(node) && !ts.isBlock(node.body)) {
      const bodyExpr = unwrapExpr(node.body);
      if (bodyExpr && ts.isVoidExpression(bodyExpr)) {
        checkFloatingExpr(bodyExpr, bodyExpr);
      } else if (checker) {
        const contextual = checker.getContextualType(node);
        const sigs = contextual
          ? checker.getSignaturesOfType(contextual, ts.SignatureKind.Call)
          : [];
        const expectsVoid =
          sigs.length > 0 &&
          sigs.every(
            (sig) => (checker.getReturnTypeOfSignature(sig).flags & ts.TypeFlags.Void) !== 0,
          );
        if (expectsVoid) {
          checkFloatingExpr(node.body, node.body);
        }
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return violations;
}

let cachedBaseCompilerOptions;
let cachedBaseHost;
const cachedLibSourceFiles = new Map();

function getTsOptions() {
  if (cachedBaseCompilerOptions) return cachedBaseCompilerOptions;
  const tsconfigPath = path.join(ROOT, "tsconfig.json");
  if (existsSync(tsconfigPath)) {
    const read = ts.readConfigFile(tsconfigPath, ts.sys.readFile);
    if (!read.error) {
      const parsed = ts.parseJsonConfigFileContent(read.config, ts.sys, ROOT);
      cachedBaseCompilerOptions = {
        ...parsed.options,
        noEmit: true,
        skipLibCheck: true,
      };
      return cachedBaseCompilerOptions;
    }
  }
  cachedBaseCompilerOptions = {
    target: ts.ScriptTarget.ES2023,
    module: ts.ModuleKind.NodeNext,
    moduleResolution: ts.ModuleResolutionKind.NodeNext,
    strict: true,
    noEmit: true,
    skipLibCheck: true,
  };
  return cachedBaseCompilerOptions;
}

function createVirtualProgram(relPath, sourceText) {
  const options = { ...getTsOptions(), types: [] };
  if (!cachedBaseHost) cachedBaseHost = ts.createCompilerHost(options);
  const absTarget = path.resolve(ROOT, relPath);
  const normTarget = process.platform === "win32" ? absTarget.toLowerCase() : absTarget;
  const kind = relPath.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS;
  const targetSf = ts.createSourceFile(absTarget, sourceText, ts.ScriptTarget.Latest, true, kind);

  const host = {
    ...cachedBaseHost,
    fileExists: (fileName) => {
      const norm =
        process.platform === "win32"
          ? path.resolve(fileName).toLowerCase()
          : path.resolve(fileName);
      if (norm === normTarget) return true;
      return cachedBaseHost.fileExists(fileName);
    },
    readFile: (fileName) => {
      const norm =
        process.platform === "win32"
          ? path.resolve(fileName).toLowerCase()
          : path.resolve(fileName);
      if (norm === normTarget) return sourceText;
      return cachedBaseHost.readFile(fileName);
    },
    getSourceFile: (fileName, languageVersion, onError, shouldCreateNewSourceFile) => {
      const norm =
        process.platform === "win32"
          ? path.resolve(fileName).toLowerCase()
          : path.resolve(fileName);
      if (norm === normTarget) return targetSf;
      if (cachedLibSourceFiles.has(norm)) return cachedLibSourceFiles.get(norm);
      const sf = cachedBaseHost.getSourceFile(
        fileName,
        languageVersion,
        onError,
        shouldCreateNewSourceFile,
      );
      if (sf && fileName.includes("typescript")) cachedLibSourceFiles.set(norm, sf);
      return sf;
    },
  };
  const program = ts.createProgram([absTarget], options, host);
  return {
    sf: program.getSourceFile(absTarget) ?? targetSf,
    checker: program.getTypeChecker(),
  };
}

function isJsonParseExpr(expr) {
  const clean = unwrapExpr(expr);
  return Boolean(
    clean &&
      ts.isCallExpression(clean) &&
      ts.isPropertyAccessExpression(clean.expression) &&
      ts.isIdentifier(clean.expression.expression) &&
      clean.expression.expression.text === "JSON" &&
      clean.expression.name.text === "parse",
  );
}

function checkNoJsonStateMutation(relPath, sf) {
  if (!relPath.startsWith("src/state/")) return [];
  const violations = [];

  const inspectFnBody = (body) => {
    const parsedVars = new Set();
    const mutatedVars = new Map();
    let updatesJsonColumn = false;

    const walk = (node) => {
      if (node !== body && ts.isFunctionLike(node)) return;
      if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer) {
        if (isJsonParseExpr(node.initializer)) {
          parsedVars.add(node.name.text);
        }
      } else if (
        ts.isBinaryExpression(node) &&
        node.operatorToken.kind >= ts.SyntaxKind.FirstAssignment &&
        node.operatorToken.kind <= ts.SyntaxKind.LastAssignment
      ) {
        const lhs = unwrapExpr(node.left);
        if (lhs && (ts.isPropertyAccessExpression(lhs) || ts.isElementAccessExpression(lhs))) {
          const targetObj = unwrapExpr(lhs.expression);
          if (targetObj && ts.isIdentifier(targetObj) && parsedVars.has(targetObj.text)) {
            if (!mutatedVars.has(targetObj.text)) {
              mutatedVars.set(targetObj.text, lineOf(sf, node.getStart(sf)));
            }
          }
        }
      } else if (ts.isDeleteExpression(node)) {
        const operand = unwrapExpr(node.expression);
        if (
          operand &&
          (ts.isPropertyAccessExpression(operand) || ts.isElementAccessExpression(operand))
        ) {
          const targetObj = unwrapExpr(operand.expression);
          if (targetObj && ts.isIdentifier(targetObj) && parsedVars.has(targetObj.text)) {
            if (!mutatedVars.has(targetObj.text)) {
              mutatedVars.set(targetObj.text, lineOf(sf, node.getStart(sf)));
            }
          }
        }
      } else if (ts.isStringLiteralLike(node) || ts.isTemplateExpression(node)) {
        const sql = sqlTemplateToString(node);
        if (
          sql &&
          /\bUPDATE\s+[a-zA-Z0-9_]+\s+SET\b[\s\S]*?\b[a-zA-Z0-9_]*_json\s*=/i.test(sql) &&
          !/\bON\s+CONFLICT\b[\s\S]*?\bDO\s+UPDATE\b/i.test(sql)
        ) {
          updatesJsonColumn = true;
        }
      }
      ts.forEachChild(node, walk);
    };
    walk(body);

    if (updatesJsonColumn && mutatedVars.size > 0) {
      for (const [varName, line] of mutatedVars.entries()) {
        violations.push({
          rule: "NO_JSON_STATE_MUTATION",
          file: relPath,
          line,
          message: `In-place mutation of JSON.parse() variable "${varName}" followed by SQL UPDATE on a *_json column is forbidden. Fix: promote mutable lifecycle/state fields (status, epoch, counters) to typed STRICT SQL columns.`,
        });
      }
    }
  };

  const visit = (node) => {
    if (ts.isFunctionLike(node) && node.body) {
      inspectFnBody(node.body);
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return violations;
}

const LIFECYCLE_EXCLUSIVE_PRIMITIVES = new Set([
  "resetWorkerExecutionInTx",
  "failAllRunningRuns",
  "cancelPendingWorkerAskRelays",
  "settleWorkerAskRelayByAttentionItem",
  "clearHumanTurns",
]);

function isStoreReceiver(expr, sf) {
  const clean = unwrapExpr(expr);
  if (!clean) return false;
  if (ts.isIdentifier(clean)) return clean.text === "store";
  if (ts.isPropertyAccessExpression(clean)) return clean.name.text === "store";
  const raw = clean.getText(sf).trim();
  return raw === "store" || raw.endsWith(".store");
}

function isLiveHandlesReceiver(expr, sf) {
  const clean = unwrapExpr(expr);
  if (!clean) return false;
  if (ts.isIdentifier(clean)) return clean.text === "liveHandles";
  if (ts.isPropertyAccessExpression(clean)) return clean.name.text === "liveHandles";
  const raw = clean.getText(sf).trim();
  return raw === "liveHandles" || raw.endsWith(".liveHandles");
}

function checkWorkerLifecycleFanin(relPath, sf) {
  if (
    !relPath.startsWith("src/orchestration/") ||
    !relPath.endsWith(".ts") ||
    relPath === "src/orchestration/worker-lifecycle.ts"
  ) {
    return [];
  }
  const violations = [];
  const visit = (node) => {
    if (ts.isCallExpression(node)) {
      const callee = unwrapExpr(node.expression);
      const line = lineOf(sf, node.getStart(sf));
      if (callee && ts.isIdentifier(callee) && LIFECYCLE_EXCLUSIVE_PRIMITIVES.has(callee.text)) {
        violations.push({
          rule: "WORKER_LIFECYCLE_FANIN",
          file: relPath,
          line,
          message: `Direct call to lifecycle primitive \`${callee.text}(...)\` in ${relPath} bypasses unified worker lifecycle cleanup. Fix: route through \`WORKER_LIFECYCLE_POLICIES\` / helpers in \`src/orchestration/worker-lifecycle.ts\`.`,
        });
      } else if (callee && ts.isPropertyAccessExpression(callee)) {
        const name = callee.name.text;
        if (LIFECYCLE_EXCLUSIVE_PRIMITIVES.has(name)) {
          violations.push({
            rule: "WORKER_LIFECYCLE_FANIN",
            file: relPath,
            line,
            message: `Direct call to lifecycle primitive \`.${name}(...)\` in ${relPath} bypasses unified worker lifecycle cleanup. Fix: route through \`WORKER_LIFECYCLE_POLICIES\` / helpers in \`src/orchestration/worker-lifecycle.ts\`.`,
          });
        } else if (name === "dismissCoworker" && isStoreReceiver(callee.expression, sf)) {
          violations.push({
            rule: "WORKER_LIFECYCLE_FANIN",
            file: relPath,
            line,
            message: `Direct \`store.dismissCoworker(...)\` call in ${relPath} bypasses unified coworker teardown invariants (child subagent cascade, snapshot drop, attention dismissal, SkillSessionManager release). Fix: call \`teardownCoworkerLifecycleOp(...)\` in \`src/orchestration/worker-lifecycle.ts\`.`,
          });
        } else if (name === "abort" && isLiveHandlesReceiver(callee.expression, sf)) {
          violations.push({
            rule: "WORKER_LIFECYCLE_FANIN",
            file: relPath,
            line,
            message: `Direct \`liveHandles.abort(...)\` call in ${relPath} bypasses unified post-commit lifecycle fencing. Fix: route worker/workflow aborts through \`flushWorkerLifecyclePostCommit(...)\` in \`src/orchestration/worker-lifecycle.ts\`.`,
          });
        }
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return violations;
}

function checkContractsBrowserSafe(relPath, sf) {
  if (!relPath.startsWith("src/contracts/")) return [];
  const violations = [];
  const visit = (node) => {
    if (
      (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) &&
      node.moduleSpecifier &&
      ts.isStringLiteralLike(node.moduleSpecifier) &&
      node.moduleSpecifier.text.startsWith("node:")
    ) {
      violations.push({
        rule: "CONTRACTS_BROWSER_SAFE",
        file: relPath,
        line: lineOf(sf, node.getStart(sf)),
        message: `src/contracts/ must remain browser-safe and never import "${node.moduleSpecifier.text}"`,
      });
    } else if (
      ts.isImportEqualsDeclaration(node) &&
      ts.isExternalModuleReference(node.moduleReference) &&
      ts.isStringLiteralLike(node.moduleReference.expression) &&
      node.moduleReference.expression.text.startsWith("node:")
    ) {
      violations.push({
        rule: "CONTRACTS_BROWSER_SAFE",
        file: relPath,
        line: lineOf(sf, node.getStart(sf)),
        message: `src/contracts/ must remain browser-safe and never require "${node.moduleReference.expression.text}"`,
      });
    } else if (
      ts.isCallExpression(node) &&
      node.arguments.length >= 1 &&
      ts.isStringLiteralLike(node.arguments[0]) &&
      node.arguments[0].text.startsWith("node:")
    ) {
      const callee = unwrapExpr(node.expression);
      const isImportOrRequire =
        callee.kind === ts.SyntaxKind.ImportKeyword ||
        (ts.isIdentifier(callee) && callee.text === "require");
      if (isImportOrRequire) {
        violations.push({
          rule: "CONTRACTS_BROWSER_SAFE",
          file: relPath,
          line: lineOf(sf, node.getStart(sf)),
          message: `src/contracts/ must remain browser-safe and never load "${node.arguments[0].text}"`,
        });
      }
    } else if (ts.isPropertyAccessExpression(node)) {
      const receiver = unwrapExpr(node.expression);
      if (
        receiver &&
        ((ts.isIdentifier(receiver) && receiver.text === "Buffer") ||
          (ts.isPropertyAccessExpression(receiver) &&
            ts.isIdentifier(receiver.expression) &&
            receiver.expression.text === "globalThis" &&
            receiver.name.text === "Buffer"))
      ) {
        violations.push({
          rule: "CONTRACTS_BROWSER_SAFE",
          file: relPath,
          line: lineOf(sf, node.getStart(sf)),
          message:
            "src/contracts/ must remain browser-safe and never reference Node global Buffer; use TextEncoder / Uint8Array instead",
        });
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return violations;
}

const GLOBAL_HOST_OBJECTS = new Set(["globalThis", "window", "self", "global"]);

const ALLOWED_BARE_FETCH_FILES = new Set([
  "src/runtime/web-fetch-guard.ts",
  "src/runtime/trace-tap.ts",
]);

const NODE_BUILTIN_MODULE_NAMES = new Set([
  ...builtinModules.map((m) => m.replace(/^node:/, "")),
  "sqlite",
  "test",
]);

const GOVERNANCE_FORBIDDEN_GLOBALS = new Set(["process", "fetch", "WebSocket", "XMLHttpRequest"]);

function collectDeclaredValueNamesInNode(declName, out) {
  if (!declName) return;
  if (ts.isIdentifier(declName)) {
    out.add(declName.text);
  } else if (ts.isObjectBindingPattern(declName) || ts.isArrayBindingPattern(declName)) {
    for (const el of declName.elements) {
      if (ts.isBindingElement(el)) collectDeclaredValueNamesInNode(el.name, out);
    }
  }
}

function findGlobalValueReferences(sf, targetNames) {
  const hits = [];
  const scopes = [new Set()];

  const isLocallyDeclared = (name) => {
    for (let i = scopes.length - 1; i >= 0; i--) {
      if (scopes[i].has(name)) return true;
    }
    return false;
  };

  const registerScopeDeclarations = (container) => {
    const scope = scopes[scopes.length - 1];
    if (ts.isSourceFile(container) || ts.isBlock(container) || ts.isModuleBlock(container)) {
      for (const stmt of container.statements) {
        if (ts.isFunctionDeclaration(stmt) && stmt.name) {
          scope.add(stmt.name.text);
        } else if (ts.isClassDeclaration(stmt) && stmt.name) {
          scope.add(stmt.name.text);
        } else if (ts.isVariableStatement(stmt)) {
          for (const d of stmt.declarationList.declarations) {
            collectDeclaredValueNamesInNode(d.name, scope);
          }
        } else if (ts.isImportDeclaration(stmt) && stmt.importClause) {
          const cl = stmt.importClause;
          if (cl.name) scope.add(cl.name.text);
          if (cl.namedBindings) {
            if (ts.isNamespaceImport(cl.namedBindings)) {
              scope.add(cl.namedBindings.name.text);
            } else if (ts.isNamedImports(cl.namedBindings)) {
              for (const spec of cl.namedBindings.elements) {
                scope.add(spec.name.text);
              }
            }
          }
        }
      }
    } else if (ts.isFunctionLike(container)) {
      if (
        (ts.isFunctionExpression(container) || ts.isFunctionDeclaration(container)) &&
        container.name &&
        ts.isIdentifier(container.name)
      ) {
        scope.add(container.name.text);
      }
      for (const param of container.parameters) {
        collectDeclaredValueNamesInNode(param.name, scope);
      }
    } else if (ts.isCatchClause(container) && container.variableDeclaration) {
      collectDeclaredValueNamesInNode(container.variableDeclaration.name, scope);
    }
  };

  registerScopeDeclarations(sf);

  const isGlobalHostReceiver = (expr) => {
    const clean = unwrapExpr(expr);
    return Boolean(
      clean &&
        ts.isIdentifier(clean) &&
        GLOBAL_HOST_OBJECTS.has(clean.text) &&
        !isLocallyDeclared(clean.text),
    );
  };

  const visit = (node) => {
    if (ts.isTypeNode(node) || ts.isInterfaceDeclaration(node) || ts.isTypeAliasDeclaration(node)) {
      return;
    }

    const opensScope =
      node !== sf &&
      (ts.isBlock(node) ||
        ts.isModuleBlock(node) ||
        ts.isFunctionLike(node) ||
        ts.isCatchClause(node));
    if (opensScope) {
      scopes.push(new Set());
      registerScopeDeclarations(node);
    }

    if (ts.isPropertyAccessExpression(node) && isGlobalHostReceiver(node.expression)) {
      const member = node.name.text;
      if (targetNames.has(member)) {
        hits.push({
          name: member,
          access: `${unwrapExpr(node.expression).text}.${member}`,
          line: lineOf(sf, node.getStart(sf)),
        });
      }
    } else if (
      ts.isElementAccessExpression(node) &&
      isGlobalHostReceiver(node.expression) &&
      node.argumentExpression &&
      ts.isStringLiteralLike(node.argumentExpression) &&
      targetNames.has(node.argumentExpression.text)
    ) {
      const member = node.argumentExpression.text;
      hits.push({
        name: member,
        access: `${unwrapExpr(node.expression).text}["${member}"]`,
        line: lineOf(sf, node.getStart(sf)),
      });
    } else if (
      ts.isVariableDeclaration(node) &&
      ts.isObjectBindingPattern(node.name) &&
      node.initializer &&
      isGlobalHostReceiver(node.initializer)
    ) {
      const hostName = unwrapExpr(node.initializer).text;
      for (const el of node.name.elements) {
        const propNode = el.propertyName ?? el.name;
        const propName =
          ts.isIdentifier(propNode) || ts.isStringLiteralLike(propNode) ? propNode.text : null;
        if (propName && targetNames.has(propName)) {
          hits.push({
            name: propName,
            access: `{ ${propName} } = ${hostName}`,
            line: lineOf(sf, el.getStart(sf)),
          });
        }
      }
    } else if (
      ts.isIdentifier(node) &&
      targetNames.has(node.text) &&
      !isLocallyDeclared(node.text)
    ) {
      const parent = node.parent;
      const isNonValueSlot =
        (ts.isPropertyAccessExpression(parent) && parent.name === node) ||
        (ts.isPropertyAssignment(parent) && parent.name === node) ||
        ((ts.isMethodDeclaration(parent) ||
          ts.isPropertyDeclaration(parent) ||
          ts.isGetAccessorDeclaration(parent) ||
          ts.isSetAccessorDeclaration(parent) ||
          ts.isEnumMember(parent)) &&
          parent.name === node) ||
        ((ts.isVariableDeclaration(parent) ||
          ts.isParameter(parent) ||
          ts.isFunctionDeclaration(parent) ||
          ts.isFunctionExpression(parent) ||
          ts.isClassDeclaration(parent) ||
          ts.isClassExpression(parent) ||
          ts.isBindingElement(parent)) &&
          parent.name === node) ||
        ts.isImportSpecifier(parent) ||
        ts.isImportClause(parent) ||
        ts.isNamespaceImport(parent) ||
        ts.isImportEqualsDeclaration(parent) ||
        ts.isExportSpecifier(parent) ||
        ((ts.isLabeledStatement(parent) || ts.isBreakOrContinueStatement(parent)) &&
          parent.label === node) ||
        ts.isMetaProperty(parent);
      if (!isNonValueSlot) {
        hits.push({
          name: node.text,
          access: node.text,
          line: lineOf(sf, node.getStart(sf)),
        });
      }
    }

    ts.forEachChild(node, visit);
    if (opensScope) scopes.pop();
  };

  visit(sf);
  return hits;
}

function checkNoBareFetch(relPath, sf) {
  if (
    !relPath.startsWith("src/") ||
    relPath.startsWith("src/web/") ||
    ALLOWED_BARE_FETCH_FILES.has(relPath)
  ) {
    return [];
  }
  return findGlobalValueReferences(sf, new Set(["fetch"])).map((hit) => ({
    rule: "NO_BARE_FETCH",
    file: relPath,
    line: hit.line,
    message: `Direct reference to global fetch (${hit.access}) is forbidden in server/runtime code. Fix: use guardedWebFetch from src/runtime/web-fetch-guard.ts instead of bare fetch / globalThis.fetch.`,
  }));
}

function isForbiddenGovernanceModule(spec) {
  if (spec === "node:crypto") return false;
  if (spec.startsWith("node:")) return true;
  const bare = spec.replace(/^node:/, "");
  if (NODE_BUILTIN_MODULE_NAMES.has(bare)) return true;
  const rootSeg = bare.split("/")[0] ?? "";
  return !spec.startsWith(".") && NODE_BUILTIN_MODULE_NAMES.has(rootSeg);
}

function checkGovernanceZeroIo(relPath, sf) {
  if (!relPath.startsWith("src/governance/")) return [];
  const violations = [];
  const reportModule = (spec, pos) => {
    if (!isForbiddenGovernanceModule(spec)) return;
    violations.push({
      rule: "GOVERNANCE_ZERO_IO",
      file: relPath,
      line: lineOf(sf, pos),
      message: `src/governance/ must remain a zero-I/O pure functional plane and never import "${spec}" (only "node:crypto" is allowed). Fix: move file, environment, or network I/O into src/state/ or src/runtime/ and pass pure data into src/governance/.`,
    });
  };

  const visit = (node) => {
    if (
      (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) &&
      node.moduleSpecifier &&
      ts.isStringLiteralLike(node.moduleSpecifier)
    ) {
      reportModule(node.moduleSpecifier.text, node.getStart(sf));
    } else if (
      ts.isImportEqualsDeclaration(node) &&
      ts.isExternalModuleReference(node.moduleReference) &&
      ts.isStringLiteralLike(node.moduleReference.expression)
    ) {
      reportModule(node.moduleReference.expression.text, node.getStart(sf));
    } else if (
      ts.isCallExpression(node) &&
      node.arguments.length >= 1 &&
      ts.isStringLiteralLike(node.arguments[0])
    ) {
      const callee = unwrapExpr(node.expression);
      const isImportOrRequire =
        callee.kind === ts.SyntaxKind.ImportKeyword ||
        (ts.isIdentifier(callee) && callee.text === "require");
      if (isImportOrRequire) {
        reportModule(node.arguments[0].text, node.getStart(sf));
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);

  for (const hit of findGlobalValueReferences(sf, GOVERNANCE_FORBIDDEN_GLOBALS)) {
    violations.push({
      rule: "GOVERNANCE_ZERO_IO",
      file: relPath,
      line: hit.line,
      message: `src/governance/ must remain a zero-I/O pure functional plane and never access global "${hit.access}". Fix: move file, environment, or network I/O into src/state/ or src/runtime/ and pass pure data into src/governance/.`,
    });
  }

  return violations;
}

function auditSourceFile(relPath, sf, checker) {
  return [
    ...checkTransportRoundTrip(relPath, sf),
    ...checkEncodedSqlWrites(relPath, sf),
    ...checkTimersUnref(relPath, sf),
    ...checkFloatingAsyncCalls(relPath, sf, checker),
    ...checkNoJsonStateMutation(relPath, sf),
    ...checkWorkerLifecycleFanin(relPath, sf),
    ...checkContractsBrowserSafe(relPath, sf),
    ...checkNoBareFetch(relPath, sf),
    ...checkGovernanceZeroIo(relPath, sf),
  ];
}

export function auditFile(relPath, sourceText) {
  const { sf, checker } = createVirtualProgram(relPath, sourceText);
  return auditSourceFile(relPath, sf, checker);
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
      name: "ROUNDTRIP_JSON catches c.req.json() parsed variable not flowing into canRoundTripJson",
      file: "src/transport/service.ts",
      expectedRule: "ROUNDTRIP_JSON",
      code: `
        app.post("/api/v1/desk/topics", async (c) => {
          const body = schema.safeParse(await c.req.json().catch(() => undefined));
          if (!body.success || !canRoundTripJson({ dummy: true })) {
            return c.json({ error: { code: "invalid_request" } }, 400);
          }
          return c.json({ ok: true }, 200);
        });
      `,
    },
    {
      name: "ENCODED_SQL_TEXT catches unregistered non-raw TEXT column in db.ts CREATE TABLE DDL",
      file: "src/state/db.ts",
      expectedRule: "ENCODED_SQL_TEXT",
      code: `
        const schema = \`
          CREATE TABLE IF NOT EXISTS notes (
            id TEXT PRIMARY KEY NOT NULL,
            user_note TEXT NOT NULL
          ) STRICT;
        \`;
      `,
    },
    {
      name: "ENCODED_SQL_TEXT catches unregistered ALTER TABLE ADD COLUMN TEXT in db.ts",
      file: "src/state/db.ts",
      expectedRule: "ENCODED_SQL_TEXT",
      code: `
        db.exec("ALTER TABLE topics ADD COLUMN custom_note TEXT;");
      `,
    },
    {
      name: "ENCODED_SQL_TEXT catches unencoded INSERT into topics",
      file: "src/state/db.ts",
      expectedRule: "ENCODED_SQL_TEXT",
      code: `
        db.prepare(
          "INSERT OR IGNORE INTO topics (id, title) VALUES ('default', ?)",
        ).run("默认主题");
      `,
    },
    {
      name: "ENCODED_SQL_TEXT catches unencoded INSERT into session_mailbox",
      file: "src/state/mailbox-store.ts",
      expectedRule: "ENCODED_SQL_TEXT",
      code: `
        db.prepare(
          "INSERT INTO session_mailbox (target_thread_id, signal_kind, dedup_key, text, payload_json, created_at, updated_at) VALUES (?, 'human_turn', ?, ?, ?, ?, ?)",
        ).run(threadId, itemKey, text, payloadJson, now, now);
      `,
    },
    {
      name: "ENCODED_SQL_TEXT catches unencoded stmt(db, sql) INSERT into topics",
      file: "src/state/topic-store.ts",
      expectedRule: "ENCODED_SQL_TEXT",
      code: `
        stmt(
          this.db,
          "INSERT INTO topics (id, title, created_at, updated_at) VALUES (?, ?, ?, ?)",
        ).run(id, topic.title, now, now);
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
      name: "FLOATING_ASYNC catches bare unawaited PromiseLike expression statement",
      file: "src/orchestration/desk-coordinator.ts",
      expectedRule: "FLOATING_ASYNC",
      code: `
        async function work(): Promise<void> {}
        function trigger() {
          work();
        }
      `,
    },
    {
      name: "FLOATING_ASYNC catches unawaited PromiseLike concise arrow body in void callback",
      file: "src/orchestration/desk-coordinator.ts",
      expectedRule: "FLOATING_ASYNC",
      code: `
        async function work(): Promise<void> {}
        function runCb(cb: () => void) { cb(); }
        function trigger() {
          runCb(() => work());
        }
      `,
    },
    {
      name: "NO_JSON_STATE_MUTATION catches JSON.parse field mutation + UPDATE *_json loop",
      file: "src/state/mailbox-store.ts",
      expectedRule: "NO_JSON_STATE_MUTATION",
      code: `
        function cancelRelays(db, wid) {
          const rows = stmt(db, "SELECT id, payload_json FROM session_mailbox WHERE fingerprint = ?").all(wid);
          for (const row of rows) {
            const payload = JSON.parse(String(row.payload_json));
            payload.status = "canceled";
            stmt(db, "UPDATE session_mailbox SET payload_json = ? WHERE id = ?").run(JSON.stringify(payload), row.id);
          }
        }
      `,
    },
    {
      name: "WORKER_LIFECYCLE_FANIN catches direct resetWorkerExecutionInTx outside worker-lifecycle.ts",
      file: "src/orchestration/desk-actions.ts",
      expectedRule: "WORKER_LIFECYCLE_FANIN",
      code: `
        export function adHocReset(ctx: any, wid: string) {
          ctx.store.resetWorkerExecutionInTx(wid, { nextWorkerState: "paused" });
        }
      `,
    },
    {
      name: "WORKER_LIFECYCLE_FANIN catches direct store.dismissCoworker and liveHandles.abort outside worker-lifecycle.ts",
      file: "src/orchestration/checkpoint-fork-operations.ts",
      expectedRule: "WORKER_LIFECYCLE_FANIN",
      code: `
        export function adHocDiscard(ctx: any, wid: string) {
          ctx.store.dismissCoworker(wid);
          ctx.liveHandles.abort(wid, new Error("ad_hoc"));
        }
      `,
    },
    {
      name: "CONTRACTS_BROWSER_SAFE catches node:* import and Buffer. global inside src/contracts/",
      file: "src/contracts/tool-output.ts",
      expectedRule: "CONTRACTS_BROWSER_SAFE",
      code: `
        import { createHash } from "node:crypto";
        export const byteLen = (s: string) => Buffer.byteLength(s, "utf8");
        export const hash = (s: string) => createHash("sha256").update(s).digest("hex");
      `,
    },
    {
      name: "NO_BARE_FETCH catches historical options.fetchImpl ?? globalThis.fetch fallback in schedule-external-probe.ts",
      file: "src/runtime/schedule-external-probe.ts",
      expectedRule: "NO_BARE_FETCH",
      code: `
        export function createProbe(options: { fetchImpl?: typeof fetch } = {}) {
          const fetchImpl = options.fetchImpl ?? globalThis.fetch;
          return fetchImpl;
        }
      `,
    },
    {
      name: "NO_BARE_FETCH catches direct bare fetch(url) and destructured globalThis fetch in server code",
      file: "src/runtime/ad-hoc-http.ts",
      expectedRule: "NO_BARE_FETCH",
      code: `
        export async function loadFeed(url: string) {
          const { fetch: rawFetch } = globalThis;
          await rawFetch(url);
          return await fetch(url);
        }
      `,
    },
    {
      name: "GOVERNANCE_ZERO_IO catches historical node:fs import and process.env read in src/governance/workflow-presets.ts",
      file: "src/governance/workflow-presets.ts",
      expectedRule: "GOVERNANCE_ZERO_IO",
      code: `
        import { existsSync, readFileSync } from "node:fs";
        import path from "node:path";
        export function resolveGlobalDir(env = process.env) {
          const dir = env.DESK_GLOBAL_WORKFLOWS_DIR ?? "/tmp";
          return existsSync(dir) ? readFileSync(path.join(dir, "a.yaml"), "utf8") : "";
        }
      `,
    },
    {
      name: "GOVERNANCE_ZERO_IO catches bare Node builtin require/dynamic-import and globalThis.process in src/governance/",
      file: "src/governance/sneaky-io.ts",
      expectedRule: "GOVERNANCE_ZERO_IO",
      code: `
        export async function readHost() {
          const os = await import("os");
          return [os, globalThis.process.cwd()];
        }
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
      name: "ROUNDTRIP_JSON allows intermediate variable flowing from c.req.json() into canRoundTripJson",
      file: "src/transport/service.ts",
      code: `
        app.post("/api/v1/desk/attention/:id/resolve", async (c) => {
          const raw = await c.req.json().catch(() => undefined);
          const body = schema.safeParse(raw);
          if (!body.success || !canRoundTripJson(body.data)) {
            return c.json({ error: { code: "invalid_request" } }, 400);
          }
          return c.json({ ok: true }, 200);
        });
      `,
    },
    {
      name: "ENCODED_SQL_TEXT allows registered encoded and raw TEXT columns in db.ts DDL",
      file: "src/state/db.ts",
      code: `
        const schema = \`
          CREATE TABLE IF NOT EXISTS topics (
            id TEXT PRIMARY KEY NOT NULL,
            title TEXT NOT NULL,
            created_at TEXT NOT NULL
          ) STRICT;
        \`;
      `,
    },
    {
      name: "ENCODED_SQL_TEXT allows encodeText-bound INSERT and UPDATE",
      file: "src/state/topic-store.ts",
      code: `
        db.prepare(
          "INSERT INTO topics (id, title, created_at, updated_at) VALUES (?, ?, ?, ?)",
        ).run(id, encodeText(title), now, now);
        db.prepare("UPDATE topics SET title = ? WHERE id = ?")
          .run(encodeText("Title"), topicId);
        db.prepare(
          "INSERT INTO session_mailbox (target_thread_id, signal_kind, dedup_key, text, payload_json, created_at, updated_at) VALUES (?, 'human_turn', ?, ?, ?, ?, ?)",
        ).run(threadId, itemKey, encodeText(text), payloadJson, now, now);
        stmt(
          this.db,
          "INSERT INTO topics (id, title, created_at, updated_at) VALUES (?, ?, ?, ?)",
        ).run(id, encodeText(topic.title), now, now);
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
      name: "NO_JSON_STATE_MUTATION allows typed STRICT column UPDATE and schema-validated JSON replacement",
      file: "src/state/mailbox-store.ts",
      code: `
        function cancelRelays(db, wid, ts) {
          stmt(db, "UPDATE worker_ask_relays SET status = 'canceled', updated_at = ? WHERE worker_session_id = ?").run(ts, wid);
        }
      `,
    },
    {
      name: "FLOATING_ASYNC allows runGuarded wrapper, awaited calls, and .catch()",
      file: "src/orchestration/desk-coordinator.ts",
      code: `
        async function work(): Promise<void> {}
        function scheduleWork() {
          setImmediate(() => this.runGuarded("bg", () => this.runWorkerInBackground("w1", "task")));
          void this.runWorkerInBackground("w2", "task").catch(() => {});
          work().catch(() => {});
        }
        async function awaitedWork() {
          await work();
        }
      `,
    },
    {
      name: "WORKER_LIFECYCLE_FANIN allows canonical primitives inside worker-lifecycle.ts and effect-interpreter.ts",
      file: "src/orchestration/worker-lifecycle.ts",
      code: `
        export function canonicalTeardown(ctx: any, wid: string) {
          ctx.store.resetWorkerExecutionInTx(wid, { clearQueuedHumanTurns: true });
          ctx.store.dismissCoworker(wid);
          ctx.liveHandles.abort(wid, new Error("canonical"));
        }
      `,
    },
    {
      name: "WORKER_LIFECYCLE_FANIN allows handlers.dismissCoworker forwarding and liveHandles.abortAll",
      file: "src/orchestration/role-tool-bindings.ts",
      code: `
        export function bindHandlers(handlers: any, liveHandles: any, raw: unknown) {
          liveHandles.abortAll(new Error("shutdown"));
          return handlers.dismissCoworker?.(raw);
        }
      `,
    },
    {
      name: "CONTRACTS_BROWSER_SAFE allows TextEncoder UTF-8 calculation in src/contracts/",
      file: "src/contracts/tool-output.ts",
      code: `
        const encoder = new TextEncoder();
        export const utf8ByteLength = (text: string): number => encoder.encode(text).length;
      `,
    },
    {
      name: "NO_BARE_FETCH allows canonical web-fetch-guard.ts, trace-tap.ts, Hono app.fetch property, and typeof fetch type queries",
      file: "src/transport/server.ts",
      code: `
        export interface ForwardOpts {
          readonly fetchImpl?: typeof fetch;
        }
        export function mountServer(serve: any, service: { app: { fetch: typeof fetch } }) {
          return serve({ fetch: service.app.fetch, hostname: "127.0.0.1", port: 0 });
        }
      `,
    },
    {
      name: "NO_BARE_FETCH allows globalThis.fetch inside canonical src/runtime/web-fetch-guard.ts",
      file: "src/runtime/web-fetch-guard.ts",
      code: `
        export async function guarded(url: string, fetchImpl = globalThis.fetch) {
          return await fetchImpl(url, { redirect: "manual" });
        }
      `,
    },
    {
      name: "GOVERNANCE_ZERO_IO allows pure in-memory node:crypto hashing inside src/governance/",
      file: "src/governance/turn-kernel.ts",
      code: `
        import { createHash } from "node:crypto";
        export const digestHex = (raw: string): string => createHash("sha256").update(raw).digest("hex");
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
  process.exit(0);
}

const files = walkTsFiles(SRC_DIR).sort();
const tsconfigPath = path.join(ROOT, "tsconfig.json");
const parsedTsconfig = ts.parseJsonConfigFileContent(
  ts.readConfigFile(tsconfigPath, ts.sys.readFile).config,
  ts.sys,
  ROOT,
);
const program = ts.createProgram({
  rootNames: parsedTsconfig.fileNames,
  options: { ...parsedTsconfig.options, noEmit: true, skipLibCheck: true },
});
const checker = program.getTypeChecker();

const allViolations = [];
for (const abs of files) {
  const rel = toPosix(abs);
  const sf = program.getSourceFile(abs);
  if (sf) {
    allViolations.push(...auditSourceFile(rel, sf, checker));
  } else {
    allViolations.push(...auditFile(rel, readFileSync(abs, "utf8")));
  }
}

if (allViolations.length > 0) {
  console.error(`🔴 RED — Runtime invariant violations (${allViolations.length}):`);
  for (const v of allViolations) {
    console.error(`  ❌ [${v.rule}] ${v.file}:${v.line} — ${v.message}`);
  }
  process.exitCode = 1;
} else {
  console.log(
    `🟢 GREEN — Runtime invariants OK (${files.length} files: ROUNDTRIP_JSON, ENCODED_SQL_TEXT, TIMER_UNREF, FLOATING_ASYNC, NO_JSON_STATE_MUTATION, WORKER_LIFECYCLE_FANIN, CONTRACTS_BROWSER_SAFE, NO_BARE_FETCH, GOVERNANCE_ZERO_IO)`,
  );
}
