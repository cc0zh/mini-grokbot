import { CONTROL_TOOLS } from "./control-tools.js";
import { PROJECT_EXEC_TOOLS } from "./project-exec.js";
import { PROJECT_FILE_TOOLS } from "./project-file-tools.js";
import { runCodeTool } from "./ptc/run-code-tool.js";
import { type DefinedTool, defineToolSet } from "./tool-core.js";
import { WEB_TOOLS } from "./web-tools.js";
import { WORKER_SESSION_TOOLS } from "./worker-session-tools.js";

const CANONICAL_TOOL_ORDER = [
  "create_topic",
  "dispatch_worker",
  "dispatch_workflow",
  "cancel_workflow",
  "resume_workflow",
  "steer_worker",
  "stop_worker",
  "dismiss_coworker",
  "get_worker_receipt",
  "session_stats",
  "session_activity",
  "session_read",
  "conversation_search",
  "conversation_read",
  "working_state",
  "inspect_receipt",
  "reply_worker_ask",
  "manage_schedule",
  "list_topics",
  "memory_search",
  "memory_read",
  "memory_rule_write",
  "web_search",
  "web_fetch",
  "list_project_files",
  "read_project_file",
  "write_project_file",
  "edit_project_file",
  "grep_project_files",
  "find_project_files",
  "run_project_script",
  "run_code",
  "ask",
  "spawn_subagent",
  "activate_skill",
  "todo_write",
] as const;

function assembleCanonicalTools(registered: readonly DefinedTool[]): DefinedTool[] {
  const byId = new Map<string, DefinedTool>();
  for (const tool of registered) {
    if (byId.has(tool.descriptor.id)) {
      throw new Error(`Duplicate tool registration: ${tool.descriptor.id}`);
    }
    byId.set(tool.descriptor.id, tool);
  }
  const ordered = CANONICAL_TOOL_ORDER.map((id) => {
    const tool = byId.get(id);
    if (!tool) throw new Error(`Missing registered tool for canonical id: ${id}`);
    byId.delete(id);
    return tool;
  });
  if (byId.size > 0) {
    throw new Error(
      `Unlisted tool(s) missing from CANONICAL_TOOL_ORDER: ${[...byId.keys()].join(", ")}`,
    );
  }
  return ordered;
}

export const { tools: ALL_DEFINED_TOOLS, policyView: ALL_TOOL_POLICY_VIEW } = defineToolSet(
  assembleCanonicalTools([
    ...CONTROL_TOOLS,
    ...WORKER_SESSION_TOOLS,
    ...WEB_TOOLS,
    ...PROJECT_FILE_TOOLS,
    ...PROJECT_EXEC_TOOLS,
    runCodeTool,
  ]),
);
