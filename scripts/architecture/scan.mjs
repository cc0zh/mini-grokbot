import fs from "node:fs";
import path from "node:path";
import ts from "typescript";

const server = "src/server/";
const shared = "src/shared/";
const web = "src/web/";
const platform = new Set(["core", "infra", "tools", "http"]);
const hosts = new Set([
  "app.ts",
  "builtin-modules.ts",
  "module-storage.ts",
  "tools.ts",
  "workspace.ts",
  "db.ts",
  "session.ts",
]);
const suffix = "/module.manifest.json";
const forbidden = new Set([
  "createDecisionService",
  "createCoreRuntimeTracker",
  "createExecutionRuntime",
  "createKernelRuntime",
  "JobRunner",
  "createExecutionJobStore",
  "createCoreRoutes",
  "executeApprovedTool",
  "DatabaseSync",
  "createKeyedAsyncMutex",
  "createTrackedContinueTurn",
  "createJobRunner",
  "runTurn",
  "CoreSessionEngine",
  "SessionEngine",
  "openKernelDb",
  "recoverOrphanRuns",
  "getEngine",
  "cancelPendingDecision",
  "captureProcess",
  "runProcess",
  "spawnSafeChild",
]);
const writers = new Set([
  "insertRun",
  "updateRun",
  "upsertDecision",
  "transitionDecisionStatus",
  "expireDecisions",
  "applyModuleSchema",
]);
const ports = new Set([
  "spawnTurn",
  "settleDecision",
  "runVerifySandbox",
  "createJobHandlers",
  "runAdvanceJob",
]);
const webThreadShellFiles = new Set([
  "src/web/store.ts",
  "src/web/Sidebar.tsx",
  "src/web/App.tsx",
  "src/web/useWorkbench.ts",
]);
const traceCoreFiles = new Set(["src/shared/trace.ts", "src/server/core/trace.ts"]);
const hostCompositionFiles = new Set(["app.ts", "module-storage.ts"]);
const hostEntrypointFiles = new Set(["builtin-modules.ts", "session.ts"]);
export const isSource = (file) =>
  /\.[cm]?[jt]sx?$/.test(file) &&
  !/(?:\.(?:test|spec)\.|(?:^|[-/])fixture\.|vitest-setup\.ts$|\.d\.ts$)/.test(file);
const isTestFile = (file) => /\.(?:test|spec)\.(?:ts|tsx)$/.test(file);
const relative = (root, f) => path.relative(root, f).replaceAll("\\", "/");
const group = (f) => f.slice(server.length).split("/")[0];
const layer = (f) =>
  f.startsWith(server)
    ? "server"
    : f.startsWith(shared)
      ? "shared"
      : f.startsWith(web)
        ? "web"
        : null;
const unique = (a) => [...new Set(a)].sort();

// Tarjan, on production files, including type-only and lazy edges. Collapse
// only for display. A directory-level back edge alone does not prove a cycle.
export function cycles(graph) {
  let index = 0;
  const low = new Map(),
    seen = new Map(),
    stack = [],
    active = new Set(),
    result = [];
  function visit(v) {
    low.set(v, index);
    seen.set(v, index++);
    stack.push(v);
    active.add(v);
    for (const w of graph.get(v) ?? []) {
      if (!seen.has(w)) {
        visit(w);
        low.set(v, Math.min(low.get(v), low.get(w)));
      } else if (active.has(w)) low.set(v, Math.min(low.get(v), seen.get(w)));
    }
    if (low.get(v) !== seen.get(v)) return;
    const component = [];
    let w;
    do {
      w = stack.pop();
      active.delete(w);
      component.push(w);
    } while (w !== v);
    if (component.length > 1 || graph.get(v)?.has(v)) result.push(component.sort());
  }
  for (const v of graph.keys()) if (!seen.has(v)) visit(v);
  return result;
}

export function scan(root = process.cwd()) {
  const dir = path.join(root, server);
  const walk = (prefix) => {
    const targetDir = path.join(root, prefix);
    if (!fs.existsSync(targetDir)) return [];
    return fs
      .readdirSync(targetDir, { recursive: true, withFileTypes: true })
      .filter((f) => f.isFile())
      .map((f) => relative(root, path.join(f.parentPath, f.name)))
      .sort();
  };
  const files = walk(server);
  const allFiles = [...files, ...walk(shared), ...walk(web)].sort();
  const code = allFiles.filter(isSource);
  const violations = [],
    signals = [],
    modules = new Map(),
    owners = new Map(),
    edges = [],
    graph = new Map(),
    hardcodedRefs = { literals: 0, imports: 0, tableConstants: 0 };
  const config = ts.readConfigFile(path.join(root, "tsconfig.json"), ts.sys.readFile).config ?? {};
  const options = ts.convertCompilerOptionsFromJson(config.compilerOptions ?? {}, root).options;
  const cache = ts.createModuleResolutionCache(root, (s) => s, options);
  const report = (rule, file, message, line = 1) => violations.push({ rule, file, line, message });
  const kernelDb = path.join(dir, "db.ts");
  if (fs.existsSync(kernelDb)) {
    const ast = ts.createSourceFile(
      kernelDb,
      fs.readFileSync(kernelDb, "utf8"),
      ts.ScriptTarget.Latest,
    );
    for (const stmt of ast.statements)
      if (ts.isVariableStatement(stmt))
        for (const decl of stmt.declarationList.declarations) {
          if (decl.name.getText(ast) !== "EXPECTED_TABLES") continue;
          for (const match of decl.initializer.getText(ast).matchAll(/["'](\w+)["']/g))
            owners.set(match[1], "kernel");
        }
  }
  const candidates = unique(files.filter((f) => isSource(f) || f.endsWith(suffix)).map(group));
  for (const id of candidates) {
    if (platform.has(id) || hosts.has(id)) continue;
    if (id.includes(".")) {
      report("ownership", server + id, "Unclassified server file");
      continue;
    }
    const file = server + id + suffix;
    if (!files.includes(file)) {
      report("manifest", file, "Missing module declaration");
      continue;
    }
    let m;
    try {
      m = JSON.parse(fs.readFileSync(path.join(root, file), "utf8"));
    } catch {
      report("manifest", file, "Invalid JSON");
      continue;
    }
    if (
      !/^[a-z][a-z0-9_-]*$/.test(id) ||
      m?.id !== id ||
      !["db", "ports", "tables"].every(
        (k) =>
          Array.isArray(m[k]) &&
          m[k].every((x) => typeof x === "string" && /^[a-zA-Z][\w]*$/.test(x)) &&
          unique(m[k]).length === m[k].length,
      )
    ) {
      report("manifest", file, "Invalid identity, duplicate or malformed list");
      continue;
    }
    if (!files.includes(server + id + "/module.ts")) report("manifest", file, "Missing module.ts");
    for (const member of m.db)
      if (writers.has(member) || ["raw", "close"].includes(member))
        report("authority", file, "Cannot grant " + member);
    for (const table of m.tables) {
      const key = table.toLowerCase();
      if (owners.has(key)) report("table", file, `${key} belongs to ${owners.get(key)}`);
      else owners.set(key, id);
    }
    for (const p of m.ports) if (!ports.has(p)) report("manifest", file, `Unknown port ${p}`);
    modules.set(id, {
      id,
      db: m.db,
      ports: m.ports,
      tables: m.tables,
      uses: new Set(),
      imports: new Set(),
      nodes: new Set(),
      files: 0,
    });
  }
  for (const file of code) {
    const fileLayer = layer(file),
      name = fileLayer === "server" ? group(file) : null,
      mod = name ? modules.get(name) : undefined,
      store = Boolean(mod && file === server + name + "/store.ts" && mod.tables.length > 0);
    const abs = path.join(root, file),
      ast = ts.createSourceFile(abs, fs.readFileSync(abs, "utf8"), ts.ScriptTarget.Latest, true);
    const bad = (rule, node, message) =>
      report(rule, file, message, ast.getLineAndCharacterOfPosition(node.getStart(ast)).line + 1);
    if (mod) mod.files++;
    graph.set(file, new Set());
    function use(key, kind, node) {
      if (!mod[kind].includes(key)) bad("authority", node, `Undeclared ${kind}.${key}`);
      mod.uses.add(`${kind}.${key}`);
    }
    function link(spec, node, typeOnly) {
      if (spec === undefined) return;
      if (!ts.isStringLiteralLike(spec)) {
        if (mod || name === "core" || name === "tools" || name === "tools.ts")
          bad("dynamic", node, "Computed module specifier cannot be checked");
        return;
      }
      const target = spec.text;
      if (
        mod &&
        (target === "node:fs" ||
          target === "node:fs/promises" ||
          target === "fs" ||
          target === "fs/promises")
      ) {
        mod.nodes.add(target);
        bad("host", node, `${target} must be routed through workspace host helpers`);
      }
      if (mod && /^(?:node:)?(?:sqlite|child_process)$/.test(target)) bad("host", node, target);
      const resolved = ts.resolveModuleName(target, abs, options, ts.sys, cache).resolvedModule;
      if (!resolved) {
        const isWebAsset =
          fileLayer === "web" &&
          target.startsWith(".") &&
          /\.(?:css|svg|png|jpe?g|gif|webp|ico|woff2?)$/i.test(target) &&
          fs.existsSync(path.resolve(path.dirname(abs), target));
        if (target.startsWith(".") && !isWebAsset) bad("resolve", node, target);
        return;
      }
      const dest = relative(root, resolved.resolvedFileName);
      const destLayer = layer(dest);
      if (!destLayer) return;
      if (!isSource(dest)) {
        bad("fixture", node, dest);
        return;
      }
      graph.get(file).add(dest);
      edges.push({ from: file, to: dest, typeOnly });
      if (fileLayer === "shared" && (destLayer === "server" || destLayer === "web")) {
        bad("boundary", node, `shared → ${dest}`);
        return;
      }
      if (
        (file === "src/shared/core.ts" || file === "src/shared/trace.ts") &&
        ["src/shared/protocol.ts", "src/shared/schedule.ts", "src/shared/workflow.ts"].includes(
          dest,
        )
      ) {
        bad("boundary", node, `${file} → ${dest}`);
        return;
      }
      if (fileLayer === "web" && destLayer === "server") {
        bad("boundary", node, `web → ${dest}`);
        return;
      }
      if (fileLayer === "server" && destLayer === "web") {
        bad("boundary", node, `${name} → ${dest}`);
        return;
      }
      if (
        fileLayer === "server" &&
        destLayer === "shared" &&
        ["core", "db.ts", "workspace.ts", "tools.ts"].includes(name) &&
        ["src/shared/protocol.ts", "src/shared/schedule.ts", "src/shared/workflow.ts"].includes(
          dest,
        )
      ) {
        bad(
          "boundary",
          node,
          `${name} → ${dest} (kernel must import narrow shared/core.ts or shared/decisions.ts)`,
        );
        return;
      }
      if (fileLayer !== "server" || destLayer !== "server") return;
      const other = group(dest);
      if (other === name) return;
      if (mod && dest === `${server}db.ts`)
        bad("boundary", node, `${name} → ${dest} (use core/capabilities.ts instead of db.ts)`);
      if (mod) mod.imports.add(dest.slice(server.length));
      if (hostCompositionFiles.has(name) && modules.has(other)) {
        hardcodedRefs.imports++;
        bad(
          "boundary",
          node,
          `${name} → ${dest} (host composition must not import vertical module ${other}; use builtin-modules.ts)`,
        );
      }
      if (
        hostEntrypointFiles.has(name) &&
        modules.has(other) &&
        dest !== `${server}${other}/module.ts`
      )
        bad("boundary", node, `${name} → ${dest} (host files may only import ${other}/module.ts)`);
      if (
        modules.has(other) &&
        (mod || ["core", "infra", "tools", "tools.ts", "http", "db.ts"].includes(name))
      )
        bad("boundary", node, `${name} → ${dest}`);
      if (name === "core" && (other === "tools" || other === "tools.ts"))
        bad("boundary", node, `${name} → ${dest}`);
      if (
        mod &&
        ["app.ts", "builtin-modules.ts", "module-storage.ts", "session.ts"].includes(other)
      )
        bad("host", node, dest);
      if (
        mod &&
        !typeOnly &&
        ["core/runtime.ts", "core/session.ts", "core/jobs.ts", "core/routes.ts"].includes(
          dest.slice(server.length),
        )
      )
        bad("host", node, dest);
    }
    function visit(n) {
      if (ts.isImportDeclaration(n) || ts.isExportDeclaration(n))
        link(n.moduleSpecifier, n, Boolean(n.isTypeOnly || n.importClause?.isTypeOnly));
      if (ts.isImportEqualsDeclaration(n) && ts.isExternalModuleReference(n.moduleReference))
        link(n.moduleReference.expression, n, false);
      if (ts.isImportTypeNode(n) && ts.isLiteralTypeNode(n.argument))
        link(n.argument.literal, n, true);
      if (
        ts.isCallExpression(n) &&
        (n.expression.kind === ts.SyntaxKind.ImportKeyword ||
          n.expression.getText(ast) === "require")
      )
        link(n.arguments[0], n, false);
      if (
        ts.isCallExpression(n) &&
        ts.isIdentifier(n.expression) &&
        n.expression.text === "grant" &&
        (n.arguments.length < 2 ||
          (ts.isStringLiteralLike(n.arguments[1]) && !n.arguments[1].text.trim()))
      )
        bad("authority", n, "grant() requires a non-empty badge");
      if (
        ts.isCallExpression(n) &&
        ts.isIdentifier(n.expression) &&
        n.expression.text === "grantModuleStorage" &&
        (n.arguments.length < 3 ||
          (ts.isStringLiteralLike(n.arguments[1]) && !n.arguments[1].text.trim()))
      )
        bad("authority", n, "grantModuleStorage() requires a non-empty badge and table list");
      if (fileLayer === "server" && hostCompositionFiles.has(name)) {
        if (ts.isStringLiteralLike(n) && modules.has(n.text)) {
          hardcodedRefs.literals++;
          bad(
            "boundary",
            n,
            `${name} contains hardcoded module literal "${n.text}" (use builtin-modules.ts)`,
          );
        }
        if (ts.isIdentifier(n) && /^[A-Z][A-Z0-9_]*_TABLES$/.test(n.text)) {
          hardcodedRefs.tableConstants++;
          bad(
            "boundary",
            n,
            `${name} references hardcoded table constant ${n.text} (use builtin-modules.ts)`,
          );
        }
      }
      if (webThreadShellFiles.has(file) && ts.isStringLiteralLike(n) && n.text === "global") {
        bad("boundary", n, `hardcoded "global" thread ID literal is forbidden in ${file}`);
      }
      if (file === "src/web/Timeline.tsx") {
        if (ts.isPropertyAccessExpression(n) && n.name.text === "relPath") {
          bad("boundary", n, "Timeline.tsx must not access .relPath");
        }
        if (
          ts.isElementAccessExpression(n) &&
          ts.isStringLiteralLike(n.argumentExpression) &&
          n.argumentExpression.text === "relPath"
        ) {
          bad("boundary", n, "Timeline.tsx must not access ['relPath']");
        }
        if (
          (ts.isStringLiteralLike(n) ||
            ts.isTemplateHead(n) ||
            ts.isTemplateMiddle(n) ||
            ts.isTemplateTail(n)) &&
          n.text.includes("/attachments/")
        ) {
          bad("boundary", n, "Timeline.tsx must not construct /attachments/ URLs");
        }
      }
      if (
        traceCoreFiles.has(file) &&
        ts.isStringLiteralLike(n) &&
        /^(?:step|delegation)\./.test(n.text)
      ) {
        bad("boundary", n, `${file} must not contain vertical trace literal "${n.text}"`);
      }
      if (mod) {
        const access = ts.isPropertyAccessExpression(n) || ts.isElementAccessExpression(n);
        const key = ts.isIdentifier(n)
          ? n.text
          : ts.isElementAccessExpression(n) && ts.isStringLiteralLike(n.argumentExpression)
            ? n.argumentExpression.text
            : null;
        const permittedWriter = store && key === "applyModuleSchema";
        if (key && (forbidden.has(key) || (writers.has(key) && !permittedWriter)))
          bad("syscall", n, key);
        if (
          ((ts.isPropertyAccessExpression(n) && n.name.text === "raw") ||
            (ts.isElementAccessExpression(n) &&
              ts.isStringLiteralLike(n.argumentExpression) &&
              n.argumentExpression.text === "raw")) &&
          /(?:^|\.)(?:db|cap|conn|host|kdb|storage|store)$/i.test(n.expression.getText(ast))
        )
          bad("syscall", n, "raw database access is forbidden in modules");
        if (
          ts.isBindingElement(n) &&
          ((n.propertyName && ts.isIdentifier(n.propertyName) && n.propertyName.text === "raw") ||
            (!n.propertyName && ts.isIdentifier(n.name) && n.name.text === "raw")) &&
          n.parent &&
          ts.isObjectBindingPattern(n.parent) &&
          ts.isVariableDeclaration(n.parent.parent) &&
          n.parent.parent.initializer &&
          /(?:^|\.)(?:db|cap|conn|host|kdb|storage|store)$/i.test(
            n.parent.parent.initializer.getText(ast),
          )
        )
          bad("syscall", n, "raw database destructuring is forbidden in modules");
        if (store && ts.isParameter(n) && n.type && /\bKernelDb\b/.test(n.type.getText(ast)))
          bad("authority", n, "store functions must not accept raw KernelDb parameter");
        // A local variable named 'turns' is not evidence of a grant.
        if (
          key &&
          ports.has(key) &&
          (ts.isImportSpecifier(n.parent) ||
            ts.isMethodDeclaration(n.parent) ||
            ts.isPropertyAccessExpression(n.parent) ||
            ts.isPropertySignature(n.parent))
        )
          use(key, "ports", n);
        if (access && !store && /(?:^|\.)db$/.test(n.expression.getText(ast))) {
          const method = ts.isPropertyAccessExpression(n) ? n.name.text : key;
          if (method === "raw") bad("syscall", n, "raw database");
          if (method) use(method, "db", n);
          else bad("authority", n, "Computed database capability");
        }
        if (ts.isStringLiteralLike(n) || ts.isTemplateExpression(n)) {
          const sql = ts.isTemplateExpression(n)
            ? n.head.text + n.templateSpans.map((s) => `__expr__${s.literal.text}`).join("")
            : n.text;
          for (const m of sql.matchAll(
            /\b(?:create\s+table(?:\s+if\s+not\s+exists)?|alter\s+table|drop\s+table(?:\s+if\s+exists)?|insert(?:\s+or\s+\w+)?\s+into|replace\s+into|delete\s+from|update(?=\s+\S+\s+set\b))\s+['"`[]?(\w+)/gi,
          )) {
            const table = m[1].toLowerCase();
            if (!store || owners.get(table) !== name) bad("write", n, `${name} → ${table}`);
          }
        }
      }
      ts.forEachChild(n, visit);
    }
    visit(ast);
  }
  const testFiles = allFiles.filter(isTestFile);
  for (const file of testFiles) {
    const abs = path.join(root, file);
    const ast = ts.createSourceFile(
      abs,
      fs.readFileSync(abs, "utf8"),
      ts.ScriptTarget.Latest,
      true,
    );
    const bad = (rule, node, message) =>
      report(rule, file, message, ast.getLineAndCharacterOfPosition(node.getStart(ast)).line + 1);
    const isDbTest = file === "src/server/db.test.ts";
    const isServerTest = file.startsWith(server);
    const isWebTest = file.startsWith(web);
    const resolveTestRel = (specifier) => {
      if (!specifier.startsWith(".")) return null;
      return relative(root, path.resolve(path.dirname(abs), specifier));
    };
    const checkTestImport = (spec, node) => {
      if (!spec || !ts.isStringLiteralLike(spec)) return;
      const resolved = resolveTestRel(spec.text);
      if (isServerTest && resolved && resolved.startsWith(web)) {
        bad("test-boundary", node, `server test must not import ${spec.text}`);
      }
      if (isWebTest) {
        if (spec.text === "node:sqlite") {
          bad("test-boundary", node, `web test must not import ${spec.text}`);
        } else if (resolved && (resolved.startsWith(server) || resolved === "src/server")) {
          bad("test-boundary", node, `web test must not import ${spec.text}`);
        }
      }
    };
    const visitTest = (n) => {
      if (!isDbTest) {
        if (ts.isPropertyAccessExpression(n) && n.name.text === "raw") {
          bad("test-boundary", n, "test files outside src/server/db.test.ts must not access .raw");
        } else if (
          ts.isElementAccessExpression(n) &&
          ts.isStringLiteralLike(n.argumentExpression) &&
          n.argumentExpression.text === "raw"
        ) {
          bad(
            "test-boundary",
            n,
            "test files outside src/server/db.test.ts must not access ['raw']",
          );
        }
      }
      if (ts.isImportDeclaration(n) || ts.isExportDeclaration(n)) {
        checkTestImport(n.moduleSpecifier, n);
      } else if (
        ts.isImportEqualsDeclaration(n) &&
        ts.isExternalModuleReference(n.moduleReference)
      ) {
        checkTestImport(n.moduleReference.expression, n);
      } else if (ts.isImportTypeNode(n) && ts.isLiteralTypeNode(n.argument)) {
        checkTestImport(n.argument.literal, n);
      } else if (
        ts.isCallExpression(n) &&
        (n.expression.kind === ts.SyntaxKind.ImportKeyword ||
          (ts.isIdentifier(n.expression) && n.expression.text === "require"))
      ) {
        checkTestImport(n.arguments[0], n);
      }
      if (isWebTest && ts.isIdentifier(n) && n.text === "createKernelApp") {
        bad("test-boundary", n, "web test must not reference createKernelApp");
      }
      ts.forEachChild(n, visitTest);
    };
    visitTest(ast);
  }
  const runtime = new Map(code.map((file) => [file, new Set()]));
  for (const edge of edges) if (!edge.typeOnly) runtime.get(edge.from).add(edge.to);
  const hard = cycles(runtime);
  for (const component of hard) report("cycle", component[0], component.join(", "));
  for (const component of cycles(graph))
    if (!hard.some((c) => c.every((f) => component.includes(f))))
      report("cycle", component[0], `type-only cycle: ${component.join(", ")}`);
  const rows = [...modules.values()].map((m) => {
    const unused = ["db", "ports"]
      .flatMap((k) => m[k].map((p) => `${k}.${p}`))
      .filter((p) => !m.uses.has(p));
    if (unused.length) signals.push(`${m.id}: no direct reference to ${unused.join(", ")}`);
    return { ...m, uses: unique(m.uses), imports: unique(m.imports), nodes: unique(m.nodes) };
  });
  const hardcodedModuleRefs =
    hardcodedRefs.literals + hardcodedRefs.imports + hardcodedRefs.tableConstants;
  return {
    files: code.length,
    modules: rows,
    edges,
    violations,
    signals,
    hardcodedModuleRefs,
    hardcodedModuleRefBreakdown: { ...hardcodedRefs },
  };
}
