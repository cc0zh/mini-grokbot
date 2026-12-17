import { z } from "zod";
import { defineTool, formatJsonToolResult } from "./define-tool.js";

export const runProjectScriptTool = defineTool({
  descriptor: {
    id: "run_project_script",
    label: "运行项目脚本",
    risk: "write",
    executionMode: "sequential",
    progressPhrase: "正在执行工作区命令",
    detailField: "command",
    capabilityPack: "project_exec",
    delegatedPolicy: "allow",
    scriptExecution: true,
    capturesTreeHash: true,
    allowedAgentTypes: ["general", "worker", "tester"],
  },
  description:
    "在当前项目文件夹内运行脚本命令（严格 shell: false 直接 argv 执行；严禁使用 | & ; < > $() 等 Shell 元字符或 cmd/powershell/pwsh/bash/sh 解释器；支持可选项目内相对目录 cwd，禁止访问 .desk 或越出项目目录，只读角色禁止执行）。",
  schema: z.strictObject({
    command: z.string().trim().min(1).max(500),
    args: z.array(z.string().max(4096)).max(24).optional(),
    cwd: z.string().trim().min(1).max(260).optional(),
    timeoutMs: z.number().int().min(1_000).max(180_000).optional(),
  }),
  select: ({ runProjectScript, onExecStart, executionRootDir, readonlyMounts, onExecEnd }) => ({
    runProjectScript,
    onExecStart,
    executionRootDir,
    readonlyMounts,
    onExecEnd,
  }),
  async execute(
    { runProjectScript, onExecStart, executionRootDir, readonlyMounts, onExecEnd },
    parsed,
  ) {
    if (!runProjectScript) {
      return formatJsonToolResult({ ok: false, code: "workspace_not_bound" });
    }
    onExecStart?.();
    try {
      return formatJsonToolResult(
        await runProjectScript({
          command: parsed.command,
          ...(parsed.args ? { args: parsed.args } : {}),
          ...(parsed.cwd ? { cwd: parsed.cwd } : {}),
          ...(parsed.timeoutMs !== undefined ? { timeoutMs: parsed.timeoutMs } : {}),
          ...(executionRootDir ? { executionRootDir } : {}),
          ...(readonlyMounts ? { readonlyMounts } : {}),
        }),
      );
    } finally {
      onExecEnd?.();
    }
  },
});
