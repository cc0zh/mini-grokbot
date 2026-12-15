---

name: session-triage
description: 严格只读会话卡顿诊断与分诊，按 session_stats -> session_activity -> session_read 定位原因并拆分处置建议。
---

# 会话卡顿诊断与分诊 SOP（严格只读）

## 1. 三步只读取证链路

严格按由轻到重顺序取证，严禁在本诊断步骤直接写入文件或擅自终止任务：

1. `session_stats(threadId)`：先看健康度脉冲、连续失败（如 `repeated_failure_streak`）、高频工具榜与空闲时长。
2. `session_activity(threadId, limit?)`：定位最近失败或空转的工具存根 ID 与报错分布。
3. `session_read(threadId, limit?)`：核对最近纯文本对话、未答复提问与真实卡点上下文。

## 2. 硬性二分处置清单

输出必须明确拆分为以下两块，禁止混写：

1. **Agent 可自行纠偏推进项**
   - 属于跑偏、重复报错、缺约束提示或明显死循环的问题，列出具体建议动作（`steer_worker` 注入纠偏指令，或 `stop_worker` 叫停重来）与依据。
2. **需用户拍板决策项**
   - 属于规范冲突、不可逆取舍、外部凭据/环境缺失或业务方向分歧的问题，逐条列出：**一手证据**、**核心风险**与**推荐选项**（纯主观平列取舍不强行推荐）。
