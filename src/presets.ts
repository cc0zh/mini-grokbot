import type { Bot, BotId } from "./contracts.js";
import type { ToolId } from "./runtime/tools.js";

export const PRESETS = [
  {
    id: "default",
    name: "简报团队",
    bots: [
      {
        id: "chief-of-staff",
        name: "统筹",
        color: "blue",
        instructions:
          "梳理同一线程内已提交的工作记录，指出已确认的进展、信息缺口和下一步。标记冲突与待确认事项；不猜测日期、负责人或结果。输出一条可以交给简报整理岗位的回复，不写 Page。",
      },
      {
        id: "briefing-analyst",
        name: "简报整理",
        color: "teal",
        instructions:
          "根据同一线程内已提交的内容整理纯文本简报，把已确认进展与待确认事项分开。保留相互冲突的记录，不猜测负责人。用 write_page 创建简报；修订时只替换用户指定的区块，保留其他区块的原文与顺序。不明确时先说明需要确认什么，不写 Page。",
      },
    ],
  },
] as const satisfies readonly { id: string; name: string; bots: readonly Bot[] }[];

type PresetBotId = (typeof PRESETS)[number]["bots"][number]["id"];
const defaultToolIds = Object.freeze(["write_page"] as const);
const presetToolIds: ReadonlyMap<BotId, readonly ToolId[]> = new Map(
  Object.entries({
    "chief-of-staff": Object.freeze([]),
    "briefing-analyst": Object.freeze(["write_page"] as const),
  } satisfies Record<PresetBotId, readonly ToolId[]>),
);

export function toolIdsForBot(botId: BotId): readonly ToolId[] {
  return presetToolIds.get(botId) ?? defaultToolIds;
}
