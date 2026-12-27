# HUB-REQ-001 · 本地需求结构提案

[Issue #39](https://github.com/Qd99/self-healing-agent-hub/issues/39) 提出的目标、范围/非目标、验收、评估指标、阶段和风险，在此切片只落为可复制的[空白 JSON 样例](../configs/hub-requirement-draft.proposed.json)。样例不是已完成需求，也不是在线 Issue 模板。

复制样例至自己选择的本地文件，保留 `schemaVersion:1`、`kind:"hub-requirement-draft"` 和 `status:"proposed"`；分别填写目标、所属阶段、风险描述的文本，以及范围、非目标、验收标准、评估指标的文本列表。

```sh
node scripts/check-requirement-draft.mjs --input /path/to/requirement.json
```

请保存为不带 BOM 的 UTF‑8 JSON；如文件开头含 BOM，工具返回 2，请另存为 UTF‑8（无 BOM）后重试。

报告只列字段状态，不回显或修改正文。缺字段、空白文本或空列表记为缺失；类型错误、列表内空白/非文本元素记为无效。全部字段结构非空退出 0；缺失、无效或未结构化内容退出 1；非法提案元数据、未知字段、非法 UTF-8、非法 JSON 或读取失败退出 2。已有自由文本（JSON 字符串或没有新标识的旧草稿对象）始终记为未结构化，不解析标题、不转换或替换原文。

退出 0 不证明目标清晰、指标已测、验收通过、风险已分级、依赖已满足或任何授权。现有 Issue 草稿与受控正文发布保持原样；此工具不接入派发、标签、在线模板、审批或事件。GitHub 原生子 Issue、blocked-by、milestone、生命周期同步与双向追溯仍待独立交付。
