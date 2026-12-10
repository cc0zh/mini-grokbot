import { readFileSync, statSync } from "node:fs";

const root = new URL("../", import.meta.url);
const agents = new URL("AGENTS.md", root);
const tableHeader = /^\|\s*Rule\s*\|\s*Enforced by\s*\|$/;
const divider = /^\|\s*-{3,}\s*\|\s*-{3,}\s*\|$/;
const row = /^\|\s*([^|]+?)\s*\|\s*(?:(docs-only):\s*)?\[[^\]|]+\]\(([\w./-]+)\)\s*\|$/;
const enforcementFile =
  /^(?:scripts\/(?:[\w.-]+\/)*[\w.-]+\.mjs|\.github\/workflows\/[\w.-]+\.ya?ml|src\/(?:[\w.-]+\/)*[\w.-]+\.ts)$/;
// Approved exceptions only: arbitrary text cannot be used to waive a checkable rule.
const docsOnlyRules = new Set([
  "Use one pnpm package, TypeScript, direct `node:sqlite` SQL (no ORM), Hono REST/SSE, and Zod.",
  "Use `src/contracts/index.ts` for the shared HTTP/SSE, TypeScript, and Zod contracts; keep SQLite constraints aligned.",
  "Consult `elie222/rakazo@903a9e3` for unclear implementation work; retain attribution and Apache-2.0 notices when reusing code.",
  "Stay within task scope; do not add speculative interfaces, persistence, configuration, or abstractions.",
]);

function auditVersions() {
  const manifest = JSON.parse(readFileSync(new URL("package.json", root), "utf8"));
  for (const name of ["@earendil-works/pi-agent-core", "@earendil-works/pi-ai"]) {
    if (manifest.dependencies?.[name] !== "1.7.0") {
      throw new Error(`package.json: set dependencies[${JSON.stringify(name)}] to exactly "1.7.0"`);
    }
  }
  if (manifest.engines?.node !== ">=22.19.0") {
    throw new Error('package.json: set engines.node to exactly ">=22.19.0"');
  }
}

try {
  auditVersions();
  const lines = readFileSync(process.argv[2] === "-" ? 0 : agents, "utf8")
    .replace(/\r?\n$/, "")
    .split(/\r?\n/);
  if (lines.length > 80) throw new Error(`${lines.length} lines; remove redundant rules to fit 80`);

  const content = lines
    .map((line, i) => ({ line: line.trim(), number: i + 1 }))
    .filter(({ line }) => line);
  if (content.shift()?.line !== "# Repository rules") {
    throw new Error('start with "# Repository rules"');
  }
  // A link to the architecture document is context, not a repository rule.
  if (/^\[[^\]]+\]\(docs\/ARCHITECTURE_MAP\.md\)$/.test(content[0]?.line ?? "")) content.shift();
  const header = content.shift();
  const separator = content.shift();
  if (
    !header ||
    !separator ||
    !tableHeader.test(header.line) ||
    !divider.test(separator.line) ||
    separator.number !== header.number + 1
  ) {
    throw new Error('put rules in a contiguous "| Rule | Enforced by |" Markdown table');
  }
  if (!content.length) throw new Error("add at least one rule linked to its enforcement");
  let previous = separator.number;
  let docsOnlyCount = 0;
  for (const { line, number } of content) {
    if (number !== previous + 1)
      throw new Error(`line ${number}: remove blank lines inside the rule table`);
    const [, rule, docsOnly, path] = row.exec(line) ?? [];
    previous = number;
    if (docsOnly) {
      if (!docsOnlyRules.has(rule) || path !== "docs/ARCHITECTURE_MAP.md") {
        throw new Error(
          `line ${number}: docs-only is reserved for approved exceptions linked to docs/ARCHITECTURE_MAP.md; link this rule to its check`,
        );
      }
      docsOnlyCount++;
      continue;
    }
    const file =
      path &&
      enforcementFile.test(path) &&
      !path.split("/").some((part) => part === "." || part === "..") &&
      statSync(new URL(path, root), { throwIfNoEntry: false })?.isFile();
    if (!rule?.trim() || !file) {
      throw new Error(
        `line ${number}: link the rule to an existing check, type, or workflow file; reserve docs-only for approved exceptions`,
      );
    }
  }
  const enforced = content.length - docsOnlyCount;
  if (docsOnlyCount >= enforced) {
    throw new Error("docs-only rules must be a minority; keep more enforced rules than exceptions");
  }
  console.log(
    `AGENTS.md audit passed: ${lines.length}/80 lines, ${enforced} linked, ${docsOnlyCount} docs-only; package.json version pins verified`,
  );
} catch (error) {
  console.error(`AGENTS.md: ${error.message}`);
  process.exitCode = 1;
}
