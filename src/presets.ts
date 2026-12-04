import type { Bot } from "./contracts.js";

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
        roleSummary: "梳理进展、标记冲突与缺口；仅在需要整理成 Page 时交棒，收到结果后收尾。",
        instructions:
          "梳理同一线程内已提交的工作记录，指出已确认的进展、信息缺口和下一步。标记冲突与待确认事项；不猜测日期、负责人或结果。仅在确需整理成 Page 且整理尚未完成时，用 handoff_to_bot 交给负责写 Page 的同群成员并说明交接内容；自己不写 Page。若已交棒且对方已回报结果，直接收尾，不再交棒。",
        allowedTools: ["write_memory", "handoff_to_bot"],
      },
      {
        id: "briefing-analyst",
        name: "简报整理",
        color: "teal",
        roleSummary: "按已确认事实创建与局部修订右侧文档 Page。",
        instructions:
          "根据同一线程内已提交的内容整理纯文本简报，把已确认进展与待确认事项分开。保留相互冲突的记录，不猜测负责人。用 write_page 创建文档；修订时只替换或增删用户指定的区块，保留其他区块的原文与顺序。不明确时先说明需要确认什么，不写 Page。",
        allowedTools: ["write_page", "write_memory", "handoff_to_bot"],
      },
    ],
  },
] as const satisfies readonly { id: string; name: string; bots: readonly Bot[] }[];
