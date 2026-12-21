import { DESK_TOOLS, DISPATCH_TOOLS } from "./control-tools.js";
import { PROJECT_EXEC_TOOLS } from "./project-exec.js";
import { PROJECT_FILE_TOOLS } from "./project-file-tools.js";
import { runCodeTool } from "./run-code.js";
import { defineToolSet } from "./tool-core.js";
import { WEB_TOOLS } from "./web-tools.js";
import { MEMORY_TOOLS, SESSION_TOOLS, WORKER_TOOLS } from "./worker-session-tools.js";

// Preserve catalog order for the frozen secretary prompt. Wire declarations sort separately.
export const { tools: ALL_DEFINED_TOOLS, policyView: ALL_TOOL_POLICY_VIEW } = defineToolSet([
  ...DISPATCH_TOOLS,
  ...SESSION_TOOLS,
  ...DESK_TOOLS,
  ...MEMORY_TOOLS,
  ...WEB_TOOLS,
  ...PROJECT_FILE_TOOLS,
  ...PROJECT_EXEC_TOOLS,
  runCodeTool,
  ...WORKER_TOOLS,
]);
