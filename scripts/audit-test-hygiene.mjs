import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import ts from "typescript";

const DEFAULT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

// Explicit allowlist for dedicated architecture-contract tests that intentionally parse src/ AST.
// Ordinary unit, property, formal, integration, and E2E tests have zero exemption.
const ARCH_CONTRACT_TEST_ALLOWLIST = new Set([]);

const BANNED_VI_METHODS = new Set([
  "mock",
  "doMock",
  "unmock",
  "doUnmock",
  "spyOn",
  "resetModules",
  "fn",
  "hoisted",
  "importMock",
  "mockObject",
]);

const BANNED_NODE_MOCK_METHODS = new Set([
  "fn",
  "method",
  "module",
  "getter",
  "setter",
  "property",
  "timers",
  "reset",
  "restoreAll",
]);

const EXEC_CALLEE_NAMES = new Set([
  "spawn",
  "spawnSync",
  "exec",
  "execSync",
  "execFile",
  "execFileSync",
  "execAsync",
  "runCmd",
  "runProjectScript",
]);

const CP_EXEC_MEMBERS = new Set([
  "spawn",
  "spawnSync",
  "exec",
  "execSync",
  "execFile",
  "execFileSync",
  "fork",
]);

const FS_READ_MEMBERS = new Set([
  "readFileSync",
  "readFile",
  "openSync",
  "open",
  "createReadStream",
]);

const TIMERS_SLEEP_MEMBERS = new Set(["setTimeout"]);

function classifyBuiltinModuleFamily(spec) {
  if (spec === "fs" || spec === "node:fs") return "fs";
  if (spec === "fs/promises" || spec === "node:fs/promises") return "fs/promises";
  if (spec === "child_process" || spec === "node:child_process") return "cp";
  if (spec === "timers" || spec === "node:timers") return "timers";
  if (spec === "timers/promises" || spec === "node:timers/promises") return "timers/promises";
  if (spec === "util" || spec === "node:util") return "util";
  return null;
}

const BANNED_PROD_IDENTIFIERS = /^(?:fauxProvider|fauxAssistantMessage|DESK_MOCK_.*)$/;
const PROCESS_ASSERTION_RE = /^(?:toHaveBeenCalled|toBeCalled)/;

const toPosixRel = (rootDir, absPath) => path.relative(rootDir, absPath).split(path.sep).join("/");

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

function classifyHygieneRole(relPath) {
  const norm = relPath.replaceAll("\\", "/");
  const isCode =
    /\.(?:[cm]?[jt]sx?)$/.test(norm) && !norm.endsWith(".d.ts") && !norm.endsWith(".d.mts");
  const isColocatedTest = /^(?:src|scripts)\/.*\.(?:test|spec)\.(?:[cm]?[jt]sx?)$/.test(norm);
  const isProdSrc = norm.startsWith("src/") && isCode && !isColocatedTest;
  const isVerifySubfile = norm.startsWith("scripts/verify/") && isCode;
  const isVerifyEntryScript = /^scripts\/verify-[^/]+\.mjs$/.test(norm);
  const isTestFile = isColocatedTest || isVerifySubfile || isVerifyEntryScript;

  const isFastTestNoSleep =
    isColocatedTest ||
    norm.startsWith("scripts/verify/pbt/") ||
    norm.startsWith("scripts/verify/formal/") ||
    norm === "scripts/verify-formal.mjs";

  const isOrdinaryTestNoSrcRead =
    (isColocatedTest || isVerifySubfile || /^scripts\/verify-e2e-.*\.mjs$/.test(norm)) &&
    !ARCH_CONTRACT_TEST_ALLOWLIST.has(norm);

  return {
    norm,
    isCode,
    isProdSrc,
    isTestFile,
    isFastTestNoSleep,
    isOrdinaryTestNoSrcRead,
  };
}

function isForbiddenTestModuleSpecifier(spec, absFilePath, rootDir) {
  if (
    spec === "vitest" ||
    spec.startsWith("vitest/") ||
    spec.startsWith("@vitest/") ||
    spec === "node:test"
  ) {
    return true;
  }
  if (/(?:^|\/)openai-fixture(?:\.[cm]?[jt]s)?$/.test(spec)) return true;
  if (/\.(?:test|spec)(?:\.[cm]?[jt]sx?)?$/.test(spec)) return true;
  if (/(?:^|\/)__tests__(?:\/|$)/.test(spec)) return true;
  if (spec.startsWith(".")) {
    const resolvedPosix = toPosixRel(rootDir, path.resolve(path.dirname(absFilePath), spec));
    if (
      resolvedPosix.startsWith("scripts/") ||
      /\.(?:test|spec)(?:\.[cm]?[jt]sx?)?$/.test(resolvedPosix) ||
      /(?:^|\/)__tests__(?:\/|$)/.test(resolvedPosix)
    ) {
      return true;
    }
  }
  return false;
}

function statementAlwaysThrows(stmt) {
  if (!stmt) return false;
  if (ts.isThrowStatement(stmt)) return true;
  if (ts.isBlock(stmt)) {
    return stmt.statements.some((s) => statementAlwaysThrows(s));
  }
  return false;
}

function isEnvPropertyAccess(expr, targetNames) {
  const clean = unwrapExpr(expr);
  if (!clean) return null;
  if (ts.isPropertyAccessExpression(clean) && targetNames.has(clean.name.text)) {
    const recv = unwrapExpr(clean.expression);
    if (
      (ts.isIdentifier(recv) && (recv.text === "env" || recv.text === "rawEnv")) ||
      (ts.isPropertyAccessExpression(recv) &&
        ts.isIdentifier(recv.expression) &&
        recv.expression.text === "process" &&
        recv.name.text === "env")
    ) {
      return clean.name.text;
    }
  }
  if (
    ts.isElementAccessExpression(clean) &&
    clean.argumentExpression &&
    ts.isStringLiteralLike(clean.argumentExpression) &&
    targetNames.has(clean.argumentExpression.text)
  ) {
    return clean.argumentExpression.text;
  }
  return null;
}

function checkProdSourcePurity(relPath, absFilePath, rootDir, sf) {
  const violations = [];

  const checkSpec = (spec, pos) => {
    if (isForbiddenTestModuleSpecifier(spec, absFilePath, rootDir)) {
      violations.push({
        rule: "SRC_NO_TEST_IMPORT",
        file: relPath,
        line: lineOf(sf, pos),
        message: `Production source must never import test runner or fixture module "${spec}"`,
      });
    }
  };

  const visit = (node) => {
    if (
      (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) &&
      node.moduleSpecifier &&
      ts.isStringLiteralLike(node.moduleSpecifier)
    ) {
      checkSpec(node.moduleSpecifier.text, node.moduleSpecifier.getStart(sf));
    } else if (
      ts.isImportEqualsDeclaration(node) &&
      ts.isExternalModuleReference(node.moduleReference) &&
      ts.isStringLiteralLike(node.moduleReference.expression)
    ) {
      checkSpec(node.moduleReference.expression.text, node.moduleReference.expression.getStart(sf));
    } else if (ts.isCallExpression(node) && node.arguments.length >= 1) {
      const callee = unwrapExpr(node.expression);
      const firstArg = unwrapExpr(node.arguments[0]);
      if (
        firstArg &&
        ts.isStringLiteralLike(firstArg) &&
        (callee.kind === ts.SyntaxKind.ImportKeyword ||
          (ts.isIdentifier(callee) && callee.text === "require"))
      ) {
        checkSpec(firstArg.text, firstArg.getStart(sf));
      }
    }

    if (ts.isIdentifier(node) && BANNED_PROD_IDENTIFIERS.test(node.text)) {
      violations.push({
        rule: "SRC_NO_FAKE_TEST_BRANCH",
        file: relPath,
        line: lineOf(sf, node.getStart(sf)),
        message: `Forbidden fake/test double identifier "${node.text}" in production source`,
      });
    }

    if (
      ts.isPropertyAccessExpression(node) &&
      ts.isMetaProperty(node.expression) &&
      node.name.text === "vitest"
    ) {
      violations.push({
        rule: "SRC_NO_FAKE_TEST_BRANCH",
        file: relPath,
        line: lineOf(sf, node.getStart(sf)),
        message: "import.meta.vitest test branch is forbidden in production source",
      });
    }

    const testRunnerEnvKey = isEnvPropertyAccess(
      node,
      new Set(["VITEST", "VITEST_WORKER_ID", "JEST_WORKER_ID"]),
    );
    if (testRunnerEnvKey) {
      violations.push({
        rule: "SRC_NO_FAKE_TEST_BRANCH",
        file: relPath,
        line: lineOf(sf, node.getStart(sf)),
        message: `Test-runner environment check "${testRunnerEnvKey}" is forbidden in production source`,
      });
    }

    if (
      ts.isBinaryExpression(node) &&
      (node.operatorToken.kind === ts.SyntaxKind.EqualsEqualsEqualsToken ||
        node.operatorToken.kind === ts.SyntaxKind.EqualsEqualsToken)
    ) {
      const left = unwrapExpr(node.left);
      const right = unwrapExpr(node.right);
      const litSide = ts.isStringLiteralLike(right)
        ? right.text.trim().toLowerCase()
        : ts.isStringLiteralLike(left)
          ? left.text.trim().toLowerCase()
          : null;
      const exprSide = ts.isStringLiteralLike(right) ? left : right;

      if (litSide === "test" && isEnvPropertyAccess(exprSide, new Set(["NODE_ENV"]))) {
        violations.push({
          rule: "SRC_NO_FAKE_TEST_BRANCH",
          file: relPath,
          line: lineOf(sf, node.getStart(sf)),
          message: 'NODE_ENV === "test" branch is forbidden in production source',
        });
      } else if (
        (litSide === "mock" || litSide === "fake" || litSide === "test") &&
        exprSide &&
        ((ts.isIdentifier(exprSide) && /^(?:mode|aiMode)$/i.test(exprSide.text)) ||
          Boolean(isEnvPropertyAccess(exprSide, new Set(["AI_MODE"]))))
      ) {
        let enclosingIf = node.parent;
        while (enclosingIf && !ts.isIfStatement(enclosingIf) && !ts.isFunctionLike(enclosingIf)) {
          enclosingIf = enclosingIf.parent;
        }
        const isValidationThrow =
          enclosingIf &&
          ts.isIfStatement(enclosingIf) &&
          statementAlwaysThrows(enclosingIf.thenStatement);
        if (!isValidationThrow) {
          violations.push({
            rule: "SRC_NO_FAKE_TEST_BRANCH",
            file: relPath,
            line: lineOf(sf, node.getStart(sf)),
            message: `Fake/test mode branch ("${litSide}") returning synthetic data is forbidden in production source (only fail-closed throw validation is allowed)`,
          });
        }
      }
    }

    ts.forEachChild(node, visit);
  };
  visit(sf);
  return violations;
}

function extractAccessedMemberName(node) {
  if (ts.isPropertyAccessExpression(node)) return node.name.text;
  if (
    ts.isElementAccessExpression(node) &&
    node.argumentExpression &&
    ts.isStringLiteralLike(node.argumentExpression)
  ) {
    return node.argumentExpression.text;
  }
  return null;
}

function checkNoMockingAndProcessAssertions(relPath, sf) {
  const violations = [];
  const viAliases = new Set(["vi"]);
  const vitestNamespaces = new Set();
  const nodeMockAliases = new Set(["mock"]);

  for (const stmt of sf.statements) {
    if (!ts.isImportDeclaration(stmt) || !ts.isStringLiteralLike(stmt.moduleSpecifier)) continue;
    const spec = stmt.moduleSpecifier.text;
    const clause = stmt.importClause;
    if (!clause) continue;

    if (spec === "vitest" || spec.startsWith("@vitest/")) {
      if (clause.namedBindings && ts.isNamespaceImport(clause.namedBindings)) {
        vitestNamespaces.add(clause.namedBindings.name.text);
      } else if (clause.namedBindings && ts.isNamedImports(clause.namedBindings)) {
        for (const el of clause.namedBindings.elements) {
          const imported = (el.propertyName ?? el.name).text;
          if (imported === "vi") viAliases.add(el.name.text);
        }
      }
    } else if (spec === "node:test") {
      if (clause.namedBindings && ts.isNamedImports(clause.namedBindings)) {
        for (const el of clause.namedBindings.elements) {
          const imported = (el.propertyName ?? el.name).text;
          if (imported === "mock") {
            nodeMockAliases.add(el.name.text);
            violations.push({
              rule: "NO_MODULE_MOCKING",
              file: relPath,
              line: lineOf(sf, el.getStart(sf)),
              message: 'Importing "mock" from node:test is forbidden (zero module/spy hijacking)',
            });
          }
        }
      }
    }
  }

  const isViReceiver = (expr) => {
    const clean = unwrapExpr(expr);
    if (!clean) return false;
    if (ts.isIdentifier(clean) && viAliases.has(clean.text)) return true;
    if (
      ts.isPropertyAccessExpression(clean) &&
      clean.name.text === "vi" &&
      ts.isIdentifier(clean.expression) &&
      vitestNamespaces.has(clean.expression.text)
    ) {
      return true;
    }
    return false;
  };

  const isNodeMockReceiver = (expr) => {
    const clean = unwrapExpr(expr);
    if (!clean) return false;
    if (ts.isIdentifier(clean) && nodeMockAliases.has(clean.text)) return true;
    if (ts.isPropertyAccessExpression(clean) && clean.name.text === "mock") return true;
    return false;
  };

  const visit = (node) => {
    if (ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node)) {
      const member = extractAccessedMemberName(node);
      if (member) {
        if (isViReceiver(node.expression) && BANNED_VI_METHODS.has(member)) {
          violations.push({
            rule: "NO_MODULE_MOCKING",
            file: relPath,
            line: lineOf(sf, node.getStart(sf)),
            message: `Forbidden Vitest mocking/spy API "vi.${member}"`,
          });
        } else if (isNodeMockReceiver(node.expression) && BANNED_NODE_MOCK_METHODS.has(member)) {
          violations.push({
            rule: "NO_MODULE_MOCKING",
            file: relPath,
            line: lineOf(sf, node.getStart(sf)),
            message: `Forbidden node:test mocking/spy API "mock.${member}"`,
          });
        } else if (PROCESS_ASSERTION_RE.test(member)) {
          violations.push({
            rule: "NO_PROCESS_ASSERTION",
            file: relPath,
            line: lineOf(sf, node.getStart(sf)),
            message: `Forbidden process/spy call-count assertion ".${member}(...)"; assert observable outputs or persisted state instead`,
          });
        }
      }
    } else if (
      ts.isVariableDeclaration(node) &&
      ts.isObjectBindingPattern(node.name) &&
      node.initializer &&
      isViReceiver(node.initializer)
    ) {
      for (const el of node.name.elements) {
        const prop = el.propertyName ?? el.name;
        if (ts.isIdentifier(prop) && BANNED_VI_METHODS.has(prop.text)) {
          violations.push({
            rule: "NO_MODULE_MOCKING",
            file: relPath,
            line: lineOf(sf, el.getStart(sf)),
            message: `Forbidden destructured Vitest mocking/spy API "vi.${prop.text}"`,
          });
        }
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return violations;
}

function extractStaticModuleRequireOrImport(expr) {
  let cur = unwrapExpr(expr);
  if (cur && ts.isAwaitExpression(cur)) cur = unwrapExpr(cur.expression);
  if (!cur || !ts.isCallExpression(cur) || cur.arguments.length < 1) return null;
  const callee = unwrapExpr(cur.expression);
  const firstArg = unwrapExpr(cur.arguments[0]);
  if (!firstArg || !ts.isStringLiteralLike(firstArg)) return null;
  if (
    callee.kind === ts.SyntaxKind.ImportKeyword ||
    (ts.isIdentifier(callee) && callee.text === "require")
  ) {
    return firstArg.text;
  }
  return null;
}

function buildModuleBindingTracker(sf) {
  const moduleNs = new Map([
    ["globalThis", "global"],
    ["global", "global"],
    ["window", "global"],
  ]);
  const fsReadFns = new Set();
  const cpExecFns = new Set(EXEC_CALLEE_NAMES);
  const timerSleepFns = new Set(["setTimeout"]);
  const promisifyFns = new Set(["promisify"]);
  const timersPromisesImportSites = [];

  const registerImportedMember = (family, importedName, localName) => {
    if (!family || !localName) return;
    if (family === "fs" || family === "fs/promises") {
      if (importedName === "promises" && family === "fs") {
        moduleNs.set(localName, "fs/promises");
      } else if (FS_READ_MEMBERS.has(importedName)) {
        fsReadFns.add(localName);
      }
    } else if (family === "cp") {
      if (CP_EXEC_MEMBERS.has(importedName)) {
        cpExecFns.add(localName);
      }
    } else if (family === "timers" || family === "timers/promises") {
      if (importedName === "promises" && family === "timers") {
        moduleNs.set(localName, "timers/promises");
      } else if (TIMERS_SLEEP_MEMBERS.has(importedName)) {
        timerSleepFns.add(localName);
      }
    } else if (family === "util") {
      if (importedName === "promisify") {
        promisifyFns.add(localName);
      }
    } else if (family === "global") {
      if (TIMERS_SLEEP_MEMBERS.has(importedName)) {
        timerSleepFns.add(localName);
      }
    }
  };

  for (const stmt of sf.statements) {
    if (ts.isImportDeclaration(stmt) && ts.isStringLiteralLike(stmt.moduleSpecifier)) {
      const spec = stmt.moduleSpecifier.text;
      const family = classifyBuiltinModuleFamily(spec);
      if (family === "timers/promises") {
        timersPromisesImportSites.push({ spec, pos: stmt.getStart(sf) });
      }
      if (!family || !stmt.importClause) continue;
      const clause = stmt.importClause;
      if (clause.name) {
        moduleNs.set(clause.name.text, family);
      }
      const bindings = clause.namedBindings;
      if (bindings && ts.isNamespaceImport(bindings)) {
        moduleNs.set(bindings.name.text, family);
      } else if (bindings && ts.isNamedImports(bindings)) {
        for (const el of bindings.elements) {
          const imported = (el.propertyName ?? el.name).text;
          registerImportedMember(family, imported, el.name.text);
        }
      }
    } else if (
      ts.isImportEqualsDeclaration(stmt) &&
      ts.isExternalModuleReference(stmt.moduleReference) &&
      ts.isStringLiteralLike(stmt.moduleReference.expression)
    ) {
      const spec = stmt.moduleReference.expression.text;
      const family = classifyBuiltinModuleFamily(spec);
      if (family === "timers/promises") {
        timersPromisesImportSites.push({ spec, pos: stmt.getStart(sf) });
      }
      if (family) moduleNs.set(stmt.name.text, family);
    }
  }

  const resolveModuleFamily = (expr) => {
    const clean = unwrapExpr(expr);
    if (!clean) return null;
    if (ts.isAwaitExpression(clean)) return resolveModuleFamily(clean.expression);
    const reqSpec = extractStaticModuleRequireOrImport(clean);
    if (reqSpec) return classifyBuiltinModuleFamily(reqSpec);
    if (ts.isIdentifier(clean)) return moduleNs.get(clean.text) ?? null;
    if (ts.isPropertyAccessExpression(clean) || ts.isElementAccessExpression(clean)) {
      const member = extractAccessedMemberName(clean);
      const recvFam = resolveModuleFamily(clean.expression);
      if (!member || !recvFam) return null;
      if (member === "default") return recvFam;
      if (member === "promises" && recvFam === "fs") return "fs/promises";
      if (member === "promises" && recvFam === "timers") return "timers/promises";
    }
    return null;
  };

  const unwrapPromisifyArg = (expr) => {
    const clean = unwrapExpr(expr);
    if (!clean || !ts.isCallExpression(clean) || clean.arguments.length < 1) return null;
    const callee = unwrapExpr(clean.expression);
    if (ts.isIdentifier(callee) && promisifyFns.has(callee.text)) {
      return unwrapExpr(clean.arguments[0]);
    }
    if (ts.isPropertyAccessExpression(callee) || ts.isElementAccessExpression(callee)) {
      const member = extractAccessedMemberName(callee);
      const recvFam = resolveModuleFamily(callee.expression);
      if (member === "promisify" && (recvFam === "util" || ts.isIdentifier(callee.expression))) {
        return unwrapExpr(clean.arguments[0]);
      }
    }
    return null;
  };

  const isFsReadCallee = (expr) => {
    const clean = unwrapExpr(expr);
    if (!clean) return false;
    const promArg = unwrapPromisifyArg(clean);
    if (promArg) return isFsReadCallee(promArg);
    if (ts.isIdentifier(clean)) {
      return (
        fsReadFns.has(clean.text) || clean.text === "readFileSync" || clean.text === "readFile"
      );
    }
    if (ts.isPropertyAccessExpression(clean) || ts.isElementAccessExpression(clean)) {
      const member = extractAccessedMemberName(clean);
      if (!member || !FS_READ_MEMBERS.has(member)) return false;
      const recvFam = resolveModuleFamily(clean.expression);
      if (recvFam === "fs" || recvFam === "fs/promises") return true;
      if (member === "readFileSync" || member === "readFile") {
        if (
          ts.isPropertyAccessExpression(clean.expression) &&
          clean.expression.name.text === "sys"
        ) {
          return false;
        }
        return true;
      }
    }
    return false;
  };

  const isCpExecCallee = (expr) => {
    const clean = unwrapExpr(expr);
    if (!clean) return false;
    const promArg = unwrapPromisifyArg(clean);
    if (promArg) return isCpExecCallee(promArg);
    if (ts.isIdentifier(clean)) {
      return cpExecFns.has(clean.text) || EXEC_CALLEE_NAMES.has(clean.text);
    }
    if (ts.isPropertyAccessExpression(clean) || ts.isElementAccessExpression(clean)) {
      const member = extractAccessedMemberName(clean);
      if (!member) return false;
      const recvFam = resolveModuleFamily(clean.expression);
      if (recvFam === "cp" && CP_EXEC_MEMBERS.has(member)) return true;
      return EXEC_CALLEE_NAMES.has(member);
    }
    return false;
  };

  const isTimerSleepCallee = (expr) => {
    const clean = unwrapExpr(expr);
    if (!clean) return false;
    const promArg = unwrapPromisifyArg(clean);
    if (promArg) return isTimerSleepCallee(promArg);
    if (ts.isIdentifier(clean)) {
      return timerSleepFns.has(clean.text);
    }
    if (ts.isPropertyAccessExpression(clean) || ts.isElementAccessExpression(clean)) {
      const member = extractAccessedMemberName(clean);
      if (!member || !TIMERS_SLEEP_MEMBERS.has(member)) return false;
      const recvFam = resolveModuleFamily(clean.expression);
      if (recvFam === "timers" || recvFam === "timers/promises" || recvFam === "global") {
        return true;
      }
      const recv = unwrapExpr(clean.expression);
      if (ts.isIdentifier(recv) && (recv.text === "timers" || recv.text === "globalThis")) {
        return true;
      }
    }
    return false;
  };

  const varDecls = [];
  const collectDecls = (node) => {
    if (ts.isCallExpression(node)) {
      const reqSpec = extractStaticModuleRequireOrImport(node);
      if (reqSpec && classifyBuiltinModuleFamily(reqSpec) === "timers/promises") {
        timersPromisesImportSites.push({
          spec: reqSpec,
          pos: node.getStart(sf),
        });
      }
    }
    if (ts.isVariableDeclaration(node) && node.initializer) {
      varDecls.push(node);
    }
    ts.forEachChild(node, collectDecls);
  };
  collectDecls(sf);

  // Fixed-point propagation across variable aliases, object destructuring, and promisify(...) wrappers
  for (let pass = 0; pass < 4; pass += 1) {
    let changed = false;
    const addSet = (set, key) => {
      if (!set.has(key)) {
        set.add(key);
        changed = true;
      }
    };
    const setMap = (map, key, val) => {
      if (map.get(key) !== val) {
        map.set(key, val);
        changed = true;
      }
    };

    for (const decl of varDecls) {
      const init = unwrapExpr(decl.initializer);
      if (!init) continue;
      if (ts.isIdentifier(decl.name)) {
        const local = decl.name.text;
        const fam = resolveModuleFamily(init);
        if (fam) setMap(moduleNs, local, fam);
        if (isFsReadCallee(init)) addSet(fsReadFns, local);
        if (isCpExecCallee(init)) addSet(cpExecFns, local);
        if (isTimerSleepCallee(init)) addSet(timerSleepFns, local);
        if (
          (ts.isIdentifier(init) && promisifyFns.has(init.text)) ||
          ((ts.isPropertyAccessExpression(init) || ts.isElementAccessExpression(init)) &&
            extractAccessedMemberName(init) === "promisify" &&
            resolveModuleFamily(init.expression) === "util")
        ) {
          addSet(promisifyFns, local);
        }
      } else if (ts.isObjectBindingPattern(decl.name)) {
        const fam = resolveModuleFamily(init);
        if (!fam) continue;
        const prevNsSize = moduleNs.size;
        const prevFsSize = fsReadFns.size;
        const prevCpSize = cpExecFns.size;
        const prevTmSize = timerSleepFns.size;
        const prevPrSize = promisifyFns.size;
        for (const el of decl.name.elements) {
          if (!ts.isIdentifier(el.name)) continue;
          const propNode = el.propertyName ?? el.name;
          const propName =
            ts.isIdentifier(propNode) || ts.isStringLiteralLike(propNode) ? propNode.text : null;
          if (propName) registerImportedMember(fam, propName, el.name.text);
        }
        if (
          moduleNs.size !== prevNsSize ||
          fsReadFns.size !== prevFsSize ||
          cpExecFns.size !== prevCpSize ||
          timerSleepFns.size !== prevTmSize ||
          promisifyFns.size !== prevPrSize
        ) {
          changed = true;
        }
      }
    }
    if (!changed) break;
  }

  return {
    timersPromisesImportSites,
    isFsReadCallee,
    isCpExecCallee,
    isTimerSleepCallee,
  };
}

function checkNoBareSleepInFastTests(relPath, sf, bindings) {
  const violations = [];

  for (const site of bindings.timersPromisesImportSites) {
    violations.push({
      rule: "NO_BARE_SLEEP_IN_FAST_TESTS",
      file: relPath,
      line: lineOf(sf, site.pos),
      message: `Importing "${site.spec}" for real-time sleep is forbidden in unit/property/formal tests; use deterministic virtual clocks or direct event barriers`,
    });
  }

  const visit = (node) => {
    if (ts.isCallExpression(node)) {
      if (bindings.isTimerSleepCallee(node.expression)) {
        violations.push({
          rule: "NO_BARE_SLEEP_IN_FAST_TESTS",
          file: relPath,
          line: lineOf(sf, node.getStart(sf)),
          message:
            "Bare setTimeout(...) wait is forbidden in unit/property/formal tests; use deterministic virtual clocks or synchronous/promise barriers",
        });
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return violations;
}

function collectVarInitializers(sf) {
  const map = new Map();
  const visit = (node) => {
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer) {
      if (!map.has(node.name.text)) {
        map.set(node.name.text, node.initializer);
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return map;
}

function isTempDirExpr(expr, varInits, seen = new Set()) {
  const clean = unwrapExpr(expr);
  if (!clean) return false;
  if (ts.isAwaitExpression(clean)) return isTempDirExpr(clean.expression, varInits, seen);
  if (ts.isIdentifier(clean)) {
    if (seen.has(clean.text)) return false;
    seen.add(clean.text);
    const init = varInits.get(clean.text);
    return init ? isTempDirExpr(init, varInits, seen) : false;
  }
  if (ts.isCallExpression(clean)) {
    const callee = unwrapExpr(clean.expression);
    const fnName = ts.isIdentifier(callee)
      ? callee.text
      : ts.isPropertyAccessExpression(callee)
        ? callee.name.text
        : "";
    if (/^(?:mkdtemp|mkdtempSync|tmpdir|materializeCowSandbox)$/.test(fnName)) return true;
    if ((fnName === "join" || fnName === "resolve") && clean.arguments.length > 0) {
      return isTempDirExpr(clean.arguments[0], varInits, seen);
    }
  }
  if (ts.isPropertyAccessExpression(clean) && clean.name.text === "sandboxDir") {
    return isTempDirExpr(clean.expression, varInits, seen);
  }
  return false;
}

function evaluateRepoAnchorExpr(expr, varInits, absFilePath, rootDir, seen = new Set()) {
  const clean = unwrapExpr(expr);
  if (!clean) return null;
  if (isTempDirExpr(clean, varInits)) return { kind: "temp" };

  if (ts.isStringLiteralLike(clean)) {
    return { kind: "literal", value: clean.text };
  }
  if (ts.isTemplateExpression(clean)) {
    let headVal = clean.head.text;
    for (const span of clean.templateSpans) {
      const sub = evaluateRepoAnchorExpr(span.expression, varInits, absFilePath, rootDir, seen);
      if (sub?.kind === "temp") return { kind: "temp" };
      const piece = sub?.kind === "path" || sub?.kind === "literal" ? sub.value : "__DYNAMIC__";
      headVal += piece + span.literal.text;
    }
    return { kind: "literal", value: headVal };
  }
  if (ts.isIdentifier(clean)) {
    if (clean.text === "__dirname") return { kind: "path", value: path.dirname(absFilePath) };
    if (clean.text === "__filename") return { kind: "path", value: absFilePath };
    if (seen.has(clean.text)) return null;
    seen.add(clean.text);
    const init = varInits.get(clean.text);
    return init ? evaluateRepoAnchorExpr(init, varInits, absFilePath, rootDir, seen) : null;
  }
  if (ts.isPropertyAccessExpression(clean) && ts.isMetaProperty(clean.expression)) {
    if (clean.name.text === "dirname") return { kind: "path", value: path.dirname(absFilePath) };
    if (clean.name.text === "filename") return { kind: "path", value: absFilePath };
    if (clean.name.text === "url") {
      return { kind: "url", value: pathToFileURL(absFilePath).href };
    }
  }
  if (
    ts.isNewExpression(clean) &&
    ts.isIdentifier(clean.expression) &&
    clean.expression.text === "URL"
  ) {
    const args = clean.arguments ?? [];
    if (args.length >= 2) {
      const relPart = evaluateRepoAnchorExpr(args[0], varInits, absFilePath, rootDir, seen);
      const basePart = evaluateRepoAnchorExpr(args[1], varInits, absFilePath, rootDir, seen);
      if ((relPart?.kind === "literal" || relPart?.kind === "path") && basePart?.kind === "url") {
        try {
          const resolvedUrl = new URL(relPart.value, basePart.value);
          return { kind: "path", value: fileURLToPath(resolvedUrl) };
        } catch {
          return null;
        }
      }
    }
  }
  if (ts.isCallExpression(clean)) {
    const callee = unwrapExpr(clean.expression);
    if (
      ts.isPropertyAccessExpression(callee) &&
      ts.isIdentifier(callee.expression) &&
      callee.expression.text === "process" &&
      callee.name.text === "cwd"
    ) {
      return { kind: "path", value: rootDir };
    }
    const fnName = ts.isIdentifier(callee)
      ? callee.text
      : ts.isPropertyAccessExpression(callee)
        ? callee.name.text
        : "";
    if (fnName === "fileURLToPath" && clean.arguments.length >= 1) {
      const inner = evaluateRepoAnchorExpr(
        clean.arguments[0],
        varInits,
        absFilePath,
        rootDir,
        seen,
      );
      if (inner?.kind === "path") return inner;
      if (inner?.kind === "url") {
        try {
          return { kind: "path", value: fileURLToPath(inner.value) };
        } catch {
          return null;
        }
      }
    }
    if ((fnName === "join" || fnName === "resolve") && clean.arguments.length >= 1) {
      const first = evaluateRepoAnchorExpr(
        clean.arguments[0],
        varInits,
        absFilePath,
        rootDir,
        seen,
      );
      if (!first || first.kind === "temp") return first;
      const basePath = first.kind === "path" ? first.value : path.resolve(rootDir, first.value);
      const restSegments = [];
      for (let i = 1; i < clean.arguments.length; i += 1) {
        const seg = evaluateRepoAnchorExpr(
          clean.arguments[i],
          varInits,
          absFilePath,
          rootDir,
          seen,
        );
        if (seg?.kind === "temp") return { kind: "temp" };
        restSegments.push(
          seg && (seg.kind === "literal" || seg.kind === "path") ? seg.value : "__DYNAMIC__",
        );
      }
      return { kind: "path", value: path.resolve(basePath, ...restSegments) };
    }
  }
  return null;
}

function resolvesToRepoSrcTsFile(evaluated, absFilePath, rootDir) {
  if (!evaluated || evaluated.kind === "temp") return null;
  const candidates = [];
  if (evaluated.kind === "path") {
    candidates.push(evaluated.value);
  } else if (evaluated.kind === "literal") {
    candidates.push(path.resolve(rootDir, evaluated.value));
    if (evaluated.value.startsWith(".")) {
      candidates.push(path.resolve(path.dirname(absFilePath), evaluated.value));
    }
  }
  for (const cand of candidates) {
    const rel = toPosixRel(rootDir, cand);
    if (rel.startsWith("src/") && /(?:\.tsx?|__DYNAMIC__)$/.test(rel)) {
      return rel;
    }
  }
  return null;
}

function checkNoSrcTextAssertion(relPath, absFilePath, rootDir, sf, varInits, bindings) {
  const violations = [];
  const visit = (node) => {
    if (ts.isCallExpression(node) && node.arguments.length >= 1) {
      if (bindings.isFsReadCallee(node.expression)) {
        const evaluated = evaluateRepoAnchorExpr(node.arguments[0], varInits, absFilePath, rootDir);
        const hitRel = resolvesToRepoSrcTsFile(evaluated, absFilePath, rootDir);
        if (hitRel) {
          violations.push({
            rule: "NO_SRC_TEXT_ASSERTION",
            file: relPath,
            line: lineOf(sf, node.getStart(sf)),
            message: `Ordinary test must not read production source text ("${hitRel}") via fs read/open APIs for string/regex assertions; execute real modules instead`,
          });
        }
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return violations;
}

function extractStaticStrings(expr, varInits, out = [], seen = new Set()) {
  const clean = unwrapExpr(expr);
  if (!clean) return out;
  if (ts.isStringLiteralLike(clean)) {
    out.push(clean.text);
  } else if (ts.isTemplateExpression(clean)) {
    let buf = clean.head.text;
    for (const span of clean.templateSpans) {
      const inner = extractStaticStrings(span.expression, varInits, [], seen);
      buf += (inner[0] ?? "__EXPR__") + span.literal.text;
    }
    out.push(buf);
  } else if (ts.isArrayLiteralExpression(clean)) {
    for (const el of clean.elements) {
      if (ts.isSpreadElement(el)) extractStaticStrings(el.expression, varInits, out, seen);
      else extractStaticStrings(el, varInits, out, seen);
    }
  } else if (ts.isIdentifier(clean) && !seen.has(clean.text)) {
    seen.add(clean.text);
    const init = varInits.get(clean.text);
    if (init) extractStaticStrings(init, varInits, out, seen);
  }
  return out;
}

function detectBlindKillReason(tokens) {
  if (tokens.length === 0) return null;
  const joined = tokens.join(" ");
  const firstBase = path.posix
    .basename(tokens[0].trim().replaceAll("\\", "/"))
    .toLowerCase()
    .replace(/\.exe$/, "");
  if (firstBase === "pkill" || firstBase === "killall") {
    return `blind process-name kill command "${firstBase}"`;
  }
  if (
    /^(?:pkill|killall)(?:\s|$)/i.test(tokens[0].trim()) ||
    /(?:^|[;&|\s])(?:pkill|killall)\s+/i.test(joined)
  ) {
    return 'blind process-name kill command ("pkill" / "killall")';
  }
  const mentionsTaskkill = firstBase === "taskkill" || /\btaskkill(?:\.exe)?\b/i.test(joined);
  const hasImFlag =
    tokens.some((t) => /^(?:\/im|-im)$/i.test(t.trim())) ||
    /\btaskkill(?:\.exe)?\b[^\n]*\s(?:\/im|-im)\b/i.test(joined);
  if (mentionsTaskkill && hasImFlag) {
    return 'blind process-name kill "taskkill /im" (use recorded child PID with "/pid" instead)';
  }
  return null;
}

function checkNoBlindProcessKill(relPath, sf, varInits, bindings) {
  if (relPath === "scripts/audit-test-hygiene.mjs") return [];
  const violations = [];

  const visit = (node) => {
    if (ts.isCallExpression(node) && node.arguments.length >= 1) {
      if (bindings.isCpExecCallee(node.expression)) {
        const tokens = [];
        for (const arg of node.arguments.slice(0, 2)) {
          extractStaticStrings(arg, varInits, tokens);
        }
        const reason = detectBlindKillReason(tokens);
        if (reason) {
          violations.push({
            rule: "NO_BLIND_PROCESS_KILL",
            file: relPath,
            line: lineOf(sf, node.getStart(sf)),
            message: `Forbidden ${reason}; terminate only recorded child PIDs`,
          });
        }
      }
    } else if (ts.isObjectLiteralExpression(node)) {
      let cmdProp = null;
      let argsProp = null;
      for (const prop of node.properties) {
        if (!ts.isPropertyAssignment(prop) || !ts.isIdentifier(prop.name)) continue;
        if (prop.name.text === "command") cmdProp = prop.initializer;
        else if (prop.name.text === "args") argsProp = prop.initializer;
      }
      if (cmdProp) {
        const tokens = [];
        extractStaticStrings(cmdProp, varInits, tokens);
        if (argsProp) extractStaticStrings(argsProp, varInits, tokens);
        const reason = detectBlindKillReason(tokens);
        if (reason) {
          violations.push({
            rule: "NO_BLIND_PROCESS_KILL",
            file: relPath,
            line: lineOf(sf, node.getStart(sf)),
            message: `Forbidden ${reason}; terminate only recorded child PIDs`,
          });
        }
      }
    } else if (ts.isArrayLiteralExpression(node)) {
      const elems = [];
      for (const el of node.elements) {
        if (ts.isStringLiteralLike(el)) elems.push(el.text.trim());
      }
      if (elems.some((t) => /^(?:\/im|-im)$/i.test(t))) {
        const parentCall = node.parent;
        const alreadyReportedOnCall =
          parentCall &&
          ts.isCallExpression(parentCall) &&
          bindings.isCpExecCallee(parentCall.expression);
        if (!alreadyReportedOnCall && elems.some((t) => /\.exe$/i.test(t) || /taskkill/i.test(t))) {
          violations.push({
            rule: "NO_BLIND_PROCESS_KILL",
            file: relPath,
            line: lineOf(sf, node.getStart(sf)),
            message:
              'Forbidden blind process-name kill argv containing "/im"; use "/pid" with a recorded PID',
          });
        }
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return violations;
}

const DEFAULT_TEST_API_ROOTS = new Set(["describe", "it", "test", "suite", "bench", "vi"]);
const DEFAULT_BANNED_TEST_GLOBALS = new Set(["fit", "fdescribe", "xit", "xtest", "xdescribe"]);
const BANNED_TEST_MODIFIERS = new Set(["only", "skip", "todo", "skipIf", "runIf", "fixme"]);
const BANNED_TEST_OPTION_KEYS = new Set(["only", "skip", "todo"]);

function isTestFrameworkModule(spec) {
  return (
    spec === "vitest" ||
    spec.startsWith("@vitest/") ||
    spec === "node:test" ||
    spec === "@playwright/test" ||
    spec === "playwright-core"
  );
}

function checkNoFocusedOrSkippedTests(relPath, sf) {
  const violations = [];
  const testApiRoots = new Set(DEFAULT_TEST_API_ROOTS);
  const viRoots = new Set(["vi"]);
  const bannedDirectCallees = new Set(DEFAULT_BANNED_TEST_GLOBALS);
  const testNamespaces = new Set();

  for (const stmt of sf.statements) {
    if (!ts.isImportDeclaration(stmt) || !ts.isStringLiteralLike(stmt.moduleSpecifier)) continue;
    const spec = stmt.moduleSpecifier.text;
    const clause = stmt.importClause;
    if (!clause || !isTestFrameworkModule(spec)) continue;

    if (clause.name && spec === "node:test") {
      testApiRoots.add(clause.name.text);
    }
    if (clause.namedBindings && ts.isNamespaceImport(clause.namedBindings)) {
      testNamespaces.add(clause.namedBindings.name.text);
    } else if (clause.namedBindings && ts.isNamedImports(clause.namedBindings)) {
      for (const el of clause.namedBindings.elements) {
        const imported = (el.propertyName ?? el.name).text;
        const local = el.name.text;
        if (DEFAULT_TEST_API_ROOTS.has(imported)) {
          testApiRoots.add(local);
          if (imported === "vi") viRoots.add(local);
        } else if (
          DEFAULT_BANNED_TEST_GLOBALS.has(imported) ||
          BANNED_TEST_MODIFIERS.has(imported)
        ) {
          bannedDirectCallees.add(local);
        }
      }
    }
  }

  const varDecls = [];
  const collectDecls = (node) => {
    if (ts.isVariableDeclaration(node) && node.initializer) varDecls.push(node);
    ts.forEachChild(node, collectDecls);
  };
  collectDecls(sf);

  for (let pass = 0; pass < 3; pass += 1) {
    let changed = false;
    for (const decl of varDecls) {
      const init = unwrapExpr(decl.initializer);
      if (!init) continue;
      if (ts.isIdentifier(decl.name) && ts.isIdentifier(init)) {
        if (testApiRoots.has(init.text) && !testApiRoots.has(decl.name.text)) {
          testApiRoots.add(decl.name.text);
          if (viRoots.has(init.text)) viRoots.add(decl.name.text);
          changed = true;
        }
        if (bannedDirectCallees.has(init.text) && !bannedDirectCallees.has(decl.name.text)) {
          bannedDirectCallees.add(decl.name.text);
          changed = true;
        }
      } else if (
        ts.isObjectBindingPattern(decl.name) &&
        ts.isIdentifier(init) &&
        testNamespaces.has(init.text)
      ) {
        for (const el of decl.name.elements) {
          if (!ts.isIdentifier(el.name)) continue;
          const propNode = el.propertyName ?? el.name;
          const propName =
            ts.isIdentifier(propNode) || ts.isStringLiteralLike(propNode) ? propNode.text : null;
          if (!propName) continue;
          if (DEFAULT_TEST_API_ROOTS.has(propName) && !testApiRoots.has(el.name.text)) {
            testApiRoots.add(el.name.text);
            if (propName === "vi") viRoots.add(el.name.text);
            changed = true;
          } else if (
            (DEFAULT_BANNED_TEST_GLOBALS.has(propName) || BANNED_TEST_MODIFIERS.has(propName)) &&
            !bannedDirectCallees.has(el.name.text)
          ) {
            bannedDirectCallees.add(el.name.text);
            changed = true;
          }
        }
      }
    }
    if (!changed) break;
  }

  const resolveChainRootKind = (expr) => {
    const clean = unwrapExpr(expr);
    if (!clean) return null;
    if (ts.isIdentifier(clean)) {
      if (viRoots.has(clean.text)) return "vi";
      if (testApiRoots.has(clean.text) || bannedDirectCallees.has(clean.text)) return "runner";
      return null;
    }
    if (ts.isPropertyAccessExpression(clean) || ts.isElementAccessExpression(clean)) {
      const recv = unwrapExpr(clean.expression);
      const member = extractAccessedMemberName(clean);
      if (recv && ts.isIdentifier(recv) && testNamespaces.has(recv.text)) {
        if (member === "vi") return "vi";
        if (
          member &&
          (DEFAULT_TEST_API_ROOTS.has(member) ||
            DEFAULT_BANNED_TEST_GLOBALS.has(member) ||
            BANNED_TEST_MODIFIERS.has(member))
        ) {
          return "runner";
        }
        return null;
      }
      return resolveChainRootKind(clean.expression);
    }
    if (ts.isCallExpression(clean)) {
      return resolveChainRootKind(clean.expression);
    }
    return null;
  };

  const visit = (node) => {
    if (ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node)) {
      const member = extractAccessedMemberName(node);
      if (member && BANNED_TEST_MODIFIERS.has(member)) {
        const rootKind = resolveChainRootKind(node.expression);
        if (rootKind !== null) {
          violations.push({
            rule: "NO_FOCUSED_OR_SKIPPED_TEST",
            file: relPath,
            line: lineOf(sf, node.getStart(sf)),
            message: `Forbidden focused/skipped test modifier ".${member}"; fix and run tests unconditionally or delete obsolete tests`,
          });
        }
      }
    } else if (ts.isCallExpression(node)) {
      const callee = unwrapExpr(node.expression);
      if (callee && ts.isIdentifier(callee) && bannedDirectCallees.has(callee.text)) {
        violations.push({
          rule: "NO_FOCUSED_OR_SKIPPED_TEST",
          file: relPath,
          line: lineOf(sf, callee.getStart(sf)),
          message: `Forbidden focused/skipped test helper "${callee.text}(...)"; fix and run tests unconditionally`,
        });
      } else if (
        callee &&
        resolveChainRootKind(callee) === "runner" &&
        node.arguments.length >= 2
      ) {
        const optArg = unwrapExpr(node.arguments[1]);
        if (optArg && ts.isObjectLiteralExpression(optArg)) {
          for (const prop of optArg.properties) {
            if (ts.isPropertyAssignment(prop)) {
              const key =
                ts.isIdentifier(prop.name) || ts.isStringLiteralLike(prop.name)
                  ? prop.name.text
                  : null;
              if (!key || !BANNED_TEST_OPTION_KEYS.has(key)) continue;
              const val = unwrapExpr(prop.initializer);
              const isExplicitOff =
                val &&
                (val.kind === ts.SyntaxKind.FalseKeyword ||
                  (ts.isIdentifier(val) && val.text === "undefined"));
              if (!isExplicitOff) {
                violations.push({
                  rule: "NO_FOCUSED_OR_SKIPPED_TEST",
                  file: relPath,
                  line: lineOf(sf, prop.getStart(sf)),
                  message: `Forbidden test registration option "{ ${key}: ... }"; fix and run tests unconditionally`,
                });
              }
            } else if (
              ts.isShorthandPropertyAssignment(prop) &&
              BANNED_TEST_OPTION_KEYS.has(prop.name.text)
            ) {
              violations.push({
                rule: "NO_FOCUSED_OR_SKIPPED_TEST",
                file: relPath,
                line: lineOf(sf, prop.getStart(sf)),
                message: `Forbidden test registration option "{ ${prop.name.text} }"; fix and run tests unconditionally`,
              });
            }
          }
        }
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return violations;
}

const SUPPRESSION_COMMENT_RE = new RegExp(
  [
    `@(?:${"ts" + "-ignore"}|${"ts-expect" + "-error"}|ts-nocheck)\\b`,
    `\\b${"eslint" + "-disable"}(?:-(?:next-line|line))?\\b`,
    `\\b${"biome" + "-ignore"}\\b`,
    "\\b(?:v8|c8|istanbul)\\s+ignore\\b",
  ].join("|"),
);

function checkNoSuppressionComments(relPath, sourceText, sf) {
  const violations = [];

  const inspectTriviaRange = (triviaStart, triviaEnd) => {
    if (triviaEnd <= triviaStart) return;
    const slice = sourceText.slice(triviaStart, triviaEnd);
    if (!slice.includes("//") && !slice.includes("/*")) return;
    const scanner = ts.createScanner(
      ts.ScriptTarget.Latest,
      false,
      ts.LanguageVariant.Standard,
      slice,
    );
    let tok = scanner.scan();
    while (tok !== ts.SyntaxKind.EndOfFileToken) {
      if (
        tok === ts.SyntaxKind.SingleLineCommentTrivia ||
        tok === ts.SyntaxKind.MultiLineCommentTrivia
      ) {
        const text = scanner.getTokenText();
        const match = SUPPRESSION_COMMENT_RE.exec(text);
        if (match) {
          const absPos = triviaStart + scanner.getTokenStart();
          violations.push({
            rule: "NO_SUPPRESSION_COMMENT",
            file: relPath,
            line: lineOf(sf, absPos),
            message: `Suppression comment "${match[0]}" is forbidden; fix the underlying type, lint, or coverage defect directly instead of suppressing it`,
          });
        }
      }
      tok = scanner.scan();
    }
  };

  const walkCst = (node) => {
    const children = node.getChildren(sf);
    if (children.length === 0) {
      inspectTriviaRange(node.getFullStart(), node.getStart(sf));
      return;
    }
    for (const child of children) {
      walkCst(child);
    }
  };
  walkCst(sf);
  return violations;
}

export function auditHygieneSource(relPath, sourceText, options = {}) {
  const rootDir = options.rootDir ?? DEFAULT_ROOT;
  const role = classifyHygieneRole(relPath);
  if (!role.isCode) return [];

  const absFilePath = path.resolve(rootDir, role.norm);
  const scriptKind = role.norm.endsWith(".tsx")
    ? ts.ScriptKind.TSX
    : role.norm.endsWith(".jsx")
      ? ts.ScriptKind.JSX
      : role.norm.endsWith(".ts") || role.norm.endsWith(".mts") || role.norm.endsWith(".cts")
        ? ts.ScriptKind.TS
        : ts.ScriptKind.JS;

  const sf = ts.createSourceFile(absFilePath, sourceText, ts.ScriptTarget.Latest, true, scriptKind);
  const varInits = collectVarInitializers(sf);
  const bindings = buildModuleBindingTracker(sf);
  const violations = [];

  if (role.isProdSrc) {
    violations.push(...checkProdSourcePurity(role.norm, absFilePath, rootDir, sf));
  }
  if (role.isTestFile) {
    violations.push(...checkNoMockingAndProcessAssertions(role.norm, sf));
    violations.push(...checkNoFocusedOrSkippedTests(role.norm, sf));
  }
  if (role.isFastTestNoSleep) {
    violations.push(...checkNoBareSleepInFastTests(role.norm, sf, bindings));
  }
  if (role.isOrdinaryTestNoSrcRead) {
    violations.push(
      ...checkNoSrcTextAssertion(role.norm, absFilePath, rootDir, sf, varInits, bindings),
    );
  }
  violations.push(...checkNoBlindProcessKill(role.norm, sf, varInits, bindings));
  violations.push(...checkNoSuppressionComments(role.norm, sourceText, sf));

  return violations;
}

function walkCodeFiles(dir, out = []) {
  if (!existsSync(dir)) return out;
  for (const entry of readdirSync(dir)) {
    if (
      entry === "node_modules" ||
      entry === "dist" ||
      entry === ".git" ||
      entry === ".desk" ||
      entry === ".mgb-tmp"
    ) {
      continue;
    }
    const full = path.join(dir, entry);
    const st = statSync(full);
    if (st.isDirectory()) {
      walkCodeFiles(full, out);
    } else if (
      /\.(?:[cm]?[jt]sx?)$/.test(entry) &&
      !entry.endsWith(".d.ts") &&
      !entry.endsWith(".d.mts")
    ) {
      out.push(full);
    }
  }
  return out;
}

export function auditRepoTestHygiene(rootDir = DEFAULT_ROOT) {
  const targets = [
    ...walkCodeFiles(path.join(rootDir, "src")),
    ...walkCodeFiles(path.join(rootDir, "scripts")),
  ].sort();

  const violations = [];
  for (const abs of targets) {
    const rel = toPosixRel(rootDir, abs);
    const text = readFileSync(abs, "utf8");
    violations.push(...auditHygieneSource(rel, text, { rootDir }));
  }
  return { scannedCount: targets.length, violations };
}

const isDirectCli =
  process.argv[1] &&
  path.resolve(process.argv[1]).toLowerCase() === fileURLToPath(import.meta.url).toLowerCase();

if (isDirectCli) {
  const { scannedCount, violations } = auditRepoTestHygiene(DEFAULT_ROOT);
  if (violations.length > 0) {
    console.error(`🔴 RED — Test hygiene AST violations (${violations.length}):`);
    for (const v of violations) {
      console.error(`  ❌ [${v.rule}] ${v.file}:${v.line} — ${v.message}`);
    }
    process.exitCode = 1;
  } else {
    console.log(
      `🟢 GREEN — Test hygiene OK (${scannedCount} files: SRC_NO_TEST_IMPORT, SRC_NO_FAKE_TEST_BRANCH, NO_MODULE_MOCKING, NO_PROCESS_ASSERTION, NO_FOCUSED_OR_SKIPPED_TEST, NO_SUPPRESSION_COMMENT, NO_BARE_SLEEP_IN_FAST_TESTS, NO_SRC_TEXT_ASSERTION, NO_BLIND_PROCESS_KILL)`,
    );
  }
}
