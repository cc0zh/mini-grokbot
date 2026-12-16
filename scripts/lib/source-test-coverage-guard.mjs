import { execFileSync } from "node:child_process";
import ts from "typescript";

const PROSE_OR_ASSET_RE =
  /\.(?:md|markdown|mdx|txt|rst|adoc|css|html|json|ya?ml|svg|png|jpe?g|gif|webp|ico|woff2?|ttf)$/i;
const AMBIENT_DTS_RE = /\.d\.[cm]?ts$/i;
const CODE_EXT_RE = /\.[cm]?[jt]sx?$/i;
const TEST_OR_FORMAL_FILE_RE = /(?:^|\/)[^/]+\.(?:test|spec|formal)\.[cm]?[jt]sx?$/i;

export function toPosixRelPath(rawPath) {
  return String(rawPath ?? "")
    .replaceAll("\\", "/")
    .replace(/^\.\/+/, "")
    .replace(/^\/+/, "")
    .trim();
}

export function isTestOrVerifyPath(rawPath) {
  const rel = toPosixRelPath(rawPath);
  if (!rel) return false;
  if (rel.startsWith("scripts/verify/")) return true;
  return TEST_OR_FORMAL_FILE_RE.test(rel);
}

export function isCoreSrcProductionPath(rawPath) {
  const rel = toPosixRelPath(rawPath);
  if (!rel.startsWith("src/")) return false;
  if (isTestOrVerifyPath(rel)) return false;
  if (AMBIENT_DTS_RE.test(rel) || PROSE_OR_ASSET_RE.test(rel)) return false;
  return CODE_EXT_RE.test(rel);
}

function resolveScriptKind(relPath, isJsOutput = false) {
  const lower = relPath.toLowerCase();
  if (lower.endsWith(".tsx") || lower.endsWith(".jsx")) {
    return isJsOutput ? ts.ScriptKind.JSX : ts.ScriptKind.TSX;
  }
  return isJsOutput ? ts.ScriptKind.JS : ts.ScriptKind.TS;
}

function isSyntheticEmptyModuleMarker(stmt) {
  return (
    ts.isEmptyStatement(stmt) ||
    (ts.isExportDeclaration(stmt) &&
      !stmt.moduleSpecifier &&
      Boolean(
        stmt.exportClause &&
          ts.isNamedExports(stmt.exportClause) &&
          stmt.exportClause.elements.length === 0,
      ))
  );
}

function isTypeAssertionLike(node) {
  return (
    ts.isAsExpression(node) ||
    ts.isSatisfiesExpression(node) ||
    ts.isNonNullExpression(node) ||
    node.kind === ts.SyntaxKind.TypeAssertionExpression
  );
}

function createTypeAssertionEraseTransformer() {
  return (context) => {
    const visit = (node) => {
      if (isTypeAssertionLike(node)) {
        return visit(node.expression);
      }
      if (ts.isParenthesizedExpression(node) && isTypeAssertionLike(node.expression)) {
        return visit(node.expression.expression);
      }
      return ts.visitEachChild(node, visit, context);
    };
    return (rootNode) => ts.visitNode(rootNode, visit);
  };
}

function lexCanonicalJsTokens(jsText, isJsx) {
  const scanner = ts.createScanner(
    ts.ScriptTarget.Latest,
    true,
    isJsx ? ts.LanguageVariant.JSX : ts.LanguageVariant.Standard,
    jsText,
  );
  const tokens = [];
  let tok = scanner.scan();
  while (tok !== ts.SyntaxKind.EndOfFileToken) {
    tokens.push(`${tok}:${scanner.getTokenText()}`);
    tok = scanner.scan();
  }
  return tokens.join("\n");
}

export function normalizeRuntimeCodeAst(relPath, sourceText) {
  if (sourceText === null || sourceText === undefined || sourceText.trim().length === 0) {
    return { ok: true, canonicalJs: "" };
  }
  const normPath = toPosixRelPath(relPath) || "module.ts";
  const isJsx = normPath.endsWith(".tsx") || normPath.endsWith(".jsx");
  const parseSf = ts.createSourceFile(
    normPath,
    sourceText,
    ts.ScriptTarget.Latest,
    true,
    resolveScriptKind(normPath, false),
  );
  if (Array.isArray(parseSf.parseDiagnostics) && parseSf.parseDiagnostics.length > 0) {
    return { ok: false, canonicalJs: sourceText };
  }

  const preCleaned = ts.transform(parseSf, [createTypeAssertionEraseTransformer()]);
  const preText = ts
    .createPrinter({ removeComments: true, newLine: ts.NewLineKind.LineFeed })
    .printFile(preCleaned.transformed[0]);
  preCleaned.dispose();

  const transpiled = ts.transpileModule(preText, {
    fileName: normPath,
    compilerOptions: {
      target: ts.ScriptTarget.ESNext,
      module: ts.ModuleKind.ESNext,
      jsx: isJsx ? ts.JsxEmit.Preserve : ts.JsxEmit.None,
      removeComments: true,
    },
  });

  const jsFileName = isJsx ? "out.jsx" : "out.js";
  const jsSf = ts.createSourceFile(
    jsFileName,
    transpiled.outputText,
    ts.ScriptTarget.Latest,
    true,
    resolveScriptKind(jsFileName, true),
  );
  const meaningfulStatements = jsSf.statements.filter((s) => !isSyntheticEmptyModuleMarker(s));
  if (meaningfulStatements.length === 0) {
    return { ok: true, canonicalJs: "" };
  }
  const printer = ts.createPrinter({
    removeComments: true,
    newLine: ts.NewLineKind.LineFeed,
  });
  const printedStatements = meaningfulStatements
    .map((stmt) => printer.printNode(ts.EmitHint.Unspecified, stmt, jsSf))
    .join("\n");
  return {
    ok: true,
    canonicalJs: lexCanonicalJsTokens(printedStatements, isJsx),
  };
}

export function hasSubstantiveRuntimeChange(relPath, baseText, headText) {
  const before = normalizeRuntimeCodeAst(relPath, baseText);
  const after = normalizeRuntimeCodeAst(relPath, headText);
  if (!before.ok || !after.ok) return true;
  return before.canonicalJs !== after.canonicalJs;
}

function hasEffectiveTestOrVerifyChange(relPath, baseText, headText) {
  if (headText === null || headText === undefined) {
    // Deleting a test file does not count as adding/updating test coverage for new production logic.
    return false;
  }
  if (CODE_EXT_RE.test(relPath)) {
    return hasSubstantiveRuntimeChange(relPath, baseText, headText);
  }
  if (relPath.endsWith(".json")) {
    try {
      const a = baseText ? JSON.stringify(JSON.parse(baseText)) : "";
      const b = JSON.stringify(JSON.parse(headText));
      return a !== b;
    } catch {
      return (baseText ?? "") !== headText;
    }
  }
  return (baseText ?? "").trim() !== headText.trim();
}

export function auditSourceTestCoverage({ changedFiles, readBaseFile, readHeadFile }) {
  const normalizedFiles = [
    ...new Set((changedFiles ?? []).map(toPosixRelPath).filter(Boolean)),
  ].sort();
  const substantiveSrcFiles = [];
  const testFilesChanged = [];

  for (const relPath of normalizedFiles) {
    if (isTestOrVerifyPath(relPath)) {
      const baseText = readBaseFile(relPath);
      const headText = readHeadFile(relPath);
      if (hasEffectiveTestOrVerifyChange(relPath, baseText, headText)) {
        testFilesChanged.push(relPath);
      }
      continue;
    }
    if (!isCoreSrcProductionPath(relPath)) continue;
    const baseText = readBaseFile(relPath);
    const headText = readHeadFile(relPath);
    if (hasSubstantiveRuntimeChange(relPath, baseText, headText)) {
      substantiveSrcFiles.push(relPath);
    }
  }

  if (substantiveSrcFiles.length > 0 && testFilesChanged.length === 0) {
    const shown = substantiveSrcFiles.join(", ");
    return {
      ok: false,
      substantiveSrcFiles,
      testFilesChanged,
      violations: [
        `[SOURCE_TEST_COVERAGE_GUARD] Substantive runtime logic changed in core src/ (${shown}) with 0 accompanying test or verification changes (*.test.ts(x) or scripts/verify/**). Pure comments, docs, and type-only renames are exempt; add or update tests covering this production change.`,
      ],
    };
  }

  return {
    ok: true,
    substantiveSrcFiles,
    testFilesChanged,
    violations: [],
  };
}

function readGitBlobOrNull(cwd, rev, relPath) {
  try {
    return execFileSync("git", ["show", `${rev}:${relPath}`], {
      cwd,
      encoding: "utf8",
      maxBuffer: 32 * 1024 * 1024,
      stdio: ["ignore", "pipe", "ignore"],
    });
  } catch {
    return null;
  }
}

export function auditGitSourceTestCoverage(baseRef = "origin/main", options = {}) {
  const cwd = options.cwd ?? process.cwd();
  const headRef = options.headRef ?? "HEAD";
  const mergeBase = execFileSync("git", ["merge-base", baseRef, headRef], {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
  const changedFiles = execFileSync(
    "git",
    ["diff", "--no-renames", "--name-only", "-z", `${mergeBase}..${headRef}`],
    {
      cwd,
      encoding: "utf8",
      maxBuffer: 32 * 1024 * 1024,
      stdio: ["ignore", "pipe", "pipe"],
    },
  )
    .split("\0")
    .filter(Boolean);

  return auditSourceTestCoverage({
    changedFiles,
    readBaseFile: (relPath) => readGitBlobOrNull(cwd, mergeBase, relPath),
    readHeadFile: (relPath) => readGitBlobOrNull(cwd, headRef, relPath),
  }).violations;
}
