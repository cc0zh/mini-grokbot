import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { openKernelDb } from "./db.js";
import {
  applySnapshotToWorkspace,
  computeWorkspaceTreeSha256,
  createConfinedRootFs,
  createHostWorkspaceFs,
  createIsolatedWorktree,
  createSnapshot,
  destroyIsolatedWorktree,
  diffRefs,
  ensureWorkspaceRepo,
  resolveWorkspacePathChecked,
  rewindWorkspace,
  snapshotIsolatedWorktree,
} from "./workspace.js";

const tempDirs: string[] = [];

function makeTempDir(prefix = "fp-ws-test-"): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function initRealGitRepo(dir: string): void {
  execFileSync("git", ["init"], { cwd: dir });
  execFileSync("git", ["config", "user.name", "Test User"], { cwd: dir });
  execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: dir });
  writeFileSync(path.join(dir, "app.txt"), "v1\n", "utf8");
  execFileSync("git", ["add", "app.txt"], { cwd: dir });
  execFileSync("git", ["commit", "-m", "initial"], { cwd: dir });
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir && existsSync(dir)) rmSync(dir, { recursive: true, force: true });
  }
});

describe("git-native workspace engine", () => {
  it("snapshots a real git repo without touching HEAD, branch refs, or .git/index", async () => {
    const ws = makeTempDir();
    initRealGitRepo(ws);

    const headBefore = execFileSync("git", ["rev-parse", "HEAD"], { cwd: ws, encoding: "utf8" });
    const indexPath = path.join(ws, ".git", "index");
    const indexBefore = readFileSync(indexPath);

    writeFileSync(path.join(ws, "app.txt"), "v2-untracked-edit\n", "utf8");
    writeFileSync(path.join(ws, "extra.txt"), "new-file\n", "utf8");

    const snap = await createSnapshot(ws, "thread-1", "cp-1");
    expect(snap.mode).toBe("git");
    expect(snap.ref).toBe("refs/desk/checkpoints/thread-1/cp-1");

    const headAfter = execFileSync("git", ["rev-parse", "HEAD"], { cwd: ws, encoding: "utf8" });
    const indexAfter = readFileSync(indexPath);
    expect(headAfter).toBe(headBefore);
    expect(indexAfter.equals(indexBefore)).toBe(true);
  });

  it("auto-initializes shadow.git for non-git workspaces and preserves ignored files on rewind", async () => {
    const ws = makeTempDir();
    writeFileSync(path.join(ws, "note.txt"), "v1\n", "utf8");
    writeFileSync(path.join(ws, ".env"), "SECRET=keep-me\n", "utf8");
    mkdirSync(path.join(ws, ".desk"), { recursive: true });
    writeFileSync(path.join(ws, ".desk", "RULES.md"), "owner rule\n", "utf8");

    const repo = await ensureWorkspaceRepo(ws);
    expect(repo.mode).toBe("shadow");
    expect(existsSync(path.join(ws, ".desk", "shadow.git", "HEAD"))).toBe(true);

    const db = openKernelDb(":memory:");
    try {
      const now = Date.now();
      db.upsertThread({
        id: "th1",
        topicId: null,
        parentThreadId: null,
        title: "Shadow",
        defaultPolicy: {},
        worktreePath: null,
        baseRef: null,
        headRef: null,
        compactedSummary: null,
        compactedBeforeId: null,
        createdAt: now,
        updatedAt: now,
      });

      const snap1 = await createSnapshot(ws, "th1", "s1");
      const m1 = db.appendMessage({
        threadId: "th1",
        role: "user",
        content: { text: "first" },
        checkpointRef: snap1.ref,
        createdAt: now,
      });

      writeFileSync(path.join(ws, "note.txt"), "v2-bad\n", "utf8");
      writeFileSync(path.join(ws, "temp-created.txt"), "remove-me\n", "utf8");
      const m2 = db.appendMessage({
        threadId: "th1",
        role: "assistant",
        content: { text: "bad edit" },
        createdAt: now + 1,
      });

      // files_only rewind leaves messages active
      const r1 = await rewindWorkspace({
        workspacePath: ws,
        threadId: "th1",
        targetCheckpointRef: snap1.ref,
        mode: "files_only",
        db,
        fromMessageId: m2.id,
      });
      expect(r1.rewoundMessageCount).toBe(0);
      expect(readFileSync(path.join(ws, "note.txt"), "utf8")).toBe("v1\n");
      expect(existsSync(path.join(ws, "temp-created.txt"))).toBe(false);
      expect(readFileSync(path.join(ws, ".env"), "utf8")).toBe("SECRET=keep-me\n");
      expect(readFileSync(path.join(ws, ".desk", "RULES.md"), "utf8")).toBe("owner rule\n");
      expect(db.listActiveMessages("th1")).toHaveLength(2);

      // files_and_context rewind marks messages rewound
      writeFileSync(path.join(ws, "note.txt"), "v3-bad\n", "utf8");
      const r2 = await rewindWorkspace({
        workspacePath: ws,
        threadId: "th1",
        targetCheckpointRef: snap1.ref,
        mode: "files_and_context",
        db,
        fromMessageId: m2.id,
      });
      expect(r2.rewoundMessageCount).toBe(1);
      expect(r2.preRewindRef).toContain("pre-rewind-");
      expect(readFileSync(path.join(ws, "note.txt"), "utf8")).toBe("v1\n");
      expect(db.listActiveMessages("th1").map((m) => m.id)).toEqual([m1.id]);
    } finally {
      db.close();
    }
  });

  it("supports isolated worktrees, diff stats, conflict detection, and clean apply", async () => {
    const ws = makeTempDir();
    writeFileSync(path.join(ws, "a.txt"), "base-a\n", "utf8");
    writeFileSync(path.join(ws, "b.txt"), "base-b\n", "utf8");
    const base = await createSnapshot(ws, "main", "base");

    const wt = await createIsolatedWorktree(ws, base.commitSha);
    try {
      writeFileSync(path.join(wt, "a.txt"), "winner-a\n", "utf8");
      const wtSnap = await snapshotIsolatedWorktree(ws, wt, "cand-1", "s1");

      const diff = await diffRefs(ws, base.commitSha, wtSnap.commitSha);
      expect(diff.changedFiles).toEqual(["a.txt"]);
      expect(diff.stats.files).toBe(1);
      expect(diff.diff).toContain("+winner-a");

      // Conflict when main also modifies a.txt
      writeFileSync(path.join(ws, "a.txt"), "main-dirty-a\n", "utf8");
      const conflictRes = await applySnapshotToWorkspace(ws, base.commitSha, wtSnap.commitSha);
      expect(conflictRes.ok).toBe(false);
      expect(conflictRes.conflicts).toEqual(["a.txt"]);

      // Revert a.txt in main and modify b.txt -> clean apply of a.txt succeeds
      writeFileSync(path.join(ws, "a.txt"), "base-a\n", "utf8");
      writeFileSync(path.join(ws, "b.txt"), "main-b\n", "utf8");
      const applyRes = await applySnapshotToWorkspace(ws, base.commitSha, wtSnap.commitSha);
      expect(applyRes.ok).toBe(true);
      expect(readFileSync(path.join(ws, "a.txt"), "utf8")).toBe("winner-a\n");
      expect(readFileSync(path.join(ws, "b.txt"), "utf8")).toBe("main-b\n");
    } finally {
      destroyIsolatedWorktree(wt);
      expect(existsSync(wt)).toBe(false);
    }
  });

  it("performs clean 3-way merge for non-overlapping edits to the same file and reports true line conflicts", async () => {
    const ws = makeTempDir("fp-ws-3way-");
    const baseLines = [
      "line 1: header",
      "line 2",
      "line 3",
      "line 4",
      "line 5",
      "line 6",
      "line 7",
      "line 8",
      "line 9",
      "line 10: footer",
      "",
    ];
    writeFileSync(path.join(ws, "shared.txt"), baseLines.join("\n"), "utf8");
    const base = await createSnapshot(ws, "main", "base-3way");

    const wt = await createIsolatedWorktree(ws, base.commitSha);
    try {
      // Candidate edits line 10 (footer)
      const winnerLines = [...baseLines];
      winnerLines[9] = "line 10: footer-from-candidate";
      writeFileSync(path.join(wt, "shared.txt"), winnerLines.join("\n"), "utf8");
      const wtSnap = await snapshotIsolatedWorktree(ws, wt, "cand-3way", "s1");

      // Main edits line 1 (header) — non-overlapping!
      const mainLines = [...baseLines];
      mainLines[0] = "line 1: header-from-main";
      writeFileSync(path.join(ws, "shared.txt"), mainLines.join("\n"), "utf8");

      const merged = await applySnapshotToWorkspace(ws, base.commitSha, wtSnap.commitSha);
      expect(merged.ok).toBe(true);
      expect(merged.conflicts).toEqual([]);
      const content = readFileSync(path.join(ws, "shared.txt"), "utf8");
      expect(content).toContain("line 1: header-from-main");
      expect(content).toContain("line 10: footer-from-candidate");

      // True conflict: main also edits line 10 differently
      const conflictingMain = [...baseLines];
      conflictingMain[9] = "line 10: footer-from-main-conflict";
      writeFileSync(path.join(ws, "shared.txt"), conflictingMain.join("\n"), "utf8");

      const conflictRes = await applySnapshotToWorkspace(ws, base.commitSha, wtSnap.commitSha);
      expect(conflictRes.ok).toBe(false);
      expect(conflictRes.conflicts).toContain("shared.txt");
      // Workspace content was NOT corrupted with conflict markers
      expect(readFileSync(path.join(ws, "shared.txt"), "utf8")).toBe(conflictingMain.join("\n"));
    } finally {
      destroyIsolatedWorktree(wt);
    }
  });

  it("isolates a subdirectory of a parent git repo into its own shadow repo and excludes .env.*", async () => {
    const parent = makeTempDir("fp-ws-parent-git-");
    const sub = path.join(parent, "sub-app");
    mkdirSync(sub, { recursive: true });
    execFileSync("git", ["init"], { cwd: parent, stdio: "ignore" });
    writeFileSync(path.join(sub, "index.ts"), "export const v = 1;\n", "utf8");
    writeFileSync(path.join(sub, ".env.local"), "SECRET=123\n", "utf8");

    const parentRepo = await ensureWorkspaceRepo(parent);
    expect(parentRepo.mode).toBe("git");

    const subRepo = await ensureWorkspaceRepo(sub);
    expect(subRepo.mode).toBe("shadow");
    expect(subRepo.gitDir).toBe(path.join(sub, ".desk", "shadow.git"));

    const snap = await createSnapshot(sub, "th_sub", "s1");
    expect(snap.mode).toBe("shadow");
    // Parent repo must have zero refs/desk/* leaked into it
    const parentRefs = execFileSync("git", ["for-each-ref", "refs/desk/"], {
      cwd: parent,
      encoding: "utf8",
    });
    expect(parentRefs.trim()).toBe("");

    // .env.local must not be present in the snapshot tree
    const treeFiles = execFileSync("git", ["ls-tree", "-r", "--name-only", snap.treeSha], {
      cwd: sub,
      env: { ...process.env, GIT_DIR: subRepo.gitDir },
      encoding: "utf8",
    })
      .trim()
      .split(/\r?\n/)
      .filter(Boolean);
    expect(treeFiles).toContain("index.ts");
    expect(treeFiles).not.toContain(".env.local");
  });

  it("enforces desk_meta_forbidden in resolveWorkspacePathChecked while confining host .desk and non-workspace roots", () => {
    const ws = makeTempDir("fp-ws-confine-");
    const outside = makeTempDir("fp-ws-outside-");
    const globalRoot = makeTempDir("fp-ws-global-");
    writeFileSync(path.join(outside, "secret.txt"), "top-secret", "utf8");

    // Agent tool path guard strictly preserves desk_meta_forbidden
    const agentDesk = resolveWorkspacePathChecked(ws, ".desk/MEMORY.md");
    expect(agentDesk.ok).toBe(false);
    if (!agentDesk.ok) expect(agentDesk.code).toBe("desk_meta_forbidden");

    // Default host workspace fs also denies .desk unless allowDeskMeta is explicitly enabled
    const defaultHostFs = createHostWorkspaceFs(ws);
    const deniedDesk = defaultHostFs.resolve(".desk/MEMORY.md");
    expect(deniedDesk.ok).toBe(false);
    if (!deniedDesk.ok) expect(deniedDesk.code).toBe("desk_meta_forbidden");

    // Host workspace fs with allowDeskMeta: true allows confined .desk writes and reads
    const deskFs = createHostWorkspaceFs(ws, { allowDeskMeta: true });
    const writeOk = deskFs.writeTextAtomic(".desk/note.txt", "hello");
    expect(writeOk.ok).toBe(true);
    const readOk = deskFs.readText(".desk/note.txt");
    expect(readOk.ok).toBe(true);
    if (readOk.ok) expect(readOk.content).toBe("hello");

    // Symlinked .desk directory pointing outside workspace is rejected fail-closed
    const wsEsc = makeTempDir("fp-ws-esc-");
    symlinkSync(
      outside,
      path.join(wsEsc, ".desk"),
      process.platform === "win32" ? "junction" : "dir",
    );
    const escFs = createHostWorkspaceFs(wsEsc, { allowDeskMeta: true });
    const escRead = escFs.readText(".desk/secret.txt");
    expect(escRead.ok).toBe(false);
    if (!escRead.ok) expect(escRead.code).toBe("symlink_escape");
    const escWrite = escFs.writeTextAtomic(".desk/pwned.txt", "evil");
    expect(escWrite.ok).toBe(false);
    expect(existsSync(path.join(outside, "pwned.txt"))).toBe(false);

    // Dangling symlink pointing to non-existent file outside workspace is rejected on write
    const wsDangling = makeTempDir("fp-ws-dangling-");
    mkdirSync(path.join(wsDangling, ".desk"), { recursive: true });
    const danglingTarget = path.join(outside, "created-via-dangling.txt");
    try {
      symlinkSync(danglingTarget, path.join(wsDangling, ".desk", "dangling.txt"), "file");
      const danglingFs = createHostWorkspaceFs(wsDangling, { allowDeskMeta: true });
      const danglingWrite = danglingFs.writeTextAtomic(".desk/dangling.txt", "nope");
      expect(danglingWrite.ok).toBe(false);
      if (!danglingWrite.ok) expect(danglingWrite.code).toBe("symlink_escape");
      expect(existsSync(danglingTarget)).toBe(false);
    } catch (err) {
      if (!(process.platform === "win32" && (err as NodeJS.ErrnoException).code === "EPERM")) {
        throw err;
      }
    }

    // Confined root helper confines non-workspace roots and rejects symlink escapes
    const rootFs = createConfinedRootFs(globalRoot);
    const rootWrite = rootFs.writeTextAtomic("data.txt", "global-ok");
    expect(rootWrite.ok).toBe(true);
    const rootRead = rootFs.readText("data.txt");
    expect(rootRead.ok).toBe(true);
    if (rootRead.ok) expect(rootRead.content).toBe("global-ok");

    symlinkSync(
      outside,
      path.join(globalRoot, "escape-dir"),
      process.platform === "win32" ? "junction" : "dir",
    );
    const rootEsc = rootFs.readText("escape-dir/secret.txt");
    expect(rootEsc.ok).toBe(false);
    if (!rootEsc.ok) expect(rootEsc.code).toBe("symlink_escape");
  });

  it("handles concurrent computeWorkspaceTreeSha256 calls without racing on git-excludes", async () => {
    const ws = makeTempDir("fp-ws-concurrent-hash-");
    writeFileSync(path.join(ws, "a.txt"), "hello\n", "utf8");
    const hashes = await Promise.all(
      Array.from({ length: 16 }, () => computeWorkspaceTreeSha256(ws)),
    );
    expect(new Set(hashes).size).toBe(1);
    expect(hashes[0]).toMatch(/^[0-9a-f]{64}$/);
  });
});
