import { existsSync, readFileSync } from "node:fs";

const root = new URL("../", import.meta.url);
const agents = new URL("AGENTS.md", root);
const claude = new URL("CLAUDE.md", root);

function auditVersions() {
  const manifest = JSON.parse(readFileSync(new URL("package.json", root), "utf8"));
  const piVersion = "1.10.0";
  for (const name of ["@earendil-works/pi-agent-core", "@earendil-works/pi-ai"]) {
    if (manifest.dependencies?.[name] !== piVersion) {
      throw new Error(
        `package.json: set dependencies[${JSON.stringify(name)}] to exactly "${piVersion}" (got ${JSON.stringify(manifest.dependencies?.[name])})`,
      );
    }
  }
  if (manifest.engines?.node !== ">=22.19.0") {
    throw new Error(
      `package.json: set engines.node to exactly ">=22.19.0" (got ${JSON.stringify(manifest.engines?.node)})`,
    );
  }
}

try {
  auditVersions();
  const raw = readFileSync(process.argv[2] === "-" ? 0 : agents, "utf8");
  const lines = raw.replace(/\r?\n$/, "").split(/\r?\n/);
  if (lines.length === 0 || !raw.trim()) {
    throw new Error("AGENTS.md is empty; document engineering navigation and invariants");
  }
  if (!existsSync(claude)) {
    throw new Error("CLAUDE.md is missing; add root CLAUDE.md referencing @AGENTS.md");
  }
  const claudeText = readFileSync(claude, "utf8").trim();
  if (!claudeText.includes("@AGENTS.md")) {
    throw new Error("CLAUDE.md must reference @AGENTS.md so all agent CLIs share one entrypoint");
  }
  console.log(
    `AGENTS.md audit passed: ${lines.length} lines, CLAUDE.md -> @AGENTS.md synced; package.json version pins verified`,
  );
} catch (error) {
  console.error(`AGENTS.md audit failed: ${error.message}`);
  process.exitCode = 1;
}
