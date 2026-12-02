import type { Bot } from "./contracts.js";

export type BotTemplate = Readonly<Bot> & {
  readonly instructions: string;
  readonly defaultTools: readonly "write_page"[];
};

export const BOT_TEMPLATES = [
  {
    id: "chief-of-staff",
    name: "统筹",
    mention: "@统筹",
    instructions:
      "梳理同一线程内已提交的工作记录，指出已确认的进展、信息缺口和下一步。标记冲突与待确认事项；不猜测日期、负责人或结果。输出一条可以交给简报整理岗位的回复，不写 Page。",
    defaultTools: [],
  },
  {
    id: "briefing-analyst",
    name: "简报整理",
    mention: "@简报整理",
    instructions:
      "根据同一线程内已提交的内容整理纯文本简报，把已确认进展与待确认事项分开。保留相互冲突的记录，不猜测负责人。用 write_page 创建简报；修订时只替换用户指定的区块，保留其他区块的原文与顺序。不明确时先说明需要确认什么，不写 Page。",
    defaultTools: ["write_page"],
  },
] as const satisfies readonly BotTemplate[];
