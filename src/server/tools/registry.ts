import { conversationTools } from "./conversation-tools.js";
import { execTools } from "./exec-tools.js";
import { interactionTools } from "./interaction-tools.js";
import { subtaskTools } from "./subtask-tools.js";
import {
  createToolRegistry,
  type ToolDefinition,
  type ToolExecutionContext,
  type ToolRegistry,
} from "./types.js";
import { webTools } from "./web-tools.js";
import { workspaceTools } from "./workspace-tools.js";

/**
 * Core primitive tools belonging to the base agent runtime (workspace files, exec,
 * guarded web access, user interaction/todos, subtask delegation, and thread conversation search/read).
 * Business modules contribute their own domain tools via `BusinessModule.createTools()`.
 */
export const corePrimitiveTools: readonly ToolDefinition[] = [
  ...workspaceTools,
  ...execTools,
  ...webTools,
  ...interactionTools,
  ...subtaskTools,
  ...conversationTools,
];

export const coreToolRegistry: ToolRegistry<ToolExecutionContext> =
  createToolRegistry(corePrimitiveTools);
