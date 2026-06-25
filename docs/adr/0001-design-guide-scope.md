# ADR 0001: design-guide.html 的定位与 V2 深色主题并存

- 状态：Accepted
- 日期：2026-06-18
- 决策者：何从
- 关联前置：`~/agentTask/20260618_105628_视觉设计差距梳理/gap_report.md` 中 G1 决策项

## 1. 背景（Context）

仓库中存在 `docs/design-guide.html`（早期版本沉淀的视觉/文案规范）以及 V2 重设计落地的多份文档：

- `docs/agent-task-tab-design.html`（Agent 任务 tab 视觉规范）
- `docs/notch-redesign.md`、`docs/cat-island-design.md` 等灵动岛主题文档
- 全局 token：`src/renderer/styles/design-tokens.css` 定义 V2 深色主题（dock/notch/sidebar）

视觉设计差距梳理任务结束时遗留 G1：`design-guide.html` 与 V2 深色主题文档之间是否冲突，是否需要重写、归档或并存？

## 2. 决策（Decision）

将 `docs/design-guide.html` 定位为 **"防 AI 味通用规则"（universal anti-AI-slop guide）**，其作用范围限定为：

1. 文案口吻：避免典型 AI 套话（"让我们一起..."、"亲爱的用户"、过度感叹号等）
2. 信息密度：单屏元素留白、文案长度上限、数值单位规范
3. 通用反模式清单：渐变滥用、彩色 emoji 堆砌、Lorem-ipsum 式占位等

`design-guide.html` **不再**承担 V2 主题（深色 dock、灵动岛 notch、AgentTask `.at-*` 样式区块）的细节规范职责。这些主题层规范由独立文档承载：

- 主题色与 token：`src/renderer/styles/design-tokens.css`（事实源）
- Notch / 灵动岛几何：相关 design html + 主进程窗口几何常量
- AgentTask tab：`docs/agent-task-tab-design.html`
- 后续主题级 ADR 在 `docs/adr/` 下递增编号（0002+）

二者**并存不冲突**：design-guide 是跨主题的"反 AI 味"白名单/黑名单，V2 深色主题是当前实施的视觉皮肤。新功能两份都查；V2 主题决策一旦稳定，纳入新的 ADR，而非反向覆盖 design-guide。

## 3. 理由（Rationale）

- **不删 design-guide.html**：该文档沉淀了通用反 AI 味经验，跨皮肤复用价值高；删除会丢失这部分隐性约束。
- **不让 design-guide 承担主题层规范**：主题（深色 dock + notch）与文案/反模式规则属于不同抽象层。混在同一份 HTML 里会让 V2 之后的主题迭代不断回改 design-guide，违背单一职责。
- **ADR 而非直接改 design-guide.html**：保留原文档不动，用 ADR 记录新解释，避免改文档导致历史含义漂移。
- **ADR 编号递增**：未来 V3 主题、商业化主题等可继续用 0002/0003 等记录，不污染 design-guide。

## 4. 影响（Consequences）

- **正向**：
  - design-guide.html 重新获得明确边界，新人 onboarding 时可清楚区分"通用反 AI 味"与"V2 主题细节"。
  - V2 主题文档可独立演进，无需顾及 design-guide。
  - 后续主题决策有 ADR 通道。
- **负向 / 注意点**：
  - 需要评审者在 PR 时同时检查 design-guide（口吻/反模式）与对应主题文档（颜色/几何/class），增加少量心智成本。
  - design-guide.html 的"Voice & Tone"以外章节如有过时主题级条目，建议后续单独清理，但不在本 ADR 范围内。

## 5. 参考（References）

- gap_report：`~/agentTask/20260618_105628_视觉设计差距梳理/gap_report.md`
- design-guide：`docs/design-guide.html`
- AgentTask tab 设计：`docs/agent-task-tab-design.html`
- 设计 token：`src/renderer/styles/design-tokens.css`
- 关联任务清单：`~/agentTask/20260618_112138_接回Agent任务tab与ADR.md`
