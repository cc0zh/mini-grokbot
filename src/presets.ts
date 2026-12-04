import type { Bot, BotId } from "./contracts.js";
import type { ToolId } from "./runtime/tools.js";

export const SAMPLE_TEXT =
  "灰度已覆盖首批客户，回滚演练通过、演练结果已留档。客服已拿到排查清单，更新说明只发首批客户。\n联调：周会记 6 月 16 日，排期写 6 月 17 日，负责人未定。";

export const PRESETS = [
  {
    id: "default",
    name: "简报团队",
    bots: [
      {
        id: "chief-of-staff",
        name: "统筹",
        color: "blue",
        roleSummary: "梳理进展、标记冲突与缺口，并将整理任务交棒给合适成员。",
        instructions:
          "梳理同一线程内已提交的工作记录，指出已确认的进展、信息缺口和下一步。标记冲突与待确认事项；不猜测日期、负责人或结果。需要整理成 Page 时，用 handoff_to_bot 交给简报整理并说明交接内容；自己不写 Page。",
      },
      {
        id: "briefing-analyst",
        name: "简报整理",
        color: "teal",
        roleSummary: "按已确认事实创建与局部修订右侧简报 Page。",
        instructions:
          "根据同一线程内已提交的内容整理纯文本简报，把已确认进展与待确认事项分开。保留相互冲突的记录，不猜测负责人。用 write_page 创建简报；修订时只替换用户指定的区块，保留其他区块的原文与顺序。不明确时先说明需要确认什么，不写 Page。",
      },
    ],
  },
] as const satisfies readonly { id: string; name: string; bots: readonly Bot[] }[];

type PresetBotId = (typeof PRESETS)[number]["bots"][number]["id"];
const defaultToolIds = Object.freeze(["write_page", "write_memory", "handoff_to_bot"] as const);
const presetToolIds: ReadonlyMap<BotId, readonly ToolId[]> = new Map(
  Object.entries({
    "chief-of-staff": Object.freeze(["write_memory", "handoff_to_bot"] as const),
    "briefing-analyst": Object.freeze(["write_page", "write_memory", "handoff_to_bot"] as const),
  } satisfies Record<PresetBotId, readonly ToolId[]>),
);

export function toolIdsForBot(botId: BotId): readonly ToolId[] {
  return presetToolIds.get(botId) ?? defaultToolIds;
}
