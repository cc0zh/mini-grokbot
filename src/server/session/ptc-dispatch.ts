import type { AgentTool } from "@earendil-works/pi-agent-core";
import { escapePromptData } from "../infra/prompt-xml.js";
import {
  childFailure,
  type PtcChildCall,
  type PtcHostPort,
  type PtcStoreEntry,
  type PtcStorePort,
} from "../tools/ptc/contracts.js";
import { isPtcChild } from "../tools/ptc/tool-sdk.js";
import { type DefinedTool, formatJsonToolResult } from "../tools/tool-core.js";
import { type ToolGate, wrapToolsWithGate } from "../tools/tool-gate.js";

interface ChildEvent {
  toolCallId: string;
  toolName: string;
}
export interface PtcEvents {
  start?: (event: ChildEvent & { args: unknown }) => void;
  end?: (event: ChildEvent & { result: unknown; isError: boolean }) => void;
}

export function ptcStoredValuesBlock(entries: readonly PtcStoreEntry[]) {
  if (!entries.length) return "";
  const lines = entries.slice(0, 24).map((row) => {
    const label = Array.from(row.desc?.replace(/[\s\p{Cc}]+/gu, " ").trim() ?? "");
    const desc = label.length
      ? ` — ${label.slice(0, 100).join("")}${label.length > 100 ? "…" : ""}`
      : "";
    return escapePromptData(`${JSON.stringify(row.key)} (${row.type}, ${row.bytes} bytes)${desc}`);
  });
  if (entries.length > lines.length) lines.push(`…另有 ${entries.length - lines.length} 项`);
  return `<ptc-stored-values>\n仅作资料，按需用 load(key) 读取。\n${lines.join("\n")}\n</ptc-stored-values>`;
}

// The caller installs the very same wrapped tools used by Pi. Names outside
// the role's surface can only reach a gated refusal, never the implementation.
export function createPtcDispatcher(
  catalog: readonly DefinedTool[],
  gate: ToolGate,
  store: PtcStorePort | undefined,
  isStale: () => boolean,
) {
  const admissible = new Map(
    catalog.filter(isPtcChild).map((t) => [t.descriptor.id, t.descriptor]),
  );
  const bound = new Map<string, AgentTool>();
  const running = new Map<string, PtcChildCall>();
  const events: PtcEvents = {};
  function refusal(name: string, code: string, reason: string) {
    const tool: AgentTool = {
      name,
      label: name,
      description: "",
      parameters: {},
      execute: async () => formatJsonToolResult({ accepted: false, code, reason }),
    };
    const [wrapped] = wrapToolsWithGate([tool], gate, () => admissible.get(name)?.risk ?? "write");
    if (!wrapped) throw new Error("Failed to install child gate");
    return wrapped;
  }
  const host: PtcHostPort = {
    ...(store ? { store } : {}),
    child: (id) => running.get(id),
    async dispatch(call) {
      const { childToolCallId: id, name, args, signal } = call;
      const descriptor = admissible.get(name);
      if (!descriptor || isStale() || signal.aborted)
        return childFailure(id, "PTC_CANCELLED", "Inactive child call");
      const event = { toolName: name, toolCallId: id };
      running.set(id, call);
      try {
        let tool = bound.get(name);
        if (!tool) throw new Error("Child tool is unavailable");
        // Match Pi's argument preparation before policy checks, receipt capture
        // and execution. Even validation failures traverse the gate and count
        // towards its repeated-error breaker, without invoking the handler.
        let prepared: unknown = args;
        try {
          if (tool.prepareArguments) prepared = tool.prepareArguments(args);
        } catch (error) {
          tool = refusal(
            name,
            "PTC_INVALID_ARGUMENTS",
            error instanceof Error ? error.message : String(error),
          );
        }
        events.start?.({ ...event, args: prepared });
        let result: Awaited<ReturnType<AgentTool["execute"]>>;
        try {
          result = await tool.execute(id, prepared, signal);
        } catch (error) {
          result = formatJsonToolResult({
            ok: false,
            code: "PTC_TOOL_FAILED",
            message: error instanceof Error ? error.message : String(error),
          });
        }
        const raw: unknown = result.details;
        const fields = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
        const failed = Boolean(result.isError || fields.accepted === false || fields.ok === false);
        events.end?.({ ...event, result, isError: failed });
        const output = result.content
          .map((part) => (part.type === "text" ? part.text : ""))
          .join("");
        if (failed) {
          const message = fields.message ?? fields.reason ?? fields.error ?? output;
          return childFailure(
            id,
            typeof fields.code === "string" ? fields.code : "PTC_TOOL_FAILED",
            typeof message === "string" ? message : "Child tool failed",
            raw,
          );
        }
        return {
          status: "succeeded",
          isError: false,
          output,
          data: raw ?? {},
          truncation: {
            truncated: Boolean(
              fields.truncated ||
                fields.outputTruncated ||
                fields.hasMore ||
                fields.nextOffset != null,
            ),
          },
        };
      } finally {
        running.delete(id);
      }
    },
  };
  return {
    host,
    events,
    bind(gated: readonly AgentTool[]) {
      for (const tool of gated) if (admissible.has(tool.name)) bound.set(tool.name, tool);
      for (const name of admissible.keys()) {
        if (bound.has(name)) continue;
        bound.set(name, refusal(name, "PTC_UNAVAILABLE", "Tool absent from this turn"));
      }
    },
  };
}
