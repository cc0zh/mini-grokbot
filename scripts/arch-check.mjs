import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const SRC_DIR = path.join(ROOT, "src");
const VERIFY_CASES_DIR = path.join(ROOT, "scripts", "verify", "cases");
const VERIFY_PBT_DIR = path.join(ROOT, "scripts", "verify", "pbt");
const VERIFY_FORMAL_DIR = path.join(ROOT, "scripts", "verify", "formal");
const PBT_HARNESS_REL = "scripts/verify/pbt-harness.mjs";
const BANNED_PBT_MOCK_IDENTIFIER_RE =
  /^(?:fauxProvider|fauxAssistantMessage|DESK_MOCK_.*|mock|faux|(?:mock|faux)[A-Z_].*|.*(?:Mock|Faux)(?:[A-Z0-9_].*)?)$/;
const SNAPSHOT_PATH = path.join(ROOT, "arch.snapshot.json");
const TOKENS_CSS_PATH = path.join(SRC_DIR, "web", "tokens.css");
const PACKAGE_JSON_PATH = path.join(ROOT, "package.json");

const TOKEN_KEYS = [
  "--shell",
  "--surface-0",
  "--surface-1",
  "--surface-2",
  "--foreground",
  "--muted-foreground",
  "--faint-foreground",
  "--primary",
  "--attention-dot",
  "--success",
  "--warning",
  "--destructive",
  "--border",
];

const MAX_SOURCE_LINES = 1100;
const WARN_SOURCE_LINES = 950;
const MAX_NON_CONTRACTS_EXPORTS = 15;
const MAX_FN_BRANCHES = 20;
const MAX_FILE_BRANCHES = 120;
const SHIM_MAX_LINES = 40;
const SHIM_MAX_BRANCHES = 2;
const SRC_ENTRYPOINTS = new Set([
  "src/transport/server.ts",
  "src/transport/service.ts",
  "src/contracts/index.ts",
  "src/web/main.tsx",
]);

// Directory IS the architecture: top-level folder under src/ defines the plane.
const classifyPlane = (relPath) => relPath.split("/")[1] ?? "unknown";

// Allowed cross-plane VALUE import matrix (same-plane imports are always allowed).
const ALLOWED_EDGES = {
  contracts: new Set([]),
  governance: new Set(["contracts"]),
  runtime: new Set(["contracts", "governance"]),
  state: new Set(["contracts"]),
  orchestration: new Set(["contracts", "state", "governance"]),
  transport: new Set(["contracts", "state", "orchestration", "runtime", "governance"]),
  web: new Set(["contracts"]),
};

// Black-box boundary for verify cases: only public entry points may be imported from dist/.
const ALLOWED_VERIFY_DIST_TARGETS = new Set([
  "dist/transport/service.js",
  "dist/contracts/index.js",
]);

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

const toPosix = (p) => path.relative(ROOT, p).split(path.sep).join("/");

function resolveImport(fromFile, specifier) {
  if (!specifier.startsWith(".")) return null;
  const base = path.resolve(path.dirname(fromFile), specifier);
  const stripped = base.replace(/\.[cm]?js$/, "");
  for (const candidate of [
    base,
    `${stripped}.ts`,
    `${stripped}.tsx`,
    path.join(stripped, "index.ts"),
    path.join(stripped, "index.tsx"),
  ]) {
    if (existsSync(candidate) && statSync(candidate).isFile()) {
      return toPosix(candidate);
    }
  }
  return null;
}

function parseSource(filePath) {
  const text = readFileSync(filePath, "utf8");
  const kind = filePath.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS;
  return { text, sf: ts.createSourceFile(filePath, text, ts.ScriptTarget.Latest, true, kind) };
}

function collectImports(filePath, sf) {
  const imports = [];
  const externalSpecifiers = [];
  for (const stmt of sf.statements) {
    if (ts.isImportDeclaration(stmt) && ts.isStringLiteral(stmt.moduleSpecifier)) {
      const spec = stmt.moduleSpecifier.text;
      const clause = stmt.importClause;
      const isTypeOnly = Boolean(
        clause?.isTypeOnly ||
          (!clause?.name &&
            clause?.namedBindings &&
            ts.isNamedImports(clause.namedBindings) &&
            clause.namedBindings.elements.length > 0 &&
            clause.namedBindings.elements.every((el) => el.isTypeOnly)),
      );
      const target = resolveImport(filePath, spec);
      if (target) imports.push({ target, isTypeOnly });
      else if (!spec.startsWith(".")) externalSpecifiers.push(spec);
    } else if (
      ts.isExportDeclaration(stmt) &&
      stmt.moduleSpecifier &&
      ts.isStringLiteral(stmt.moduleSpecifier)
    ) {
      const spec = stmt.moduleSpecifier.text;
      const target = resolveImport(filePath, spec);
      if (target) imports.push({ target, isTypeOnly: Boolean(stmt.isTypeOnly) });
      else if (!spec.startsWith(".")) externalSpecifiers.push(spec);
    }
  }
  const visitDynamic = (node) => {
    if (
      ts.isCallExpression(node) &&
      node.expression.kind === ts.SyntaxKind.ImportKeyword &&
      node.arguments.length > 0 &&
      ts.isStringLiteral(node.arguments[0])
    ) {
      const spec = node.arguments[0].text;
      const target = resolveImport(filePath, spec);
      if (target) imports.push({ target, isTypeOnly: false });
      else if (!spec.startsWith(".")) externalSpecifiers.push(spec);
    }
    ts.forEachChild(node, visitDynamic);
  };
  visitDynamic(sf);
  return { imports, externalSpecifiers };
}

function hasExportModifier(node) {
  return Boolean(
    ts.canHaveModifiers(node) &&
      ts.getModifiers(node)?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword),
  );
}

function countExports(sf) {
  let count = 0;
  for (const stmt of sf.statements) {
    if (ts.isExportAssignment(stmt)) {
      count += 1;
      continue;
    }
    if (ts.isExportDeclaration(stmt)) {
      if (stmt.exportClause && ts.isNamedExports(stmt.exportClause)) {
        count += stmt.exportClause.elements.length;
      } else {
        count += 1;
      }
      continue;
    }
    if (!hasExportModifier(stmt)) continue;
    if (ts.isVariableStatement(stmt)) {
      count += stmt.declarationList.declarations.length;
    } else {
      count += 1;
    }
  }
  return count;
}

function isBranchNode(node) {
  if (
    ts.isIfStatement(node) ||
    ts.isConditionalExpression(node) ||
    ts.isForStatement(node) ||
    ts.isForInStatement(node) ||
    ts.isForOfStatement(node) ||
    ts.isWhileStatement(node) ||
    ts.isDoStatement(node) ||
    ts.isCatchClause(node) ||
    ts.isCaseClause(node)
  ) {
    return true;
  }
  if (ts.isBinaryExpression(node)) {
    const op = node.operatorToken.kind;
    return (
      op === ts.SyntaxKind.AmpersandAmpersandToken ||
      op === ts.SyntaxKind.BarBarToken ||
      op === ts.SyntaxKind.QuestionQuestionToken
    );
  }
  return false;
}

function getFunctionLabel(node, sf) {
  const line = sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
  if (node.name && ts.isIdentifier(node.name)) return `${node.name.text}@L${line}`;
  if (ts.isVariableDeclaration(node.parent) && ts.isIdentifier(node.parent.name)) {
    return `${node.parent.name.text}@L${line}`;
  }
  if (ts.isPropertyAssignment(node.parent) && ts.isIdentifier(node.parent.name)) {
    return `${node.parent.name.text}@L${line}`;
  }
  return `<anon>@L${line}`;
}

function analyzeBranches(sf) {
  let fileBranches = 0;
  const heavyFunctions = [];

  const countFnOwnBranches = (fnNode) => {
    let branches = 0;
    const walkBody = (node) => {
      if (node !== fnNode && ts.isFunctionLike(node)) return;
      if (isBranchNode(node)) branches += 1;
      ts.forEachChild(node, walkBody);
    };
    if (fnNode.body) walkBody(fnNode.body);
    return branches;
  };

  const visit = (node) => {
    if (isBranchNode(node)) fileBranches += 1;
    if (ts.isFunctionLike(node) && node.body) {
      const fnBranches = countFnOwnBranches(node);
      if (fnBranches > MAX_FN_BRANCHES) {
        heavyFunctions.push({ label: getFunctionLabel(node, sf), branches: fnBranches });
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return { fileBranches, heavyFunctions };
}

function collectSqlWriteTables(sf, knownTables) {
  const written = new Set();
  const inspectText = (sql) => {
    for (const re of [
      /\bINSERT(?:\s+OR\s+(?:IGNORE|REPLACE|ABORT|FAIL|ROLLBACK))?\s+INTO\s+([a-zA-Z0-9_]+)/gi,
      /\bUPDATE\s+([a-zA-Z0-9_]+)\s+SET\b/gi,
      /\bDELETE\s+FROM\s+([a-zA-Z0-9_]+)/gi,
    ]) {
      for (const m of sql.matchAll(re)) {
        const tbl = m[1].toLowerCase();
        if (knownTables.has(tbl)) written.add(tbl);
      }
    }
  };
  const visit = (node) => {
    if (ts.isStringLiteralLike(node)) {
      inspectText(node.text);
    } else if (ts.isTemplateExpression(node)) {
      let combined = node.head.text;
      for (const span of node.templateSpans) combined += `__EXPR__${span.literal.text}`;
      inspectText(combined);
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return written;
}

function findCycles(graph) {
  const visited = new Set();
  const stack = new Set();
  const pathStack = [];
  const cycles = [];

  function dfs(node) {
    visited.add(node);
    stack.add(node);
    pathStack.push(node);
    for (const next of graph.get(node) ?? []) {
      if (!visited.has(next)) {
        dfs(next);
      } else if (stack.has(next)) {
        const idx = pathStack.indexOf(next);
        cycles.push([...pathStack.slice(idx), next].join(" -> "));
      }
    }
    pathStack.pop();
    stack.delete(node);
  }

  for (const node of [...graph.keys()].sort()) {
    if (!visited.has(node)) dfs(node);
  }
  return cycles;
}

function extractContractsMeta(sf) {
  const enums = {};
  const endpoints = [];
  const sseEvents = [];

  const getStringArray = (node) => {
    if (!node || !ts.isArrayLiteralExpression(node)) return null;
    const vals = [];
    for (const el of node.elements) {
      if (ts.isStringLiteral(el)) vals.push(el.text);
      else return null;
    }
    return vals;
  };

  for (const stmt of sf.statements) {
    if (!ts.isVariableStatement(stmt)) continue;
    for (const decl of stmt.declarationList.declarations) {
      if (!ts.isIdentifier(decl.name) || !decl.initializer) continue;
      const name = decl.name.text;
      let init = decl.initializer;
      while (ts.isAsExpression(init) || ts.isSatisfiesExpression(init)) init = init.expression;

      if (
        ts.isCallExpression(init) &&
        ts.isPropertyAccessExpression(init.expression) &&
        init.expression.name.text === "enum" &&
        init.arguments.length === 1
      ) {
        const vals = getStringArray(init.arguments[0]);
        if (vals) enums[name] = vals;
      }

      if (name === "deskSseEvents" && ts.isObjectLiteralExpression(init)) {
        for (const prop of init.properties) {
          if (ts.isPropertyAssignment(prop)) {
            const key = ts.isStringLiteral(prop.name)
              ? prop.name.text
              : ts.isIdentifier(prop.name)
                ? prop.name.text
                : null;
            if (key) sseEvents.push(key);
          }
        }
      }

      if (name === "httpEndpoints" && ts.isObjectLiteralExpression(init)) {
        for (const prop of init.properties) {
          if (!ts.isPropertyAssignment(prop)) continue;
          const epName = ts.isIdentifier(prop.name) ? prop.name.text : null;
          let obj = prop.initializer;
          while (ts.isAsExpression(obj) || ts.isSatisfiesExpression(obj)) obj = obj.expression;
          if (!epName || !ts.isObjectLiteralExpression(obj)) continue;
          let method = "";
          let routePath = "";
          for (const field of obj.properties) {
            if (!ts.isPropertyAssignment(field) || !ts.isIdentifier(field.name)) continue;
            if (field.name.text === "method" && ts.isStringLiteral(field.initializer)) {
              method = field.initializer.text;
            }
            if (field.name.text === "path" && ts.isStringLiteral(field.initializer)) {
              routePath = field.initializer.text;
            }
          }
          if (method && routePath) endpoints.push(`${method} ${routePath} (${epName})`);
        }
      }
    }
  }
  return { enums, endpoints: endpoints.sort(), sseEvents: sseEvents.sort() };
}

function extractDbMeta(text) {
  const versionMatch = /const\s+(?:schemaVersion|SCHEMA_VERSION)\s*=\s*(\d+)/.exec(text);
  const schemaVersion = versionMatch ? Number(versionMatch[1]) : null;
  const tables = [...text.matchAll(/CREATE\s+TABLE\s+IF\s+NOT\s+EXISTS\s+([a-zA-Z0-9_]+)/g)]
    .map((m) => m[1])
    .sort();
  return { schemaVersion, tables };
}

const TOOL_LITERAL_FORBIDDEN_FILES = new Set([
  "src/contracts/domain.ts",
  "src/governance/capabilities.ts",
  "src/governance/tool-gate.ts",
  "src/runtime/context-telemetry.ts",
  "src/runtime/desk-formatters.ts",
  "src/runtime/agent-turn-driver.ts",
  "src/state/receipt-store.ts",
  "src/orchestration/session-turn-engine.ts",
]);

// Frozen kernel modules: open for extension via RoleSpec / ToolHandlerMap / PromptEnvelope hooks,
// closed to direct feature-module imports so new features cannot re-couple into the core engine.
const FROZEN_KERNEL_ALLOWED_IMPORTS = new Map([
  [
    "src/orchestration/session-turn-engine.ts",
    new Set([
      "src/contracts/index.ts",
      "src/governance/execution-policies.ts",
      "src/governance/turn-kernel.ts",
      "src/orchestration/desk-actions.ts",
      "src/orchestration/desk-types.ts",
      "src/orchestration/effect-interpreter.ts",
      "src/orchestration/role-specs.ts",
      "src/orchestration/run-watchdog.ts",
      "src/orchestration/session-checkpoint.ts",
      "src/orchestration/session-mailbox.ts",
      "src/orchestration/turn-trace-recorder.ts",
    ]),
  ],
  [
    "src/runtime/agent-turn-driver.ts",
    new Set([
      "src/contracts/index.ts",
      "src/governance/capabilities.ts",
      "src/governance/tool-gate.ts",
      "src/runtime/desk-context.ts",
      "src/runtime/model-config.ts",
      "src/runtime/session-loop.ts",
      "src/runtime/tools.ts",
      "src/runtime/trace-tap.ts",
      "src/runtime/web-capabilities.ts",
    ]),
  ],
]);

function unwrapObjectLiteral(expr) {
  let cur = expr;
  while (cur) {
    if (
      ts.isSatisfiesExpression(cur) ||
      ts.isAsExpression(cur) ||
      ts.isParenthesizedExpression(cur)
    ) {
      cur = cur.expression;
      continue;
    }
    if (ts.isCallExpression(cur) && cur.arguments.length === 1) {
      cur = cur.arguments[0];
      continue;
    }
    break;
  }
  return cur && ts.isObjectLiteralExpression(cur) ? cur : null;
}

function extractToolCatalogMeta(sf) {
  const tools = [];
  const toolIds = [];
  const secretaryControl = [];
  const secretaryAll = [];
  const workerAll = [];

  const visit = (node) => {
    if (
      ts.isVariableDeclaration(node) &&
      ts.isIdentifier(node.name) &&
      node.name.text === "TOOL_CATALOG" &&
      node.initializer
    ) {
      const obj = unwrapObjectLiteral(node.initializer);
      if (obj) {
        for (const prop of obj.properties) {
          if (!ts.isPropertyAssignment(prop)) continue;
          const toolKey = ts.isIdentifier(prop.name)
            ? prop.name.text
            : ts.isStringLiteral(prop.name)
              ? prop.name.text
              : null;
          if (!toolKey) continue;
          toolIds.push(toolKey);
          const entry = unwrapObjectLiteral(prop.initializer);
          let risk = "unknown";
          let controlPlaneGroup = null;
          let hasCapabilityPack = false;
          let workerBuiltIn = false;
          if (entry) {
            for (const f of entry.properties) {
              if (!ts.isPropertyAssignment(f) || !ts.isIdentifier(f.name)) continue;
              const fname = f.name.text;
              if (fname === "risk" && ts.isStringLiteral(f.initializer)) {
                risk = f.initializer.text;
              } else if (fname === "controlPlaneGroup" && ts.isStringLiteral(f.initializer)) {
                controlPlaneGroup = f.initializer.text;
              } else if (fname === "capabilityPack" && ts.isStringLiteral(f.initializer)) {
                hasCapabilityPack = true;
              } else if (
                fname === "workerBuiltIn" &&
                f.initializer.kind === ts.SyntaxKind.TrueKeyword
              ) {
                workerBuiltIn = true;
              }
            }
          }
          tools.push(`${toolKey} (${risk})`);
          if (controlPlaneGroup === "control") secretaryControl.push(toolKey);
          if (controlPlaneGroup !== null) secretaryAll.push(toolKey);
          if (hasCapabilityPack || workerBuiltIn) workerAll.push(toolKey);
        }
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return {
    tools: tools.sort(),
    toolIds,
    derivedEnums: {
      secretaryControlToolIdSchema: secretaryControl,
      secretaryToolIdSchema: secretaryAll,
      workerToolIdSchema: workerAll,
    },
  };
}

function extractRegistryToolKeys(sf) {
  const keys = [];
  const visit = (node) => {
    if (
      ts.isVariableDeclaration(node) &&
      ts.isIdentifier(node.name) &&
      node.name.text === "TOOL_REGISTRY" &&
      node.initializer
    ) {
      const obj = unwrapObjectLiteral(node.initializer);
      if (obj) {
        for (const prop of obj.properties) {
          if (!ts.isPropertyAssignment(prop)) continue;
          const toolKey = ts.isIdentifier(prop.name)
            ? prop.name.text
            : ts.isStringLiteral(prop.name)
              ? prop.name.text
              : null;
          if (toolKey) keys.push(toolKey);
        }
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return keys;
}

function extractTokensCss() {
  if (!existsSync(TOKENS_CSS_PATH)) return { light: {}, dark: {} };
  const css = readFileSync(TOKENS_CSS_PATH, "utf8").replace(/\r\n/g, "\n");
  const parseBlock = (pattern) => {
    const match = pattern.exec(css);
    const out = {};
    if (!match) return out;
    for (const lineMatch of match[1].matchAll(/^\s*(--[a-z0-9-]+)\s*:\s*([^;]+);/gm)) {
      out[lineMatch[1]] = lineMatch[2].trim();
    }
    return out;
  };
  return {
    dark: parseBlock(/\[data-theme="dark"\][)\s]*\{([\s\S]*?)\n\}/),
    light: parseBlock(/\[data-theme="light"\][)\s]*\{([\s\S]*?)\n\}/),
  };
}

function analyze() {
  const files = walkTsFiles(SRC_DIR).sort();
  const valueGraph = new Map();
  const incomingImports = new Map();
  const planesSet = new Set();
  const planeEdgesSet = new Set();
  const violations = [];
  const warnings = [];
  const parsedSources = [];

  const contractsMeta = { enums: {}, endpoints: [], sseEvents: [] };
  let dbMeta = { schemaVersion: null, tables: [] };
  let toolsMeta = [];
  let catalogToolIds = [];
  let registryToolIds = [];

  for (const abs of files) {
    const rel = toPosix(abs);
    const fromPlane = classifyPlane(rel);
    planesSet.add(fromPlane);
    if (!incomingImports.has(rel)) incomingImports.set(rel, 0);

    const { text, sf } = parseSource(abs);
    parsedSources.push({ rel, fromPlane, text, sf });

    const lineCount = text.split(/\r?\n/).length;
    if (lineCount > MAX_SOURCE_LINES) {
      violations.push(`[LINE_LIMIT] ${rel} has ${lineCount} lines (max ${MAX_SOURCE_LINES})`);
    } else if (lineCount > WARN_SOURCE_LINES) {
      warnings.push(
        `[LINE_WARN] ${rel} has ${lineCount} lines (warn > ${WARN_SOURCE_LINES}, max ${MAX_SOURCE_LINES})`,
      );
    }
    if (rel.startsWith("src/contracts/")) {
      const part = extractContractsMeta(sf);
      Object.assign(contractsMeta.enums, part.enums);
      contractsMeta.endpoints.push(...part.endpoints);
      contractsMeta.sseEvents.push(...part.sseEvents);
    }
    if (rel === "src/contracts/tool-catalog.ts") {
      const cat = extractToolCatalogMeta(sf);
      toolsMeta = cat.tools;
      catalogToolIds = cat.toolIds;
      Object.assign(contractsMeta.enums, cat.derivedEnums);
    }
    if (rel === "src/state/db.ts") dbMeta = extractDbMeta(text);
    if (rel === "src/runtime/tools.ts") registryToolIds = extractRegistryToolKeys(sf);

    if (
      rel === "src/orchestration/session-turn-engine.ts" ||
      rel === "src/orchestration/session-mailbox.ts" ||
      rel === "src/orchestration/session-handoff.ts"
    ) {
      const checkColorblind = (node) => {
        if (
          ts.isStringLiteral(node) &&
          (node.text === "secretary" ||
            node.text === "standalone" ||
            node.text === "worker" ||
            node.text === "coworker" ||
            node.text === "subagent")
        ) {
          const line = sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
          violations.push(
            `[ROLE_COLORBLIND_ENGINE] ${rel}:${line} contains role literal "${node.text}". Fix: move role-specific behavior into src/orchestration/role-specs.ts (RoleCapabilities) instead of branching on role literals.`,
          );
        }
        ts.forEachChild(node, checkColorblind);
      };
      checkColorblind(sf);
    }

    if (rel === "src/runtime/project-exec.ts") {
      const checkNoShell = (node) => {
        if (
          ts.isPropertyAssignment(node) &&
          ts.isIdentifier(node.name) &&
          node.name.text === "shell" &&
          node.initializer.kind !== ts.SyntaxKind.FalseKeyword
        ) {
          const line = sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
          violations.push(
            `[FAIL_SAFE_EXEC] ${rel}:${line} must enforce shell: false (shell execution is forbidden)`,
          );
        }
        ts.forEachChild(node, checkNoShell);
      };
      checkNoShell(sf);
    }

    if (fromPlane !== "contracts") {
      const exportCount = countExports(sf);
      if (exportCount > MAX_NON_CONTRACTS_EXPORTS) {
        violations.push(
          `[EXPORT_CAP] ${rel} exports ${exportCount} symbols (max ${MAX_NON_CONTRACTS_EXPORTS})`,
        );
      }
    }

    const { fileBranches, heavyFunctions } = analyzeBranches(sf);
    if (fileBranches > MAX_FILE_BRANCHES) {
      violations.push(
        `[FILE_BRANCH_CAP] ${rel} has ${fileBranches} branches (max ${MAX_FILE_BRANCHES})`,
      );
    }
    for (const fn of heavyFunctions) {
      violations.push(
        `[FN_BRANCH_CAP] ${rel} ${fn.label} has ${fn.branches} branches (max ${MAX_FN_BRANCHES})`,
      );
    }
    if (
      fromPlane !== "contracts" &&
      !SRC_ENTRYPOINTS.has(rel) &&
      lineCount < SHIM_MAX_LINES &&
      fileBranches <= SHIM_MAX_BRANCHES
    ) {
      violations.push(
        `[ANTI_SHIM] ${rel} (${lineCount} lines, ${fileBranches} branches) is a thin shim (<${SHIM_MAX_LINES}L & <=${SHIM_MAX_BRANCHES} branches)`,
      );
    }

    const { imports, externalSpecifiers } = collectImports(abs, sf);
    for (const ext of externalSpecifiers) {
      if (ext.startsWith("@earendil-works/pi-") && fromPlane !== "runtime") {
        violations.push(
          `[SDK_ISOLATION] ${rel} (${fromPlane}) imports ${ext} outside src/runtime/`,
        );
      }
      if (
        ext === "node:sqlite" &&
        fromPlane === "orchestration" &&
        rel !== "src/orchestration/desk-coordinator.ts"
      ) {
        violations.push(
          `[STATE_ENCAPSULATION] ${rel} imports node:sqlite directly. Fix: add a method on DeskStore (src/state/desk-store.ts) and call it instead.`,
        );
      }
    }

    const frozenAllowed = FROZEN_KERNEL_ALLOWED_IMPORTS.get(rel);
    const valTargets = [];
    for (const { target, isTypeOnly } of imports) {
      if (frozenAllowed && !frozenAllowed.has(target)) {
        violations.push(
          `[FROZEN_KERNEL_IMPORTS] ${rel} imports feature module ${target}. Fix: wire feature logic through RoleSpec lifecycle hooks or ToolHandlerMap instead of modifying the frozen turn engine/driver.`,
        );
      }
      incomingImports.set(target, (incomingImports.get(target) ?? 0) + 1);
      const toPlane = classifyPlane(target);
      if (isTypeOnly) {
        if (fromPlane !== toPlane && !(ALLOWED_EDGES[fromPlane]?.has(toPlane) ?? false)) {
          violations.push(
            `[TYPE_PLANE_LEAK] ${rel} (${fromPlane}) -> type-only ${target} (${toPlane}) forbidden`,
          );
        }
        continue;
      }
      valTargets.push(target);
      if (fromPlane === toPlane) continue;

      const allowed = ALLOWED_EDGES[fromPlane]?.has(toPlane) ?? false;
      if (!allowed) {
        violations.push(`[ARCH] ${rel} (${fromPlane}) -> ${target} (${toPlane}) forbidden`);
      } else {
        planeEdgesSet.add(`${fromPlane} -> ${toPlane}`);
      }
    }
    valueGraph.set(rel, valTargets);
  }

  for (const [rel, count] of [...incomingImports.entries()].sort(([a], [b]) =>
    a.localeCompare(b),
  )) {
    if (count === 0 && !SRC_ENTRYPOINTS.has(rel)) {
      violations.push(`[DEAD_FILE] ${rel} has 0 incoming imports in src/`);
    }
  }

  const knownTables = new Set(dbMeta.tables);
  const tableWriters = new Map();
  for (const { rel, fromPlane, sf } of parsedSources) {
    if (rel === "src/state/db.ts") continue;
    for (const table of collectSqlWriteTables(sf, knownTables)) {
      if (fromPlane !== "state") {
        violations.push(
          `[SQL_WRITE_FANIN] ${rel} (${fromPlane}) writes SQL table "${table}" outside src/state/`,
        );
      }
      if (!tableWriters.has(table)) tableWriters.set(table, new Set());
      tableWriters.get(table).add(rel);
    }
  }
  for (const [table, writers] of [...tableWriters.entries()].sort(([a], [b]) =>
    a.localeCompare(b),
  )) {
    if (writers.size > 1) {
      violations.push(
        `[SQL_WRITE_FANIN] table "${table}" written by ${writers.size} files (${[...writers].sort().join(", ")}; max 1). Fix: consolidate all writes to "${table}" into a single owner file under src/state/.`,
      );
    }
  }

  if (catalogToolIds.length > 0 || registryToolIds.length > 0) {
    const catSet = new Set(catalogToolIds);
    const regSet = new Set(registryToolIds);
    for (const id of catalogToolIds) {
      if (!regSet.has(id)) {
        violations.push(
          `[TOOL_CATALOG_BIJECTION] tool "${id}" is declared in src/contracts/tool-catalog.ts (TOOL_CATALOG) but missing in src/runtime/tools.ts (TOOL_REGISTRY)`,
        );
      }
    }
    for (const id of registryToolIds) {
      if (!catSet.has(id)) {
        violations.push(
          `[TOOL_CATALOG_BIJECTION] tool "${id}" is bound in src/runtime/tools.ts (TOOL_REGISTRY) but missing in src/contracts/tool-catalog.ts (TOOL_CATALOG)`,
        );
      }
    }
    for (const { rel, sf } of parsedSources) {
      if (!TOOL_LITERAL_FORBIDDEN_FILES.has(rel)) continue;
      const checkToolLiterals = (node) => {
        if (ts.isStringLiteral(node) && catSet.has(node.text)) {
          const line = sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
          violations.push(
            `[TOOL_CATALOG_SSOT] ${rel}:${line} hardcodes concrete tool literal "${node.text}". Fix: derive tool metadata/policies from TOOL_CATALOG in src/contracts/tool-catalog.ts instead of scattering tool names across kernel/policy modules.`,
          );
        }
        ts.forEachChild(node, checkToolLiterals);
      };
      checkToolLiterals(sf);
    }
  }

  for (const cycle of findCycles(valueGraph)) {
    violations.push(`[CYCLE] ${cycle}`);
  }

  const scriptsDir = path.join(ROOT, "scripts");
  const e2eEntryFiles = existsSync(scriptsDir)
    ? readdirSync(scriptsDir)
        .filter((name) => /^verify-e2e-.*\.mjs$/.test(name))
        .sort()
        .map((name) => path.join(scriptsDir, name))
    : [];
  const caseEntryFiles = existsSync(VERIFY_CASES_DIR)
    ? readdirSync(VERIFY_CASES_DIR)
        .filter((name) => name.endsWith(".mjs"))
        .sort()
        .map((name) => path.join(VERIFY_CASES_DIR, name))
    : [];
  for (const abs of [...caseEntryFiles, ...e2eEntryFiles]) {
    {
      const rel = toPosix(abs);
      const text = readFileSync(abs, "utf8");
      const sf = ts.createSourceFile(abs, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
      const specifiers = new Set();
      const visit = (node) => {
        if (
          (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) &&
          node.moduleSpecifier &&
          ts.isStringLiteral(node.moduleSpecifier)
        ) {
          specifiers.add(node.moduleSpecifier.text);
        } else if (
          ts.isCallExpression(node) &&
          node.expression.kind === ts.SyntaxKind.ImportKeyword
        ) {
          if (node.arguments.length > 0 && ts.isStringLiteral(node.arguments[0])) {
            specifiers.add(node.arguments[0].text);
          } else {
            const line = sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
            violations.push(
              `[TEST_BOUNDARY] ${rel}:${line} non-static dynamic import(...) is forbidden in verify cases`,
            );
          }
        }
        ts.forEachChild(node, visit);
      };
      visit(sf);
      for (const spec of specifiers) {
        if (!spec.startsWith(".")) continue;
        const resolved = toPosix(path.resolve(path.dirname(abs), spec));
        if (!resolved.startsWith("dist/")) continue;
        if (ALLOWED_VERIFY_DIST_TARGETS.has(resolved)) continue;
        violations.push(
          `[TEST_BOUNDARY] ${rel} -> ${resolved} forbidden (verify cases may only import public boundaries: ${[...ALLOWED_VERIFY_DIST_TARGETS].join(", ")})`,
        );
      }
    }
  }

  if (existsSync(VERIFY_PBT_DIR)) {
    const pbtFiles = readdirSync(VERIFY_PBT_DIR)
      .filter((name) => name.endsWith(".mjs"))
      .sort();
    for (const fileName of pbtFiles) {
      const abs = path.join(VERIFY_PBT_DIR, fileName);
      const rel = toPosix(abs);
      if (/mock|faux/i.test(fileName)) {
        violations.push(`[PBT_LANE] ${rel}: mock/faux filenames are forbidden in PBT suites`);
      }
      const text = readFileSync(abs, "utf8");
      const sf = ts.createSourceFile(abs, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
      const specifiers = new Set();
      let importsHarness = false;
      let hasRunPropertyCall = false;
      const visit = (node) => {
        if (
          (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) &&
          node.moduleSpecifier &&
          ts.isStringLiteral(node.moduleSpecifier)
        ) {
          specifiers.add(node.moduleSpecifier.text);
        } else if (
          ts.isCallExpression(node) &&
          node.expression.kind === ts.SyntaxKind.ImportKeyword &&
          node.arguments.length > 0 &&
          ts.isStringLiteral(node.arguments[0])
        ) {
          specifiers.add(node.arguments[0].text);
        } else if (
          ts.isCallExpression(node) &&
          ((ts.isIdentifier(node.expression) && node.expression.text === "runProperty") ||
            (ts.isPropertyAccessExpression(node.expression) &&
              node.expression.name.text === "runProperty"))
        ) {
          let callValid = true;
          if (node.arguments.length < 4) {
            violations.push(
              `[PBT_LANE] ${rel}: runProperty(...) must pass (name, trials, gen, check)`,
            );
            callValid = false;
          } else {
            let trialsArg = node.arguments[1];
            while (
              ts.isParenthesizedExpression(trialsArg) ||
              ts.isAsExpression(trialsArg) ||
              ts.isSatisfiesExpression(trialsArg)
            ) {
              trialsArg = trialsArg.expression;
            }
            if (ts.isNumericLiteral(trialsArg) && Number(trialsArg.text) < 8) {
              violations.push(
                `[PBT_LANE] ${rel}: runProperty trials must be >= 8 (got ${trialsArg.text})`,
              );
              callValid = false;
            }
            let genArg = node.arguments[2];
            while (
              ts.isParenthesizedExpression(genArg) ||
              ts.isAsExpression(genArg) ||
              ts.isSatisfiesExpression(genArg)
            ) {
              genArg = genArg.expression;
            }
            if (
              (ts.isArrowFunction(genArg) || ts.isFunctionExpression(genArg)) &&
              genArg.parameters.length === 0
            ) {
              violations.push(
                `[PBT_LANE] ${rel}: runProperty generator must accept (rng, trialIndex) and vary inputs`,
              );
              callValid = false;
            }
          }
          if (callValid) hasRunPropertyCall = true;
        }
        if (ts.isIdentifier(node) && BANNED_PBT_MOCK_IDENTIFIER_RE.test(node.text)) {
          violations.push(
            `[PBT_LANE] ${rel}: forbidden mock/faux identifier \`${node.text}\` in PBT suite`,
          );
        } else if (ts.isStringLiteralLike(node) && node.text.trim().toLowerCase() === "mock") {
          violations.push(`[PBT_LANE] ${rel}: forbidden "mock" mode string literal in PBT suite`);
        }
        ts.forEachChild(node, visit);
      };
      visit(sf);

      for (const spec of specifiers) {
        if (spec.startsWith("node:")) continue;
        if (spec === "playwright-core" || spec.includes("playwright-core")) {
          violations.push(
            `[PBT_LANE] ${rel} -> ${spec} forbidden (playwright-core is not allowed in PBT suites)`,
          );
          continue;
        }
        if (!spec.startsWith(".")) {
          violations.push(
            `[PBT_LANE] ${rel} -> ${spec} forbidden (PBT suites may only import dist/*, node:*, or ../pbt-harness.mjs)`,
          );
          continue;
        }
        const resolved = toPosix(path.resolve(path.dirname(abs), spec));
        if (resolved === PBT_HARNESS_REL) {
          importsHarness = true;
          continue;
        }
        if (resolved.endsWith("/openai-fixture.mjs") || resolved === "openai-fixture.mjs") {
          violations.push(
            `[PBT_LANE] ${rel} -> ${resolved} forbidden (openai-fixture.mjs is not allowed in PBT suites)`,
          );
          continue;
        }
        if (resolved.startsWith("src/")) {
          violations.push(
            `[PBT_LANE] ${rel} -> ${resolved} forbidden (PBT suites must import compiled dist/*, never src/*)`,
          );
          continue;
        }
        if (!resolved.startsWith("dist/")) {
          violations.push(
            `[PBT_LANE] ${rel} -> ${resolved} forbidden (PBT suites may only import dist/*, node:*, or ../pbt-harness.mjs)`,
          );
        }
      }
      if (!importsHarness) {
        violations.push(`[PBT_LANE] ${rel} must import ../pbt-harness.mjs`);
      }
      if (!hasRunPropertyCall) {
        violations.push(`[PBT_LANE] ${rel} must contain at least one runProperty(...) call`);
      }
    }
  }

  if (existsSync(VERIFY_FORMAL_DIR)) {
    const formalFiles = readdirSync(VERIFY_FORMAL_DIR)
      .filter((name) => name.endsWith(".ts") && !name.endsWith(".d.ts"))
      .sort();
    for (const fileName of formalFiles) {
      const abs = path.join(VERIFY_FORMAL_DIR, fileName);
      const rel = toPosix(abs);
      if (/mock|faux/i.test(fileName)) {
        violations.push(`[FORMAL_LANE] ${rel}: mock/faux filenames are forbidden in formal suites`);
      }
      const text = readFileSync(abs, "utf8");
      const sf = ts.createSourceFile(abs, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
      const specifiers = new Set();
      let importsDist = false;
      const visit = (node) => {
        if (
          (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) &&
          node.moduleSpecifier &&
          ts.isStringLiteral(node.moduleSpecifier)
        ) {
          specifiers.add(node.moduleSpecifier.text);
        } else if (
          ts.isCallExpression(node) &&
          node.expression.kind === ts.SyntaxKind.ImportKeyword &&
          node.arguments.length > 0 &&
          ts.isStringLiteral(node.arguments[0])
        ) {
          specifiers.add(node.arguments[0].text);
        }
        if (ts.isIdentifier(node) && BANNED_PBT_MOCK_IDENTIFIER_RE.test(node.text)) {
          violations.push(
            `[FORMAL_LANE] ${rel}: forbidden mock/faux identifier \`${node.text}\` in formal suite`,
          );
        } else if (ts.isStringLiteralLike(node) && node.text.trim().toLowerCase() === "mock") {
          violations.push(
            `[FORMAL_LANE] ${rel}: forbidden "mock" mode string literal in formal suite`,
          );
        }
        ts.forEachChild(node, visit);
      };
      visit(sf);

      for (const spec of specifiers) {
        if (spec.startsWith("node:")) continue;
        if (spec === "playwright-core" || spec.includes("playwright-core")) {
          violations.push(
            `[FORMAL_LANE] ${rel} -> ${spec} forbidden (playwright-core is not allowed in formal suites)`,
          );
          continue;
        }
        if (!spec.startsWith(".")) {
          violations.push(
            `[FORMAL_LANE] ${rel} -> ${spec} forbidden (formal suites may only import dist/*, node:*, or scripts/verify/formal/*)`,
          );
          continue;
        }
        const resolved = toPosix(path.resolve(path.dirname(abs), spec));
        if (resolved.endsWith("/openai-fixture.mjs") || resolved === "openai-fixture.mjs") {
          violations.push(
            `[FORMAL_LANE] ${rel} -> ${resolved} forbidden (openai-fixture.mjs is not allowed in formal suites)`,
          );
          continue;
        }
        if (resolved.startsWith("src/")) {
          violations.push(
            `[FORMAL_LANE] ${rel} -> ${resolved} forbidden (formal suites must import compiled dist/*, never src/*)`,
          );
          continue;
        }
        if (resolved.startsWith("dist/")) {
          importsDist = true;
          continue;
        }
        if (!resolved.startsWith("scripts/verify/formal/")) {
          violations.push(
            `[FORMAL_LANE] ${rel} -> ${resolved} forbidden (formal suites may only import dist/*, node:*, or scripts/verify/formal/*)`,
          );
        }
      }
      if (!importsDist) {
        violations.push(`[FORMAL_LANE] ${rel} must import compiled production logic from dist/*`);
      }
    }
  }

  contractsMeta.endpoints.sort();
  contractsMeta.sseEvents.sort();

  const planes = [...planesSet].sort((a, b) => a.localeCompare(b));
  const snapshot = {
    planes,
    planeEdges: [...planeEdgesSet].sort(),
    schemaVersion: dbMeta.schemaVersion,
    tables: dbMeta.tables,
    tools: toolsMeta,
    endpoints: contractsMeta.endpoints,
    sseEvents: contractsMeta.sseEvents,
    enums: Object.fromEntries(
      Object.entries(contractsMeta.enums).sort(([a], [b]) => a.localeCompare(b)),
    ),
  };

  const checkPipeline = existsSync(PACKAGE_JSON_PATH)
    ? (JSON.parse(readFileSync(PACKAGE_JSON_PATH, "utf8")).scripts?.check ?? "")
    : "";
  const tokens = extractTokensCss();

  return { violations, warnings, snapshot, docContext: { checkPipeline, tokens } };
}

function diffArrays(label, prev = [], next = []) {
  const lines = [];
  const prevSet = new Set(prev);
  const nextSet = new Set(next);
  for (const item of next) if (!prevSet.has(item)) lines.push(`  + ${label}: ${item}`);
  for (const item of prev) if (!nextSet.has(item)) lines.push(`  - ${label}: ${item}`);
  return lines;
}

function diffSnapshots(prev, next) {
  const lines = [];
  if (prev.schemaVersion !== next.schemaVersion) {
    lines.push(`  ~ schemaVersion: ${prev.schemaVersion} -> ${next.schemaVersion}`);
  }
  lines.push(...diffArrays("plane", Array.isArray(prev.planes) ? prev.planes : [], next.planes));
  lines.push(...diffArrays("edge", prev.planeEdges, next.planeEdges));
  lines.push(...diffArrays("table", prev.tables, next.tables));
  lines.push(...diffArrays("tool", prev.tools, next.tools));
  lines.push(...diffArrays("endpoint", prev.endpoints, next.endpoints));
  lines.push(...diffArrays("sse", prev.sseEvents, next.sseEvents));

  const enumKeys = new Set([...Object.keys(prev.enums ?? {}), ...Object.keys(next.enums ?? {})]);
  for (const key of [...enumKeys].sort()) {
    const a = JSON.stringify(prev.enums?.[key] ?? null);
    const b = JSON.stringify(next.enums?.[key] ?? null);
    if (a !== b) lines.push(`  ~ enum ${key}: ${a} -> ${b}`);
  }
  return lines;
}

function renderShow(snapshot) {
  console.log("=== Live Architecture (Derived Directly From Code) ===\n");
  console.log("```mermaid");
  console.log("flowchart LR");
  for (const plane of snapshot.planes) {
    console.log(`  ${plane}["${plane}"]`);
  }
  for (const edge of snapshot.planeEdges) {
    const [from, to] = edge.split(" -> ");
    console.log(`  ${from} --> ${to}`);
  }
  console.log("```\n");
  console.log(
    `Schema v${snapshot.schemaVersion} Tables (${snapshot.tables.length}): ${snapshot.tables.join(", ")}`,
  );
  console.log(`Tools (${snapshot.tools.length}): ${snapshot.tools.join(", ")}`);
  console.log(`SSE Events (${snapshot.sseEvents.length}): ${snapshot.sseEvents.join(", ")}`);
  console.log(`HTTP Endpoints (${snapshot.endpoints.length}):`);
  for (const ep of snapshot.endpoints) console.log(`  - ${ep}`);
}

function renderGeneratedBlocks(snapshot, docContext) {
  const planeCount = snapshot.planes.length;
  const readmeFacts = [
    `- **Persistence**: Node.js built-in \`node:sqlite\` (\`STRICT\` tables, **Schema v${snapshot.schemaVersion}**, ${snapshot.tables.length} tables, no ORM).`,
    `- **Architecture Surface**: ${planeCount} planes, ${snapshot.tools.length} tools, ${snapshot.endpoints.length} \`/api/v1/desk/*\` HTTP endpoints, ${snapshot.sseEvents.length} Desk SSE events (see [Architecture Map](docs/ARCHITECTURE_MAP.md)).`,
    `- **Static & Architecture Gate (\`pnpm check\`)**: \`${docContext.checkPipeline}\``,
  ].join("\n");

  const mermaidLines = ["```mermaid", "flowchart LR"];
  for (const plane of snapshot.planes) {
    mermaidLines.push(`  ${plane}["${plane}"]`);
  }
  for (const edge of snapshot.planeEdges) {
    const [from, to] = edge.split(" -> ");
    mermaidLines.push(`  ${from} --> ${to}`);
  }
  mermaidLines.push("```");

  const archSnapshot = [
    ...mermaidLines,
    "",
    `- **Schema v${snapshot.schemaVersion}（${snapshot.tables.length} 张 STRICT 表）**：${snapshot.tables.map((t) => `\`${t}\``).join("、")}`,
    `- **工具注册表（${snapshot.tools.length} 个）**：${snapshot.tools.map((t) => `\`${t}\``).join("、")}`,
    `- **Desk SSE 事件（${snapshot.sseEvents.length} 类）**：${snapshot.sseEvents.map((e) => `\`${e}\``).join("、")}`,
    `- **HTTP 契约路由（${snapshot.endpoints.length} 条）**：`,
    ...snapshot.endpoints.map((ep) => `  - \`${ep}\``),
  ].join("\n");

  const rawTokenRows = [
    ["Token", "Light Mode", "Dark Mode"],
    ...TOKEN_KEYS.map((key) => [
      `\`${key}\``,
      `\`${docContext.tokens.light[key] ?? "missing"}\``,
      `\`${docContext.tokens.dark[key] ?? "missing"}\``,
    ]),
  ];
  const colWidths = [0, 1, 2].map((col) => Math.max(...rawTokenRows.map((row) => row[col].length)));
  const formatTableRow = (row) =>
    `| ${row.map((cell, i) => cell.padEnd(colWidths[i])).join(" | ")} |`;
  const tokenRows = [
    formatTableRow(rawTokenRows[0]),
    `| ${colWidths.map((w) => "-".repeat(w)).join(" | ")} |`,
    ...rawTokenRows.slice(1).map(formatTableRow),
  ].join("\n");

  return [
    { relPath: "README.md", id: "README_FACTS", content: readmeFacts },
    { relPath: "docs/ARCHITECTURE_MAP.md", id: "ARCH_SNAPSHOT", content: archSnapshot },
    { relPath: "DESIGN.md", id: "DESIGN_TOKENS", content: tokenRows },
  ];
}

function findGeneratedBlock(rawText, id) {
  const eol = rawText.includes("\r\n") ? "\r\n" : "\n";
  const lfText = rawText.replace(/\r\n/g, "\n");
  const beginMarker = `<!-- GENERATED:${id}:BEGIN -->`;
  const endMarker = `<!-- GENERATED:${id}:END -->`;
  const beginIdx = lfText.indexOf(beginMarker);
  const endIdx = lfText.indexOf(endMarker);
  if (beginIdx === -1 || endIdx === -1 || endIdx <= beginIdx) {
    return { found: false, eol, lfText, beginMarker, endMarker };
  }
  const contentStart = beginIdx + beginMarker.length;
  const rawInner = lfText.slice(contentStart, endIdx);
  const actual = rawInner.replace(/^\n/, "").replace(/\n$/, "");
  return {
    found: true,
    eol,
    lfText,
    beginIdx,
    contentStart,
    endIdx,
    beginMarker,
    endMarker,
    actual,
  };
}

function checkDocBlocks(blocks) {
  const drifted = [];
  for (const block of blocks) {
    const absPath = path.join(ROOT, block.relPath);
    if (!existsSync(absPath)) {
      drifted.push(`  ~ doc ${block.relPath} (${block.id}): file missing`);
      continue;
    }
    const parsed = findGeneratedBlock(readFileSync(absPath, "utf8"), block.id);
    if (!parsed.found) {
      drifted.push(`  ~ doc ${block.relPath} (${block.id}): missing GENERATED markers`);
      continue;
    }
    if (parsed.actual !== block.content) {
      drifted.push(`  ~ doc ${block.relPath} (${block.id}): out of sync with code`);
    }
  }
  return drifted;
}

function syncDocBlocks(blocks) {
  const updatedFiles = [];
  for (const block of blocks) {
    const absPath = path.join(ROOT, block.relPath);
    if (!existsSync(absPath)) {
      throw new Error(`Missing target doc file for GENERATED block ${block.id}: ${block.relPath}`);
    }
    const raw = readFileSync(absPath, "utf8");
    const parsed = findGeneratedBlock(raw, block.id);
    if (!parsed.found) {
      throw new Error(`Missing ${parsed.beginMarker} / ${parsed.endMarker} in ${block.relPath}`);
    }
    const nextLf = `${parsed.lfText.slice(0, parsed.contentStart)}\n${block.content}\n${parsed.lfText.slice(parsed.endIdx)}`;
    const nextRaw = parsed.eol === "\r\n" ? nextLf.replace(/\n/g, "\r\n") : nextLf;
    if (nextRaw !== raw) {
      writeFileSync(absPath, nextRaw, "utf8");
      updatedFiles.push(`${block.relPath}#${block.id}`);
    }
  }
  return updatedFiles;
}

const args = new Set(process.argv.slice(2));
const { violations, warnings, snapshot, docContext } = analyze();
const generatedBlocks = renderGeneratedBlocks(snapshot, docContext);

if (args.has("--show")) {
  renderShow(snapshot);
  process.exit(0);
}

if (warnings.length > 0) {
  console.log(`⚠️  Advisory Warnings (${warnings.length}):`);
  for (const w of warnings) console.log(`  ⚠️  ${w}`);
}

if (violations.length > 0) {
  console.error("🔴 RED — Architecture boundary violation:");
  for (const v of violations) console.error(`  ❌ ${v}`);
  process.exit(1);
}

if (args.has("--accept")) {
  writeFileSync(SNAPSHOT_PATH, `${JSON.stringify(snapshot, null, 2)}\n`, "utf8");
  let updatedDocs = [];
  try {
    updatedDocs = syncDocBlocks(generatedBlocks);
  } catch (error) {
    console.error(`🔴 RED — ${error instanceof Error ? error.message : String(error)}`);
    process.exit(1);
  }
  console.log(
    `🟢 ACCEPTED — Updated arch.snapshot.json (${snapshot.planes.length} planes, ${snapshot.tables.length} tables, ${snapshot.tools.length} tools, ${snapshot.endpoints.length} endpoints) and synced ${generatedBlocks.length} doc blocks (${updatedDocs.length} changed)`,
  );
  process.exit(0);
}

if (!existsSync(SNAPSHOT_PATH)) {
  console.log(
    "🟡 YELLOW — No arch.snapshot.json baseline found. Fix: run `pnpm run arch:accept` to lock current code as baseline and sync generated doc blocks.",
  );
  process.exit(2);
}

const prev = JSON.parse(readFileSync(SNAPSHOT_PATH, "utf8"));
const diffs = [...diffSnapshots(prev, snapshot), ...checkDocBlocks(generatedBlocks)];
if (diffs.length > 0) {
  console.log("🟡 YELLOW — Architecture snapshot or generated doc blocks drifted from source:");
  for (const line of diffs) console.log(line);
  console.log(
    "\nFix: if this schema/tool/route/doc change is intentional, run `pnpm run arch:accept` to update arch.snapshot.json and sync README.md / docs/ARCHITECTURE_MAP.md / DESIGN.md.",
  );
  process.exit(2);
}

console.log(
  `🟢 GREEN — Arch OK · ${snapshot.planes.length} planes · v${snapshot.schemaVersion} (${snapshot.tables.length} tables) · ${snapshot.tools.length} tools · ${snapshot.endpoints.length} routes · ${generatedBlocks.length} doc blocks synced · 0 violations`,
);
