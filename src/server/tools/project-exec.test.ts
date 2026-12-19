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
import { spawnSafeChild, TOOL_OUTPUT_SPILL_MAX_BYTES } from "../infra/exec-argv.js";
import { PROJECT_EXEC_TOOLS, runProjectScript } from "./project-exec.js";
import type { ToolContext } from "./tool-core.js";

const runProjectScriptTool = (() => {
  const tool = PROJECT_EXEC_TOOLS.find((t) => t.descriptor.id === "run_project_script");
  if (!tool) throw new Error("Missing run_project_script tool");
  return tool;
})();

async function waitForFile(absPath: string, timeoutMs = 4_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!existsSync(absPath)) {
    if (Date.now() > deadline) {
      throw new Error(`Timed out waiting for ${absPath}`);
    }
    await new Promise<void>((resolve) => setTimeout(resolve, 15));
  }
}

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
    writeFileSync(
      path.join(ws, "dump-env.mjs"),
      [
        "console.log(JSON.stringify({",
        "  OPENAI_API_KEY: process.env.OPENAI_API_KEY,",
        "  DESK_ACCESS_TOKEN: process.env.DESK_ACCESS_TOKEN,",
        "  CUSTOM_SECRET_KEY: process.env.CUSTOM_SECRET_KEY,",
        "  SAFE_APP_FLAG: process.env.SAFE_APP_FLAG,",
        "  CI: process.env.CI,",
        "  DESK_PROJECT_ROOT: process.env.DESK_PROJECT_ROOT,",
        "}));",
      ].join("\n"),
      "utf8",
    );

    const shellRes = await runProjectScript({ rootDir: ws, command: "bash -c echo" });
    expect(shellRes.ok).toBe(false);
    expect(shellRes.code).toBe("invalid_command");

    const metaRes = await runProjectScript({ rootDir: ws, command: "node ok.mjs && node ok.mjs" });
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
    const envRes = await runProjectScript({
      rootDir: ws,
      command: "node",
      args: ["dump-env.mjs"],
      env: {
        PATH: process.env.PATH,
        OPENAI_API_KEY: syntheticKey,
        DESK_ACCESS_TOKEN: "tok_unit",
        CUSTOM_SECRET_KEY: "sec_unit",
        SAFE_APP_FLAG: "enabled",
      },
    });
    expect(envRes.ok).toBe(true);
    const sanitized = JSON.parse(envRes.stdout.trim()) as Record<string, string | undefined>;
    expect(sanitized.OPENAI_API_KEY).toBeUndefined();
    expect(sanitized.DESK_ACCESS_TOKEN).toBeUndefined();
    expect(sanitized.CUSTOM_SECRET_KEY).toBeUndefined();
    expect(sanitized.SAFE_APP_FLAG).toBe("enabled");
    expect(sanitized.CI).toBe("1");
    expect(sanitized.DESK_PROJECT_ROOT).toBe(ws);
  });

  it("unwraps Windows npm/pnpm .cmd shims, honors .exe precedence, and permits CoW readonlyMounts in real execution", async () => {
    const ws = makeTempDir("mgb-win-shim-");
    const binDir = path.join(ws, "node_modules", ".bin");
    const pkgDir = path.join(ws, "node_modules", "vitest");
    mkdirSync(binDir, { recursive: true });
    mkdirSync(pkgDir, { recursive: true });

    const entryJs = path.join(pkgDir, "vitest.mjs");
    writeFileSync(
      entryJs,
      "console.log(JSON.stringify({ argv: process.argv.slice(2), hasNodePath: Boolean(process.env.NODE_PATH) }));\n",
      "utf8",
    );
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

    if (process.platform === "win32") {
      const shimRun = await runProjectScript({
        rootDir: ws,
        command: "vitest",
        args: ["src/a.test.ts"],
      });
      expect(shimRun.ok).toBe(true);
      expect(JSON.parse(shimRun.stdout.trim())).toEqual({
        argv: ["--run", "src/a.test.ts"],
        hasNodePath: true,
      });

      writeFileSync(path.join(binDir, "vitest.exe"), "MZ", "utf8");
      const preferExe = await runProjectScript({
        rootDir: ws,
        command: "vitest",
        args: ["src/a.test.ts"],
      });
      expect(preferExe.ok).toBe(false);
      expect(preferExe.stdout).toBe("");
    }

    const sharedOrigin = makeTempDir("mgb-shared-nm-");
    const sharedNm = path.join(sharedOrigin, "node_modules");
    const sharedScript = path.join(sharedNm, "tool", "cli.mjs");
    mkdirSync(path.dirname(sharedScript), { recursive: true });
    writeFileSync(sharedScript, 'console.log("COW_MOUNT_OK");\n', "utf8");

    const mounts = [
      {
        name: "node_modules",
        mountPath: path.join(ws, "node_modules"),
        targetRealPath: sharedNm,
      },
    ];
    const unmountedRes = await runProjectScript({
      rootDir: ws,
      command: "node",
      args: [sharedScript],
    });
    expect(unmountedRes.ok).toBe(false);
    expect(unmountedRes.code).toBe("invalid_path");

    const mountedRes = await runProjectScript({
      rootDir: ws,
      command: "node",
      args: [sharedScript],
      readonlyMounts: mounts,
    });
    expect(mountedRes.ok).toBe(true);
    expect(mountedRes.stdout).toContain("COW_MOUNT_OK");
  });

  it("preserves quoted argv and drops only incomplete UTF-8 tails at each channel's byte limit", async () => {
    const ws = makeTempDir("mgb-exec-utf8-");
    writeFileSync(
      path.join(ws, "two words.mjs"),
      [
        "const limit = Number(process.argv[2]);",
        'process.stdout.write("\\uFEFF" + "x".repeat(limit - 6) + "🚀");',
        'process.stderr.write("y".repeat(limit - 3) + "测");',
      ].join("\n"),
    );
    const result = await runProjectScript({
      rootDir: ws,
      command: `node "two words.mjs" ${TOOL_OUTPUT_SPILL_MAX_BYTES}`,
    });
    expect(result).toMatchObject({ ok: true, captureTruncated: true, outputIncomplete: true });
    expect(result.spilledOutputPath).toMatch(/^\.mgb-tmp\/tool-outputs\/exec-.*\.log$/);
    const saved = readFileSync(path.join(ws, result.spilledOutputPath ?? ""), "utf8");
    expect(saved.startsWith("=== STDOUT ===\n\uFEFFx")).toBe(true);
    expect(saved.endsWith("y测\n")).toBe(true);
    expect(saved).not.toContain("\uFFFD");
    expect(saved).not.toContain("🚀");
    expect(Buffer.byteLength(saved)).toBe(
      2 * TOOL_OUTPUT_SPILL_MAX_BYTES -
        3 +
        Buffer.byteLength("=== STDOUT ===\n\n=== STDERR ===\n\n"),
    );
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

    writeFileSync(
      path.join(ws, "hold-permit.mjs"),
      [
        'import { existsSync, writeFileSync } from "node:fs";',
        "const [startedFlag, releaseFlag] = process.argv.slice(2);",
        'writeFileSync(startedFlag, "1", "utf8");',
        "const timer = setInterval(() => {",
        "  if (existsSync(releaseFlag)) {",
        "    clearInterval(timer);",
        '    console.log("RELEASED");',
        "  }",
        "}, 15);",
      ].join("\n"),
      "utf8",
    );

    const flag = (name: string) => path.join(ws, name);
    const runHold = (id: number, signal?: AbortSignal) =>
      runProjectScript({
        rootDir: ws,
        command: "node",
        args: ["hold-permit.mjs", `started-${id}.flag`, `release-${id}.flag`],
        maxConcurrentExecs: 2,
        ...(signal ? { signal } : {}),
      });

    const r1 = runHold(1);
    const r2 = runHold(2);
    await Promise.all([waitForFile(flag("started-1.flag")), waitForFile(flag("started-2.flag"))]);

    const abortQueued = new AbortController();
    const r3 = runHold(3, abortQueued.signal);
    const r4 = runHold(4);

    await new Promise<void>((resolve) => setTimeout(resolve, 60));
    expect(existsSync(flag("started-3.flag"))).toBe(false);
    expect(existsSync(flag("started-4.flag"))).toBe(false);

    abortQueued.abort();
    const res3 = await r3;
    expect(res3.ok).toBe(false);
    expect(res3.stderr).toContain("aborted while queued");
    expect(existsSync(flag("started-4.flag"))).toBe(false);

    writeFileSync(flag("release-1.flag"), "1", "utf8");
    expect((await r1).ok).toBe(true);
    await waitForFile(flag("started-4.flag"));

    writeFileSync(flag("release-2.flag"), "1", "utf8");
    writeFileSync(flag("release-4.flag"), "1", "utf8");
    const [res2, res4] = await Promise.all([r2, r4]);
    expect(res2.ok).toBe(true);
    expect(res4.ok).toBe(true);
  });

  it("enforces shell:false in spawnSafeChild and runs runProjectScriptTool lifecycle hooks", async () => {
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

    const unboundScript = await runProjectScriptTool.execute({}, { command: "node", args: ["-v"] });
    expect(unboundScript.isError).toBe(true);
    expect(unboundScript.details).toEqual({ ok: false, code: "workspace_not_bound" });

    let execDepth = 0;
    let maxObservedExecDepth = 0;
    const ctx: ToolContext = {
      onExecStart: () => {
        execDepth += 1;
        maxObservedExecDepth = Math.max(maxObservedExecDepth, execDepth);
      },
      onExecEnd: () => {
        execDepth -= 1;
      },
      runTappedProjectScript: async (inp) => ({
        ok: true,
        exitCode: 0,
        stdout: inp.command,
        stderr: "",
        timedOut: false,
        durationMs: 1,
      }),
    };
    const scriptOk = await runProjectScriptTool.execute(ctx, { command: "node" });
    expect(scriptOk.isError).toBe(false);
    expect(maxObservedExecDepth).toBe(1);
    expect(execDepth).toBe(0);
  });

  it("executes in subdirectory cwd, rejects ../outside cwd, strips secret env vars in real child processes, drains leaked grandchild stdio within grace window, and force-kills hung scripts on timeout", async () => {
    const ws = makeTempDir("mgb-exec-hardening-");
    const subAppDir = path.join(ws, "packages", "app");
    mkdirSync(subAppDir, { recursive: true });

    writeFileSync(
      path.join(subAppDir, "subcheck.mjs"),
      'console.log("SUB_CWD=" + process.cwd());\n',
      "utf8",
    );
    writeFileSync(
      path.join(ws, "check-secrets.mjs"),
      [
        "console.log(JSON.stringify({",
        "  openai: Boolean(process.env.OPENAI_API_KEY),",
        "  deskToken: Boolean(process.env.DESK_ACCESS_TOKEN),",
        "  customSecret: Boolean(process.env.CUSTOM_APP_SECRET),",
        "  rootSet: process.env.DESK_PROJECT_ROOT === process.argv[2],",
        "}));",
      ].join("\n"),
      "utf8",
    );
    writeFileSync(
      path.join(ws, "pipe-leak.mjs"),
      [
        'import { spawn } from "node:child_process";',
        'import os from "node:os";',
        'const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 12000)"], {',
        '  cwd: os.tmpdir(), detached: true, stdio: ["ignore", "inherit", "inherit"], windowsHide: true',
        "});",
        "child.unref();",
        'console.log("PARENT_EXITED pid=" + child.pid);',
      ].join("\n"),
      "utf8",
    );
    writeFileSync(path.join(ws, "hang.mjs"), "setInterval(() => {}, 1000);\n", "utf8");

    const subRes = await runProjectScript({
      rootDir: ws,
      command: "node",
      args: ["subcheck.mjs"],
      cwd: "packages/app",
    });
    expect(subRes.ok).toBe(true);
    expect(subRes.stdout).toContain("SUB_CWD=");
    expect(subRes.stdout).toContain("packages");
    expect(subRes.stdout).toContain("app");

    const outsideCwd = await runProjectScript({
      rootDir: ws,
      command: "node",
      args: ["subcheck.mjs"],
      cwd: "../outside",
    });
    expect(outsideCwd.ok).toBe(false);
    expect(outsideCwd.code).toBe("invalid_path");

    const syntheticApiKey = ["s", "k", "-canary-must-not-leak"].join("");
    const secretProbe = await runProjectScript({
      rootDir: ws,
      command: "node",
      args: ["check-secrets.mjs", ws],
      env: {
        ...process.env,
        OPENAI_API_KEY: syntheticApiKey,
        DESK_ACCESS_TOKEN: "desk-token-canary",
        CUSTOM_APP_SECRET: "super-secret-canary",
      },
    });
    expect(secretProbe.ok).toBe(true);
    expect(JSON.parse((secretProbe.stdout ?? "").trim())).toEqual({
      openai: false,
      deskToken: false,
      customSecret: false,
      rootSet: true,
    });

    const drainRes = await runProjectScript({
      rootDir: ws,
      command: "node",
      args: ["pipe-leak.mjs"],
    });
    const leakedPidMatch = /pid=(\d+)/.exec(drainRes.stdout ?? "");
    if (leakedPidMatch?.[1]) {
      try {
        process.kill(Number(leakedPidMatch[1]));
      } catch {
        // Grandchild may already have exited
      }
    }
    expect(drainRes.ok).toBe(true);
    expect(drainRes.stdout).toContain("PARENT_EXITED");
    expect(drainRes.durationMs ?? 99_999).toBeLessThan(4_000);

    const hangRes = await runProjectScript({
      rootDir: ws,
      command: "node",
      args: ["hang.mjs"],
      timeoutMs: 350,
    });
    expect(hangRes.ok).toBe(false);
    expect(hangRes.timedOut).toBe(true);
  });
});
