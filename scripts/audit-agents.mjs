import { readFileSync, statSync } from "node:fs";

const root = new URL("../", import.meta.url);
const agents = new URL("AGENTS.md", root);
const tableHeader = /^\|\s*Rule\s*\|\s*Enforced by\s*\|$/;
const divider = /^\|\s*-{3,}\s*\|\s*-{3,}\s*\|$/;
const row = /^\|\s*([^|]+?)\s*\|\s*\[[^\]|]+\]\(([\w./-]+)\)\s*\|$/;
const enforcementFile =
  /^(?:scripts\/(?:[\w.-]+\/)*[\w.-]+\.mjs|\.github\/workflows\/[\w.-]+\.ya?ml|src\/(?:[\w.-]+\/)*[\w.-]+\.ts)$/;

try {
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
  // A link to the scope document is context, not a repository rule.
  if (/^\[[^\]]+\]\(docs\/handoff\.md\)$/.test(content[0]?.line ?? "")) content.shift();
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
  for (const { line, number } of content) {
    if (number !== previous + 1)
      throw new Error(`line ${number}: remove blank lines inside the rule table`);
    const [, rule, path] = row.exec(line) ?? [];
    const file =
      path &&
      enforcementFile.test(path) &&
      !path.split("/").some((part) => part === "." || part === "..") &&
      statSync(new URL(path, root), { throwIfNoEntry: false })?.isFile();
    if (!rule?.trim() || !file) {
      throw new Error(
        `line ${number}: link the rule to an existing check, type, or workflow file, or remove it`,
      );
    }
    previous = number;
  }
  console.log(`AGENTS.md audit passed: ${lines.length}/80 lines, ${content.length} linked rules`);
} catch (error) {
  console.error(`AGENTS.md: ${error.message}`);
  process.exitCode = 1;
}
