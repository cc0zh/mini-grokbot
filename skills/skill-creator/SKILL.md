---

name: skill-creator
description: 创建或改写 mini-grokbot 按需技能（SKILL.md），明确 Rules 与 Skills 选型边界并自检 frontmatter。
disable-model-invocation: true
---

# Skill 创建与改写指南

## 1. 常驻规则（Rules）vs 按需技能（Skills）

| 维度       | 常驻硬规矩（Rules / RULES.md）             | 按需技能（Skills / SKILL.md）                                                   |
| ---------- | ------------------------------------------ | ------------------------------------------------------------------------------- |
| 适用场景   | 跨任务始终生效的风格、红线、命名与合规约束 | 特定流程 SOP、巡检模板、诊断向导或工具脚本                                      |
| 上下文开销 | 每轮常驻 Position 2，宜短小精炼            | 仅目录占位（<=1500 tokens）；标 `disable-model-invocation: true` 常驻占 0 token |
| 触发方式   | 自动始终生效，免疫回退                     | 模型按需 `activate_skill`，或用户句首 `/skill:<name>` 显式触发                  |

同名技能覆盖优先级固定为：**`repo > global > builtin`**；自动目录预算按 `repo -> builtin -> global` 分配。

## 2. 落盘位置与目录结构

- 项目私有技能写入 `<workspace>/.agents/skills/<name>/SKILL.md`；跨项目通用技能放 `~/.agents/skills/<name>/SKILL.md`。
- 正文控制在 <= 60 行；细则参考放 `references/`，可执行脚本放 `scripts/`，通过 `activate_skill(name, resourcePath)` 渐进读取。

## 3. Frontmatter 与自检清单

1. `name`：仅允许 `^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$`，禁止 `..` 或空格，与目录名保持一致。
2. `description`：非空且 <= 240 字，写清触发条件与产出，不写空泛宣传语。
3. `disable-model-invocation`：仅用户手工触发的高副作用或交互向导技能设为 `true`；常规只读 SOP 省略（默认 `false`）。
4. 仅引用本仓真实存在的工具名与路径；写完后重读 `SKILL.md` 核验 `---` 闭合、字段合法与行数达标。
