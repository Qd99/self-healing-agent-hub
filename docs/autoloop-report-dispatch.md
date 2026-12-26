# Hub #3a：只读报告意图与 Worker 归属

依据 [本人 v2 决策摘要](https://github.com/Qd99/self-healing-agent-hub/issues/3#issuecomment-7125544952) 与内嵌 [事件协议](../apps/agent-autoloop/docs/protocol.md#来源)。原引用的完整 HUB-CORE-001 契约附件未找到；以下是第一切片实现边界，而非原契约复刻或整项 #3 验收。

- 仅 `doc-outdated` 归 Autoloop，原十类任务仍归 Worker。旧自动提交规则保留且停用；服务端即使读取旧配置也拒绝该路由。尚有旧 Worker 租约时，保留旧租约和迟到回执，停止授予新操作，要求人工核对实际外部结果。
- 报告需要明确匹配、请求标识及受控注入的 `autoloopReport` 源边界。示例片段（不是默认配置或部署命令）：
  `{"match":{"taskType":"doc-outdated"},"processor":{"engine":"autoloop","action":"report","priority":"low"}}`
- 新任务在同一次现有 JSON 事务保存版本化 `engineDispatch` 和幂等请求；实际创建者才有一次发送权。事件 ID 为 `hub:<projectId>:<dispatchId>`，不截断。默认服务无外部传输，也不读取源/owner 密钥。
- 收件序号不证明运行完成。源错误、收件未知、未匹配唯一预期规则和重启未确认意图一律不重派，待人工核对。未知状态不被迟到 ACK 升格。全部未验证映射保守计入 50 在途，映射总上限 2000。
## #3b：受控只读观察

- 可选注入 `autoloopReport.observe`：明确项目、来源、预期规则、账本实例 UUID、正整数 generation 和 64 位十六进制规则摘要。受信适配器须独立查询当前绑定，任一身份或配置变更（含变更后恢复）提升 generation。现役上游收件、健康和轮次接口不提供这些身份字段；注入契约未接真实服务，旧 v1 回执不补签。
- 有绑定的 v2 派发和观察前后核对实际绑定。只读观察仅请求 `GET /healthz` 和当前匹配的正序号 `GET /v1/events/:id`。同一持久事务预留每次观察，网络读取在事务外，迟到结果只写匹配的预留。服务启动后每 10 秒检查应查事件，每 30 秒探测健康；90 秒过期、300 秒不可用。未成功过、身份不符或时钟回退不得报健康。请求失败不重发事件。
- 执行器页面仅展示当前项目的健康回执、查询时间、轮次状态计数与固定错误提示，不保存上游摘要、事件内容、原始错误或令牌。旧绑定、未知结果、仅观察到 done 及人工核对均不证明任务完成，不释放 50 在途容量。

## #3c：只读诊断终态

- Hub 约定专用原生 `Result.events` 回执类型 `hub.doc-report.receipt.v1`，subject 为实际任务 ID，回执 ID 为 `hub-report:` 加原事件 ID 和 subject 的 JSON 二元数组 SHA-256。detail 为无空白的规范 JSON（键顺序）：`{schemaVersion:1,eventId,taskId,conclusion,documents}`；documents 是非空、按 documentIdSha256 升序且唯一的 `{documentIdSha256,contentSha256,outdated}`，前两字段为小写 64 位十六进制摘要，outdated 为布尔值。结论为 `outdated`（至少一项过期）或 `up-to-date`（全部未过期）。遵循上游 detail 4000 字限制。专用测试规则仅允许发出该回执，不匹配其他写操作。
- 仅在当前可信 v2 已收件、唯一预期路由、唯一 done 轮次及该轮唯一原生事件精确匹配时，观察事务才保存终态：规范化文档列表摘要、数量、结论、轮次和回执标识、两侧时间，不保留原始文档资料。Hub 自身只读任务完成，不生成 Worker 执行结果或宣称 CI/部署通过。回执一旦接受不再查询；同一账本轮次最多接受一次，不改变原 source+seq 唯一性。历史总量 2000 独立于非终态在途 50；仅已核验的完成映射释放在途。
- 这是 Hub 的新增注入契约而非现役上游内置字段。既有 v1/v2 非终态可读取；包含新终态的状态不能由旧读取器识别，回退需保留原记录，不能删回执或重派。Node24 双进程验证只使用临时回环服务和合成文档，真实环境仍未启用。
- 后续：实际环境的可信只读适配器、48h 核对告警与 #16 取消权限。#3 保持开放。
