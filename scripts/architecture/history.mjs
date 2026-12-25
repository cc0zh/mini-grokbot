import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { isSource, scan } from "./scan.mjs";

function git(root, ...args) {
  return execFileSync("git", ["-c", "core.quotepath=false", ...args], {
    cwd: root,
    encoding: "utf8",
    maxBuffer: 32 * 1024 * 1024,
    stdio: ["ignore", "pipe", "pipe"],
  });
}
function gitBuffer(root, args, input) {
  return execFileSync("git", ["-c", "core.quotepath=false", ...args], {
    cwd: root,
    input,
    maxBuffer: 64 * 1024 * 1024,
    stdio: ["pipe", "pipe", "pipe"],
  });
}
const split = (output) => output.split("\0").filter(Boolean);
const sorted = (items) => [...new Set(items)].sort();
const kernel = (file) => /^src\/server\/(core\/|db\.ts$)/.test(file);
function footprint(files, ids) {
  const production = files.filter((f) => isSource(f) && f.startsWith("src/server/"));
  return {
    production,
    modules: sorted(production.map((f) => f.split("/")[2]).filter((f) => ids.includes(f))),
    kernel: production.filter(kernel),
    composition: production.filter((f) =>
      /^src\/server\/(app|builtin-modules|module-storage|session)\.ts$/.test(f),
    ),
  };
}

export function scanAtRevision(root, rev) {
  const treeOutput = git(root, "ls-tree", "-r", "-z", rev, "--", "tsconfig.json", "src");
  const entries = [];
  for (const record of split(treeOutput)) {
    const tab = record.indexOf("\t");
    if (tab < 0) continue;
    const [mode, type, oid] = record.slice(0, tab).split(" ");
    const filePath = record.slice(tab + 1);
    if (type !== "blob" || !mode || !oid || !filePath) continue;
    entries.push({ oid, filePath });
  }
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "mgb-arch-base-"));
  try {
    if (entries.length > 0) {
      const batchInput = `${entries.map((e) => e.oid).join("\n")}\n`;
      const buf = gitBuffer(root, ["cat-file", "--batch"], batchInput);
      let offset = 0;
      for (const entry of entries) {
        const headerEnd = buf.indexOf(0x0a, offset);
        if (headerEnd < 0) break;
        const header = buf.subarray(offset, headerEnd).toString("utf8");
        offset = headerEnd + 1;
        const parts = header.split(" ");
        if (parts[1] === "missing") continue;
        const size = Number(parts[2]);
        const content = buf.subarray(offset, offset + size);
        offset += size + 1;
        const target = path.join(tmpDir, entry.filePath);
        fs.mkdirSync(path.dirname(target), { recursive: true });
        fs.writeFileSync(target, content);
      }
    }
    return scan(tmpDir);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

export function summarizeAuditMetrics(audit) {
  const moduleExternalRefs = Object.create(null);
  for (const mod of audit.modules ?? []) {
    moduleExternalRefs[mod.id] = mod.imports?.length ?? 0;
  }
  return {
    files: audit.files ?? 0,
    edges: audit.edges?.length ?? 0,
    violations: audit.violations?.length ?? 0,
    signals: audit.signals?.length ?? 0,
    hardcodedModuleRefs: audit.hardcodedModuleRefs ?? 0,
    moduleExternalRefs,
  };
}

export function computeMetricDeltas(baseAudit, currentAudit) {
  const base = summarizeAuditMetrics(baseAudit);
  const current = summarizeAuditMetrics(currentAudit);
  const allModuleIds = sorted([
    ...Object.keys(base.moduleExternalRefs),
    ...Object.keys(current.moduleExternalRefs),
  ]);
  const moduleExternalRefs = [];
  for (const id of allModuleIds) {
    const before = base.moduleExternalRefs[id] ?? 0;
    const after = current.moduleExternalRefs[id] ?? 0;
    const delta = after - before;
    if (delta !== 0) {
      moduleExternalRefs.push({ id, before, after, delta });
    }
  }
  return {
    base,
    current,
    deltas: {
      files: current.files - base.files,
      edges: current.edges - base.edges,
      violations: current.violations - base.violations,
      signals: current.signals - base.signals,
      hardcodedModuleRefs: current.hardcodedModuleRefs - base.hardcodedModuleRefs,
      moduleExternalRefs,
    },
  };
}

export function diff(root, modules, base, currentAudit = null) {
  const target = git(root, "rev-parse", "--verify", "--end-of-options", `${base}^{commit}`).trim();
  const parent = git(root, "merge-base", target, "HEAD").trim();
  const files = sorted([
    ...split(git(root, "diff", "--name-only", "--no-renames", "-z", parent, "--")),
    ...split(git(root, "ls-files", "--others", "--exclude-standard", "-z")),
  ]);
  const changes = [];
  for (const file of files.filter((f) => /^src\/server\/[^/]+\/module\.manifest\.json$/.test(f))) {
    const id = file.split("/")[2];
    const present = git(root, "ls-tree", "--name-only", parent, "--", file).trim();
    const old = present ? JSON.parse(git(root, "show", `${parent}:${file}`)) : null;
    const next = modules.find((m) => m.id === id);
    if (!old || !next) {
      changes.push({ id, kind: next ? "registration" : "removal" });
      continue;
    }
    for (const key of ["db", "ports", "tables"]) {
      const added = next[key].filter((x) => !old[key].includes(x)),
        removed = old[key].filter((x) => !next[key].includes(x));
      if (added.length || removed.length) changes.push({ id, kind: key, added, removed });
    }
  }
  const result = {
    parent,
    files,
    ...footprint(files, sorted([...modules.map((m) => m.id), ...changes.map((c) => c.id)])),
    changes,
  };
  if (currentAudit) {
    const baseAudit = files.length === 0 ? currentAudit : scanAtRevision(root, parent);
    result.metrics = computeMetricDeltas(baseAudit, currentAudit);
  }
  return result;
}

// Commits are a proxy for changes, not PRs. Report raw counts alongside
// directional ratios. Large migrations remain visible but don't inflate pairs.
export function summarize(records, ids) {
  const samples = [],
    broad = [];
  for (const { sha, files } of records) {
    const touched = footprint(files, ids);
    if (!touched.modules.length) continue;
    (touched.modules.length >= 5 ? broad : samples).push({ sha, ...touched });
  }
  const pairs = [],
    counts = {};
  for (const a of ids) {
    const selected = samples.filter((c) => c.modules.includes(a));
    const total = selected.length;
    counts[a] = { total, kernel: selected.filter((c) => c.kernel.length).length };
    for (const b of ids) {
      if (a === b) continue;
      const common = selected.filter((c) => c.modules.includes(b)).map((c) => c.sha);
      if (!common.length) continue;
      const union = samples.filter((c) => c.modules.includes(a) || c.modules.includes(b)).length;
      pairs.push({
        from: a,
        to: b,
        together: common.length,
        total,
        conditional: common.length / total,
        jaccard: common.length / union,
        commits: common,
      });
    }
  }
  return {
    sampleSize: samples.length,
    kernelTouches: samples.filter((c) => c.kernel.length).length,
    counts,
    pairs: pairs.sort((a, b) => b.together - a.together || b.conditional - a.conditional),
    samples,
    broad,
  };
}

export function history(root, ids, limit) {
  const shallow = git(root, "rev-parse", "--is-shallow-repository").trim() === "true";
  const output = git(
    root,
    "log",
    "--first-parent",
    "--diff-merges=first-parent",
    "--no-renames",
    `-n${limit}`,
    "--format=%x00%H%x00",
    "--name-only",
    "-z",
    "HEAD",
  );
  const records = [];
  for (const entry of split(output)) {
    if (/^[a-f0-9]{40,64}$/.test(entry)) records.push({ sha: entry, files: [] });
    else records.at(-1)?.files.push(entry.replace(/^\n/, ""));
  }
  // The old tree reused some directory names. Only compare revisions after
  // creation of the present vertical layout. Exclude that bootstrap commit.
  const marker = records.findIndex(
    (c) =>
      c.files.filter((f) => /^src\/server\/[^/]+\/module\.ts$/.test(f)).length >= 5 &&
      git(
        root,
        "diff-tree",
        "--root",
        "--no-commit-id",
        "-r",
        "--diff-filter=A",
        "--name-only",
        c.sha,
      )
        .split("\n")
        .filter((f) => /^src\/server\/[^/]+\/module\.ts$/.test(f)).length >= 5,
  );
  const recent = marker < 0 ? records : records.slice(0, marker);
  return {
    limit,
    shallow,
    scanned: recent.length,
    layoutStart: records[marker]?.sha ?? null,
    ...summarize(recent, ids),
  };
}
