---

name: automation
description: 创建或排障 Topic 定时巡检任务，先试跑首拍确认真实输出再调用 manage_schedule 正式落库。
disable-model-invocation: true
---

# 定时巡检创建与排障向导

严禁修改宿主机操作系统 crontab、launchd 或 Windows 计划任务；全部定时调度必须通过 `manage_schedule` 落库。

## 1. 先对齐四项核心参数

向用户确认或从上下文补齐以下要素（缺项一次问清）：

1. **目标 Topic 与工作区**：巡检归属哪个 Topic，对应目录或检查对象是什么。
2. **触发频率**：一次性（`kind: "once"` + `runAt`）或周期性（`kind: "recurring"` + `cronExpr`）。
3. **巡检动作与输出格式**：每次触发需要核对哪些实证信号、按什么精简格式回报。
4. **无变化静默条件**：明确“无异常/无变更时静默跳过，不打扰用户”的判定口径。

## 2. 先试跑第一拍，再正式落库

1. 使用 `dispatch_worker` 在目标 Topic 下派驻场同事执行一次真实试跑（优先 `scout` 或只读检查）。
2. 把试跑回执（`get_worker_receipt`）原样呈现给用户，确认指标口径、噪音过滤与耗时符合预期。
3. 用户确认无误后，再调用 `manage_schedule(action: "create", ...)` 正式创建定时任务并回报调度 ID 与下次触发口径。

## 3. 定时排障步骤

1. 先调用 `manage_schedule(action: "list", topicId?)` 核对状态（`active` / `paused`）与表达式。
2. 用 `session_stats` / `session_activity` 检查最近一次触发是否因焦点租约、工具报错或空结果静默跳过。
3. 如需调整或停用，明确告知影响后使用 `manage_schedule` 的 `pause` / `resume` / `delete` 操作。
