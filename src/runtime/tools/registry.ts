import {
  createToolPolicyRegistryView,
  type ToolPolicyRegistryView,
} from "../../contracts/tool-spec.js";
import { activateSkillTool } from "./activate-skill.js";
import { askTool } from "./ask.js";
import { cancelWorkflowTool } from "./cancel-workflow.js";
import { createTopicTool } from "./create-topic.js";
import type { DefinedTool } from "./define-tool.js";
import { dismissCoworkerTool } from "./dismiss-coworker.js";
import { dispatchWorkerTool } from "./dispatch-worker.js";
import { dispatchWorkflowTool } from "./dispatch-workflow.js";
import { editProjectFileTool } from "./edit-project-file.js";
import { findProjectFilesTool } from "./find-project-files.js";
import { getWorkerReceiptTool } from "./get-worker-receipt.js";
import { grepProjectFilesTool } from "./grep-project-files.js";
import { inspectReceiptTool } from "./inspect-receipt.js";
import { listProjectFilesTool } from "./list-project-files.js";
import { listTopicsTool } from "./list-topics.js";
import { manageScheduleTool } from "./manage-schedule.js";
import { memoryReadTool } from "./memory-read.js";
import { memoryRuleWriteTool } from "./memory-rule-write.js";
import { memorySearchTool } from "./memory-search.js";
import { readProjectFileTool } from "./read-project-file.js";
import { replyWorkerAskTool } from "./reply-worker-ask.js";
import { resumeWorkflowTool } from "./resume-workflow.js";
import { runProjectScriptTool } from "./run-project-script.js";
import { sessionActivityTool } from "./session-activity.js";
import { sessionReadTool } from "./session-read.js";
import { sessionStatsTool } from "./session-stats.js";
import { spawnSubagentTool } from "./spawn-subagent.js";
import { steerWorkerTool } from "./steer-worker.js";
import { stopWorkerTool } from "./stop-worker.js";
import { todoWriteTool } from "./todo-write.js";
import { webFetchTool } from "./web-fetch.js";
import { webSearchTool } from "./web-search.js";
import { writeProjectFileTool } from "./write-project-file.js";

/**
 * Top-level tool assembly root.
 * Strict anti-funnel invariant: only src/transport/service.ts and registry's own test suite may import this file.
 */
export const ALL_DEFINED_TOOLS: readonly DefinedTool[] = Object.freeze([
  createTopicTool,
  dispatchWorkerTool,
  dispatchWorkflowTool,
  cancelWorkflowTool,
  resumeWorkflowTool,
  steerWorkerTool,
  stopWorkerTool,
  dismissCoworkerTool,
  getWorkerReceiptTool,
  sessionStatsTool,
  sessionActivityTool,
  sessionReadTool,
  inspectReceiptTool,
  replyWorkerAskTool,
  manageScheduleTool,
  listTopicsTool,
  memorySearchTool,
  memoryReadTool,
  memoryRuleWriteTool,
  webSearchTool,
  webFetchTool,
  listProjectFilesTool,
  readProjectFileTool,
  writeProjectFileTool,
  editProjectFileTool,
  grepProjectFilesTool,
  findProjectFilesTool,
  runProjectScriptTool,
  askTool,
  spawnSubagentTool,
  activateSkillTool,
  todoWriteTool,
]);

export const ALL_TOOL_POLICY_VIEW: ToolPolicyRegistryView = createToolPolicyRegistryView(
  ALL_DEFINED_TOOLS.map((t) => t.descriptor),
);
