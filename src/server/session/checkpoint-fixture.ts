export function checkpointText(
  summary: string,
  ledger: readonly unknown[] = [],
  media: readonly unknown[] = [],
  hints = "按 #1 查原文",
) {
  return [
    "## 目标与当前话题",
    summary,
    "## 进行中的事与下一步",
    "无",
    "## 刚完成的事",
    "无",
    "## 等待中的事",
    "无",
    "## 检索线索",
    hints,
    "<ledger>",
    ...ledger.map((op) => JSON.stringify(op)),
    "</ledger>",
    "<media>",
    ...media.map((op) => JSON.stringify(op)),
    "</media>",
  ].join("\n");
}
