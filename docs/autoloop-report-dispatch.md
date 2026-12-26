# Hub #3a：只读报告意图与 Worker 归属

依据 [本人 v2 决策摘要](https://github.com/Qd99/self-healing-agent-hub/issues/3#issuecomment-7125544952) 与内嵌 [事件协议](../apps/agent-autoloop/docs/protocol.md#来源)。原引用的完整 HUB-CORE-001 契约附件未找到；以下是第一切片实现边界，而非原契约复刻或整项 #3 验收。

- 仅 `doc-outdated` 归 Autoloop，原十类任务仍归 Worker。旧自动提交规则保留且停用；服务端即使读取旧配置也拒绝该路由。尚有旧 Worker 租约时，保留旧租约和迟到回执，停止授予新操作，要求人工核对实际外部结果。
- 报告需要明确匹配、请求标识及受控注入的 `autoloopReport` 源边界。示例片段（不是默认配置或部署命令）：
  `{"match":{"taskType":"doc-outdated"},"processor":{"engine":"autoloop","action":"report","priority":"low"}}`
- 新任务在同一次现有 JSON 事务保存版本化 `engineDispatch` 和幂等请求；实际创建者才有一次发送权。事件 ID 为 `hub:<projectId>:<dispatchId>`，不截断。默认服务无外部传输，也不读取源/owner 密钥。
- 收件序号不证明运行完成。源错误、收件未知、未匹配唯一预期规则和重启未确认意图一律不重派，待人工核对。未知状态不被迟到 ACK 升格。全部未验证映射保守计入 50 在途，映射总上限 2000；本切片没有可核验终态，因此 50 先拦截。
- 后续：可信源/实例和真实只读规则验证、按事件序号轮询、同步状态/健康与正常完成、48h 核对告警、取消权限及独立 Node24 双进程验收。#3 保持开放。
