import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const SRC_DIR = path.join(ROOT, "src");
const VERIFY_CASES_DIR = path.join(ROOT, "scripts", "verify", "cases");

const SRC_ENTRYPOINTS = new Set([
  "src/transport/server.ts",
  "src/transport/service.ts",
  "src/contracts/index.ts",
  "src/web/main.tsx",
]);

const isColocatedTestFile = (relPath) => /\.(?:test|spec)\.tsx?$/.test(relPath);

// Directory IS the architecture: top-level folder under src/ defines the plane.
const classifyPlane = (relPath) => relPath.split("/")[1] ?? "unknown";

// Allowed cross-plane import matrix (same-plane imports are always allowed; applies to both value and import type).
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

const TOOL_LITERAL_FORBIDDEN_PLANES = new Set(["governance", "orchestration"]);

const TOOL_LITERAL_FORBIDDEN_FILES = new Set([
  "src/contracts/domain.ts",
  "src/runtime/context-telemetry.ts",
  "src/runtime/desk-formatters.ts",
  "src/runtime/agent-turn-driver.ts",
  "src/state/receipt-store.ts",
]);

export function isToolLiteralForbiddenTarget(rel, fromPlane = classifyPlane(rel)) {
  return TOOL_LITERAL_FORBIDDEN_PLANES.has(fromPlane) || TOOL_LITERAL_FORBIDDEN_FILES.has(rel);
}

export function findToolLiteralViolationsInSource(rel, sourceText, catalogIds) {
  const fromPlane = classifyPlane(rel);
  if (!isToolLiteralForbiddenTarget(rel, fromPlane)) return [];
  const catSet = catalogIds instanceof Set ? catalogIds : new Set(catalogIds);
  const kind = rel.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS;
  const sf = ts.createSourceFile(rel, sourceText, ts.ScriptTarget.Latest, true, kind);
  const out = [];
  const visit = (node) => {
    if (ts.isStringLiteral(node) && catSet.has(node.text)) {
      const line = sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
      out.push(
        `[TOOL_CATALOG_SSOT] ${rel}:${line} hardcodes concrete tool literal "${node.text}". Fix: derive tool metadata/policies from TOOL_CATALOG in src/contracts/tool-catalog.ts instead of scattering tool names across kernel/policy modules.`,
      );
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return out;
}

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
  return {
    text,
    sf: ts.createSourceFile(filePath, text, ts.ScriptTarget.Latest, true, kind),
  };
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
  const endpoints = [];
  const sseEvents = [];

  for (const stmt of sf.statements) {
    if (!ts.isVariableStatement(stmt)) continue;
    for (const decl of stmt.declarationList.declarations) {
      if (!ts.isIdentifier(decl.name) || !decl.initializer) continue;
      const name = decl.name.text;
      let init = decl.initializer;
      while (ts.isAsExpression(init) || ts.isSatisfiesExpression(init)) init = init.expression;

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
  return { endpoints: endpoints.sort(), sseEvents: sseEvents.sort() };
}

function extractDbMeta(text) {
  const versionMatch = /const\s+(?:schemaVersion|SCHEMA_VERSION)\s*=\s*(\d+)/.exec(text);
  const schemaVersion = versionMatch ? Number(versionMatch[1]) : null;
  const tables = [...text.matchAll(/CREATE\s+TABLE\s+IF\s+NOT\s+EXISTS\s+([a-zA-Z0-9_]+)/g)]
    .map((m) => m[1])
    .sort();
  return { schemaVersion, tables };
}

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
          if (entry) {
            for (const f of entry.properties) {
              if (!ts.isPropertyAssignment(f) || !ts.isIdentifier(f.name)) continue;
              if (f.name.text === "risk" && ts.isStringLiteral(f.initializer)) {
                risk = f.initializer.text;
              }
            }
          }
          tools.push(`${toolKey} (${risk})`);
        }
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return { tools: tools.sort(), toolIds };
}

function isNonEmptySchemaExpr(expr) {
  if (!expr) return false;
  let cur = expr;
  while (
    ts.isParenthesizedExpression(cur) ||
    ts.isAsExpression(cur) ||
    ts.isSatisfiesExpression(cur)
  ) {
    cur = cur.expression;
  }
  if (
    cur.kind === ts.SyntaxKind.NullKeyword ||
    cur.kind === ts.SyntaxKind.UndefinedKeyword ||
    (ts.isIdentifier(cur) && cur.text === "undefined")
  ) {
    return false;
  }
  if (ts.isObjectLiteralExpression(cur)) {
    return cur.properties.length > 0;
  }
  return true;
}

function extractRegistryToolsMeta(sf) {
  const keys = [];
  const schemaViolations = [];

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
          if (!toolKey) continue;
          keys.push(toolKey);
          const line = sf.getLineAndCharacterOfPosition(prop.getStart(sf)).line + 1;
          const entryObj = unwrapObjectLiteral(prop.initializer);
          if (!entryObj) {
            schemaViolations.push(
              `[TOOL_SCHEMA_COMPLETE] src/runtime/tools.ts:${line} tool "${toolKey}" binding must be an object literal declaring description and parameters`,
            );
            continue;
          }
          let hasDescription = false;
          let hasParameters = false;
          for (const field of entryObj.properties) {
            if (!ts.isPropertyAssignment(field) || !ts.isIdentifier(field.name)) continue;
            if (field.name.text === "description") {
              hasDescription =
                !ts.isStringLiteralLike(field.initializer) ||
                field.initializer.text.trim().length > 0;
            } else if (field.name.text === "parameters") {
              hasParameters = isNonEmptySchemaExpr(field.initializer);
            }
          }
          if (!hasDescription) {
            schemaViolations.push(
              `[TOOL_SCHEMA_COMPLETE] src/runtime/tools.ts:${line} tool "${toolKey}" is missing a non-empty description`,
            );
          }
          if (!hasParameters) {
            schemaViolations.push(
              `[TOOL_SCHEMA_COMPLETE] src/runtime/tools.ts:${line} tool "${toolKey}" is missing a valid JSON Schema parameters definition`,
            );
          }
        }
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return { keys, schemaViolations };
}

function analyze() {
  const allSrcFiles = walkTsFiles(SRC_DIR).sort();
  const prodFiles = allSrcFiles.filter((abs) => !isColocatedTestFile(toPosix(abs)));
  const valueGraph = new Map();
  const incomingImports = new Map();
  const planesSet = new Set();
  const planeEdgesSet = new Set();
  const violations = [];
  const parsedSources = [];

  const contractsMeta = { endpoints: [], sseEvents: [] };
  let dbMeta = { schemaVersion: null, tables: [] };
  let toolsMeta = [];
  let catalogToolIds = [];
  let registryToolIds = [];

  for (const abs of prodFiles) {
    const rel = toPosix(abs);
    const fromPlane = classifyPlane(rel);
    planesSet.add(fromPlane);
    if (!incomingImports.has(rel)) incomingImports.set(rel, 0);

    const { text, sf } = parseSource(abs);
    parsedSources.push({ rel, fromPlane, text, sf });

    if (rel.startsWith("src/contracts/")) {
      const part = extractContractsMeta(sf);
      contractsMeta.endpoints.push(...part.endpoints);
      contractsMeta.sseEvents.push(...part.sseEvents);
    }
    if (rel === "src/contracts/tool-catalog.ts") {
      const cat = extractToolCatalogMeta(sf);
      toolsMeta = cat.tools;
      catalogToolIds = cat.toolIds;
    }
    if (rel === "src/state/db.ts") dbMeta = extractDbMeta(text);
    if (rel === "src/runtime/tools.ts") {
      const reg = extractRegistryToolsMeta(sf);
      registryToolIds = reg.keys;
      violations.push(...reg.schemaViolations);
    }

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

    const valTargets = [];
    for (const { target, isTypeOnly } of imports) {
      if (isColocatedTestFile(target)) {
        violations.push(`[TEST_IMPORT_IN_SRC] ${rel} imports test module ${target}`);
        continue;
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
    for (const { rel, fromPlane, sf } of parsedSources) {
      if (!isToolLiteralForbiddenTarget(rel, fromPlane)) continue;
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

  contractsMeta.endpoints.sort();
  contractsMeta.sseEvents.sort();

  const snapshot = {
    planes: [...planesSet].sort((a, b) => a.localeCompare(b)),
    planeEdges: [...planeEdgesSet].sort(),
    schemaVersion: dbMeta.schemaVersion,
    tables: dbMeta.tables,
    tools: toolsMeta,
    endpoints: contractsMeta.endpoints,
    sseEvents: contractsMeta.sseEvents,
  };

  return { violations, snapshot };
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

const isDirectCli =
  process.argv[1] &&
  path.resolve(process.argv[1]).toLowerCase() === fileURLToPath(import.meta.url).toLowerCase();

if (isDirectCli) {
  const args = new Set(process.argv.slice(2));
  const { violations, snapshot } = analyze();

  if (args.has("--show")) {
    renderShow(snapshot);
    process.exit(0);
  }

  if (violations.length > 0) {
    console.error("🔴 RED — Architecture boundary violation:");
    for (const v of violations) console.error(`  ❌ ${v}`);
    process.exit(1);
  }

  console.log(
    `🟢 GREEN — Arch OK · ${snapshot.planes.length} planes · v${snapshot.schemaVersion} (${snapshot.tables.length} tables) · ${snapshot.tools.length} tools · ${snapshot.endpoints.length} routes · 0 violations`,
  );
}
