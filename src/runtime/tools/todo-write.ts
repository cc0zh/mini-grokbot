import {
  type TodoWriteInput,
  type TodoWriteResult,
  todoWriteInputSchema,
} from "../../contracts/workspace-schemas.js";
import { TodoPolicy } from "../../governance/todo-policy.js";
import { defineTool } from "./define-tool.js";

export const todoWriteTool = defineTool({
  descriptor: {
    id: "todo_write",
    label: "更新任务清单",
    risk: "control",
    idempotentSessionState: true,
    executionMode: "parallel",
    progressPhrase: "正在更新任务清单",
    workerBuiltIn: true,
    coworkerOnly: true,
    delegatedPolicy: "allow",
    maxCallerDepth: 1,
    allowedAgentTypes: ["general", "worker", "reviewer", "tester"],
  },
  description:
    "全量替换当前驻场同事的任务清单（最多 10 条、单条 <=120 字，支持传 [] 清空）。规则：(1) 1-2 步简单问答、单文件小改或纯只读检索禁止调用；(2) >=3 步复杂任务必须在首轮与第一个实质读/执行工具同批并行发出，不单独耗费规划轮次，推进中按实情更新进度，严禁将未完成项标为 done。",
  schema: todoWriteInputSchema,
  prepareArguments: (args: unknown): TodoWriteInput => ({
    todos: TodoPolicy.normalizeTodoWriteInput(args),
  }),
  async execute(context, rawArgs) {
    const todos = TodoPolicy.normalizeTodoWriteInput(rawArgs);
    const fn = context.toolHandlers?.todo_write;
    const result: TodoWriteResult = fn
      ? ((await fn({ todos })) as TodoWriteResult)
      : {
          ok: false,
          todos: [],
          summary: "todo_write handler not configured",
          code: "todo_write_not_configured",
        };
    return {
      content: [{ type: "text" as const, text: result.summary }],
      details: result,
      isError: result.ok === false,
    };
  },
});
