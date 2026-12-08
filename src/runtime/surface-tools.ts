import type { AgentTool } from "@earendil-works/pi-agent-core";
import { z } from "zod";
import {
  topicClaimStatusSchema,
  topicDecisionOptionSchema,
  topicDecisionStatusSchema,
  topicTrackStatusSchema,
} from "../contracts/index.js";
import type { ToolRisk } from "../governance/tool-gate.js";
import type { ToolContext } from "./tools.js";

type SurfaceToolDef = Omit<AgentTool, "execute"> & {
  risk: ToolRisk;
  progressPhrase: string;
  executionMode?: "sequential" | "parallel";
  prepareArguments?: (args: unknown) => unknown;
  execute(context: ToolContext, args: unknown): ReturnType<AgentTool["execute"]>;
};

const recordTopicDecisionArgs = z.strictObject({
  id: z.string().trim().min(1).optional(),
  status: topicDecisionStatusSchema.default("open"),
  question: z.string().trim().min(1).max(200),
  chosenOptionId: z.string().trim().min(1).nullable().optional(),
  decisionText: z.string().max(300).optional(),
  rationale: z.string().max(300).optional(),
  options: z.array(topicDecisionOptionSchema).max(4).optional(),
});

const upsertTopicTrackArgs = z.strictObject({
  id: z.string().trim().min(1).optional(),
  title: z.string().trim().min(1).max(160),
  status: topicTrackStatusSchema,
  blockerReason: z.string().max(240).nullable().optional(),
  nextAction: z.string().max(240).optional(),
});

const upsertTopicClaimArgs = z.strictObject({
  id: z.string().trim().min(1).optional(),
  statement: z.string().trim().min(1).max(300),
  sourceUrl: z.string().max(500).nullable().optional(),
  sourceLabel: z.string().max(120).optional(),
  status: topicClaimStatusSchema,
});

export const SURFACE_TOOL_DEFINITIONS = Object.freeze({
  record_topic_decision: Object.freeze({
    name: "record_topic_decision",
    label: "记录主题决策",
    risk: "write",
    executionMode: "sequential",
    progressPhrase: "正在记录主题决策",
    description:
      "在当前 Topic 作战面记录待决分歧（status=open，附 2-3 个选项与利弊）或已确认结论（status=pinned），禁止把选择题埋进 Markdown 段落。",
    parameters: z.toJSONSchema(recordTopicDecisionArgs, { io: "input" }),
    prepareArguments(args: unknown) {
      return recordTopicDecisionArgs.parse(args);
    },
    async execute(context: ToolContext, args: unknown) {
      await context.beforeToolExecution?.("record_topic_decision");
      const parsed = recordTopicDecisionArgs.parse(args);
      const result = context.recordTopicDecision
        ? context.recordTopicDecision({
            ...(parsed.id ? { id: parsed.id } : {}),
            status: parsed.status,
            question: parsed.question,
            ...(parsed.chosenOptionId !== undefined
              ? { chosenOptionId: parsed.chosenOptionId }
              : {}),
            ...(parsed.decisionText !== undefined ? { decisionText: parsed.decisionText } : {}),
            ...(parsed.rationale !== undefined ? { rationale: parsed.rationale } : {}),
            ...(parsed.options !== undefined ? { options: parsed.options } : {}),
          })
        : { accepted: false };
      return {
        content: [{ type: "text", text: JSON.stringify(result) }],
        details: result,
        isError: !result.accepted,
      };
    },
  } satisfies SurfaceToolDef),
  upsert_topic_track: Object.freeze({
    name: "upsert_topic_track",
    label: "更新推进轨道",
    risk: "write",
    executionMode: "sequential",
    progressPhrase: "正在更新推进轨道",
    description:
      "在当前 Topic 作战面创建或更新推进轨道状态（todo/running/blocked/done）、卡点与下一步动作。",
    parameters: z.toJSONSchema(upsertTopicTrackArgs, { io: "input" }),
    prepareArguments(args: unknown) {
      return upsertTopicTrackArgs.parse(args);
    },
    async execute(context: ToolContext, args: unknown) {
      await context.beforeToolExecution?.("upsert_topic_track");
      const parsed = upsertTopicTrackArgs.parse(args);
      const result = context.upsertTopicTrack
        ? context.upsertTopicTrack({
            ...(parsed.id ? { id: parsed.id } : {}),
            title: parsed.title,
            status: parsed.status,
            ...(parsed.blockerReason !== undefined ? { blockerReason: parsed.blockerReason } : {}),
            ...(parsed.nextAction !== undefined ? { nextAction: parsed.nextAction } : {}),
          })
        : { accepted: false };
      return {
        content: [{ type: "text", text: JSON.stringify(result) }],
        details: result,
        isError: !result.accepted,
      };
    },
  } satisfies SurfaceToolDef),
  upsert_topic_claim: Object.freeze({
    name: "upsert_topic_claim",
    label: "沉淀关键论断",
    risk: "write",
    executionMode: "sequential",
    progressPhrase: "正在记录关键论断",
    description: "在当前 Topic 作战面沉淀关键论断、来源链接与置信态（verified/unverified/stale）。",
    parameters: z.toJSONSchema(upsertTopicClaimArgs, { io: "input" }),
    prepareArguments(args: unknown) {
      return upsertTopicClaimArgs.parse(args);
    },
    async execute(context: ToolContext, args: unknown) {
      await context.beforeToolExecution?.("upsert_topic_claim");
      const parsed = upsertTopicClaimArgs.parse(args);
      const result = context.upsertTopicClaim
        ? context.upsertTopicClaim({
            ...(parsed.id ? { id: parsed.id } : {}),
            statement: parsed.statement,
            ...(parsed.sourceUrl !== undefined ? { sourceUrl: parsed.sourceUrl } : {}),
            ...(parsed.sourceLabel !== undefined ? { sourceLabel: parsed.sourceLabel } : {}),
            status: parsed.status,
          })
        : { accepted: false };
      return {
        content: [{ type: "text", text: JSON.stringify(result) }],
        details: result,
        isError: !result.accepted,
      };
    },
  } satisfies SurfaceToolDef),
});
