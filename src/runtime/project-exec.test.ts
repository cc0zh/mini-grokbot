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
import {
  buildSanitizedExecEnv,
  resolveWindowsNodeCliShim,
  runProjectScript,
  spawnSafeChild,
  unwrapWindowsCmdShim,
} from "./project-exec.js";
import {
  acquireExecPermit,
  isPathInsideExecRoot,
  resolveExecutionCwd,
  validateTokenSafety,
} from "./project-exec-guard.js";

describe("project-exec", () => {
  const tempDirs: string[] = [];
  const makeTempDir = (prefix: string): string => {
    const dir = mkdtempSync(path.join(os.tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
  };

  afterEach(() => {
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop();
      if (dir) rmSync(dir, { recursive: true, force: true });
    }
  });

  it("blocks shell interpreters, metacharacters, .desk metadata access, and parent traversal while stripping sensitive env keys", async () => {
    const ws = makeTempDir("mgb-exec-guard-");
    writeFileSync(path.join(ws, "ok.mjs"), 'console.log("SAFE_OK");\n', "utf8");

    const shellRes = await runProjectScript({
      rootDir: ws,
      command: "bash -c echo",
    });
    expect(shellRes.ok).toBe(false);
    expect(shellRes.code).toBe("invalid_command");

    const metaRes = await runProjectScript({
      rootDir: ws,
      command: "node ok.mjs && node ok.mjs",
    });
    expect(metaRes.ok).toBe(false);
    expect(metaRes.code).toBe("invalid_command");

    const deskRes = await runProjectScript({
      rootDir: ws,
      command: "node",
      args: [".desk/secret.mjs"],
    });
    expect(deskRes.ok).toBe(false);
    expect(deskRes.code).toBe("desk_meta_forbidden");

    const travRes = await runProjectScript({
      rootDir: ws,
      command: "node",
      args: ["../escape.mjs"],
    });
    expect(travRes.ok).toBe(false);
    expect(travRes.code).toBe("invalid_path");

    const syntheticKey = ["s", "k", "-synthetic-unit-value"].join("");
    const sanitized = buildSanitizedExecEnv(
      {
        PATH: process.env.PATH,
        OPENAI_API_KEY: syntheticKey,
        DESK_ACCESS_TOKEN: "tok_unit",
        CUSTOM_SECRET_KEY: "sec_unit",
        SAFE_APP_FLAG: "enabled",
      },
      ws,
    );
    expect(sanitized.OPENAI_API_KEY).toBeUndefined();
    expect(sanitized.DESK_ACCESS_TOKEN).toBeUndefined();
    expect(sanitized.CUSTOM_SECRET_KEY).toBeUndefined();
    expect(sanitized.SAFE_APP_FLAG).toBe("enabled");
    expect(sanitized.CI).toBe("1");
    expect(sanitized.DESK_PROJECT_ROOT).toBe(ws);
  });

  it("unwraps Windows npm/pnpm .cmd shims, honors .exe precedence, and permits CoW readonlyMounts", () => {
    const ws = makeTempDir("mgb-win-shim-");
    const binDir = path.join(ws, "node_modules", ".bin");
    const pkgDir = path.join(ws, "node_modules", "vitest");
    mkdirSync(binDir, { recursive: true });
    mkdirSync(pkgDir, { recursive: true });

    const entryJs = path.join(pkgDir, "vitest.mjs");
    writeFileSync(entryJs, 'console.log("vitest");\n', "utf8");
    const cmdPath = path.join(binDir, "vitest.cmd");
    const cmdContent = [
      "@ECHO off",
      "GOTO start",
      ":find_dp0",
      "SET dp0=%~dp0",
      "EXIT /b",
      ":start",
      "SETLOCAL",
      "CALL :find_dp0",
      '@SET "NODE_PATH=%~dp0\\..\\..\\node_modules"',
      '"%dp0%\\..\\vitest\\vitest.mjs" --run %*',
    ].join("\r\n");
    writeFileSync(cmdPath, cmdContent, "utf8");

    const unwrapped = unwrapWindowsCmdShim(cmdPath, cmdContent);
    expect(unwrapped).not.toBeNull();
    expect(unwrapped?.scriptPath).toBe(path.resolve(entryJs));
    expect(unwrapped?.prefixArgs).toEqual(["--run"]);

    const resolved = resolveWindowsNodeCliShim({
      rawBin: "vitest",
      argList: ["src/a.test.ts"],
      rootDir: ws,
      platform: "win32",
      nodeExecPath: process.execPath,
      pathEnv: "",
    });
    expect(resolved).not.toBeNull();
    expect(resolved?.execBin).toBe(process.execPath);
    expect(resolved?.execArgs).toEqual([path.resolve(entryJs), "--run", "src/a.test.ts"]);

    // Native .exe in same binDir takes precedence over .cmd wrapper
    writeFileSync(path.join(binDir, "vitest.exe"), "MZ", "utf8");
    const preferExe = resolveWindowsNodeCliShim({
      rawBin: "vitest",
      argList: [],
      rootDir: ws,
      platform: "win32",
      nodeExecPath: process.execPath,
      pathEnv: "",
    });
    expect(preferExe).toBeNull();

    // CoW readonlyMounts allow read-only shared node_modules outside CoW workspace dir
    const sharedOrigin = makeTempDir("mgb-shared-nm-");
    const sharedNm = path.join(sharedOrigin, "node_modules");
    const sharedScript = path.join(sharedNm, "tool", "cli.mjs");
    mkdirSync(path.dirname(sharedScript), { recursive: true });
    writeFileSync(sharedScript, 'console.log("ok");\n', "utf8");

    const mounts = [
      {
        name: "node_modules",
        mountPath: path.join(ws, "node_modules"),
        targetRealPath: sharedNm,
      },
    ];
    expect(isPathInsideExecRoot(ws, sharedScript, mounts)).toBe(true);
    expect(validateTokenSafety(sharedScript, ws, ws, undefined, mounts)).toBeNull();
    expect(resolveExecutionCwd(ws, "..", mounts).ok).toBe(false);
  });

  it("spills >50KB script output to .mgb-tmp/tool-outputs, allows activated skill scripts, and enforces bounded concurrency permits", async () => {
    const ws = makeTempDir("mgb-exec-run-");
    const loudScript = path.join(ws, "loud.mjs");
    writeFileSync(
      loudScript,
      'process.stdout.write("LINE_DATA_0123456789ABCDEF\\n".repeat(3000));\n',
      "utf8",
    );

    const res = await runProjectScript({
      rootDir: ws,
      command: "node",
      args: ["loud.mjs"],
    });
    expect(res.ok).toBe(true);
    expect(res.outputTruncated).toBe(true);
    expect(res.spilledOutputPath).toBeDefined();
    const spilledAbs = path.join(ws, res.spilledOutputPath ?? "");
    expect(existsSync(spilledAbs)).toBe(true);
    expect(readFileSync(spilledAbs, "utf8").length).toBeGreaterThan(60_000);

    // Activated global skill scripts/ is allowed, while non-activated global dir is blocked
    const skillDir = makeTempDir("mgb-global-skill-");
    const scriptsDir = path.join(skillDir, "scripts");
    mkdirSync(scriptsDir, { recursive: true });
    const helperMjs = path.join(scriptsDir, "helper.mjs");
    writeFileSync(helperMjs, 'console.log("SKILL_HELPER_OK");\n', "utf8");

    const blockedSkill = await runProjectScript({
      rootDir: ws,
      command: "node",
      args: [helperMjs],
    });
    expect(blockedSkill.ok).toBe(false);
    expect(blockedSkill.code).toBe("invalid_path");

    const allowedSkill = await runProjectScript({
      rootDir: ws,
      command: "node",
      args: [helperMjs],
      activatedGlobalSkillDirs: [skillDir],
    });
    expect(allowedSkill.ok).toBe(true);
    expect(allowedSkill.stdout).toContain("SKILL_HELPER_OK");

    // Symlink inside skill scripts/ escaping to outside directory is rejected
    const outsideDir = makeTempDir("mgb-outside-");
    const outsideScript = path.join(outsideDir, "secret.mjs");
    writeFileSync(outsideScript, 'console.log("ESCAPED");\n', "utf8");
    const escapeLink = path.join(scriptsDir, "escape.mjs");
    let createdSymlink = false;
    try {
      symlinkSync(outsideScript, escapeLink, "file");
      createdSymlink = true;
    } catch {
      // Windows non-elevated environments without Developer Mode may disallow file symlinks
    }
    if (createdSymlink) {
      const escapedRes = await runProjectScript({
        rootDir: ws,
        command: "node",
        args: [escapeLink],
        activatedGlobalSkillDirs: [skillDir],
      });
      expect(escapedRes.ok).toBe(false);
      expect(escapedRes.code).toBe("invalid_path");
    }

    // Bounded concurrency permit queue & queued abort cleanup (zero real timers)
    const p1 = await acquireExecPermit(2);
    const p2 = await acquireExecPermit(2);
    expect(p1.acquired).toBe(true);
    expect(p2.acquired).toBe(true);

    const abortQueued = new AbortController();
    const p3Promise = acquireExecPermit(2, abortQueued.signal);
    let p4Resolved = false;
    const p4Promise = acquireExecPermit(2).then((permit) => {
      p4Resolved = true;
      return permit;
    });

    await Promise.resolve();
    expect(p4Resolved).toBe(false);

    // Aborting queued p3 resolves p3 immediately with { acquired: false } without leaking permit slot
    abortQueued.abort();
    const p3 = await p3Promise;
    expect(p3.acquired).toBe(false);
    expect(p4Resolved).toBe(false);

    if (p1.acquired) p1.release();
    const p4 = await p4Promise;
    expect(p4.acquired).toBe(true);
    if (p2.acquired) p2.release();
    if (p4.acquired) p4.release();
  });

  it("enforces shell:false in spawnSafeChild even when passed shell metacharacters or untyped options", async () => {
    const rawArg = "literal && echo PWNED | cat";
    const untypedOpts = {
      stdio: ["ignore", "pipe", "pipe"],
      shell: true,
    } as unknown as Parameters<typeof spawnSafeChild>[2];
    const out = await new Promise<string>((resolve, reject) => {
      const child = spawnSafeChild(
        process.execPath,
        ["-e", "process.stdout.write(process.argv[1])", rawArg],
        untypedOpts,
      );
      const chunks: Buffer[] = [];
      child.stdout?.on("data", (c: Buffer) => chunks.push(c));
      child.once("error", reject);
      child.once("close", (code) => {
        if (code === 0) resolve(Buffer.concat(chunks).toString("utf8"));
        else reject(new Error(`exit ${code}`));
      });
    });
    expect(out).toBe(rawArg);
  });
});
