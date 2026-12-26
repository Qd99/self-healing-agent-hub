# 生成测试留存

独立 QA 针对同一项目、基线提交和固定变异体集合运行两次套件。第一次运行原套件，第二次只增加一份生成测试。QA 负责实际跑测试、核实源码和归一化报告。Hub 从报告中的集合计算差异，决定是否把这份测试保存到项目台账。留存不会改写代码仓库、执行报告里的源码或批准修复 PR。

## CI 上报

1. Hub 设置 `HUB_ADVANCED_ENABLED=1`，为 Hub 和独立 QA 进程注入同一份专用 `HUB_QA_RUNNER_TOKEN`，至少 24 字符，与管理端、Worker 和 OTLP 凭据分开。不要把该令牌交给生成测试的 Agent。仅用可信 QA 产出的报告，不接受被测代码自行声称的覆盖率和分数。
2. 在受操作员控制的 `qa.json` 中指定 `{"hub":"http://127.0.0.1:8787"}`，远程地址须使用 HTTPS。上报时禁用重定向，超时 15 秒。
3. 执行下列命令。退出码 0 表示留存，2 表示未达标且已记录，1 表示配置、证据、网络或回执错误。Runner 只读配置和报告文件，不按报告内的路径访问文件。日志只含决策摘要，超时告警写入标准错误。

```sh
npm run workbench:advanced -- --config qa.json --test-retention report.json
```

以下示例演示报告结构。实际使用时替换项目、基线和实测证据。SHA-256 按原测试文件的 UTF-8 字节计算，包括换行。每次独立上报使用新的 `requestId`。响应丢失时重放原始报告会返回原决策；同一项目同一 ID 的不同内容返回 409。

```json
{
  "projectId": "sample",
  "repo": "org/cart",
  "baselineSha": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
  "requestId": "qa-419-cart",
  "policyVersion": 0,
  "test": {
    "path": "tests/cart.test.mjs",
    "content": "import {fee} from \"../fee.mjs\";\nimport assert from \"node:assert/strict\";\nassert.equal(fee(100),0);\n",
    "sha256": "3b264b37b2b869c05db0d5515b462c123d4608552a2a64bc572b2587c88c86b0"
  },
  "baseline": {
    "passed": true,
    "durationMs": 200,
    "coveredLines": ["fee.mjs:1"],
    "coveredBranches": [],
    "killedMutants": ["m1"],
    "survivedMutants": ["m2"]
  },
  "candidate": {
    "passed": true,
    "durationMs": 250,
    "coveredLines": ["fee.mjs:1","fee.mjs:3"],
    "coveredBranches": ["fee.mjs:2:0:1"],
    "killedMutants": ["m1","m2"],
    "survivedMutants": []
  }
}
```

每个行标识由仓内相对路径和行号组成，分支再附 LCOV 的块号与分支号。仅提交实际覆盖的业务代码位置，排除测试目录、测试文件和工具代码。行号从 1 开始，其余编号可为 0。变异体 ID 应在同一源文件、位置、变异方式和环境下保持稳定。两份报告都必须穷举同一组变异体，已杀死和存活集合不可重叠，不得把超时、跳过或未知结果冒充有效测量。每类覆盖最多 20000 项，变异体总数最多 20000。Runner 上报上限 950 KiB，测试源码上限 64 KiB，路径须位于 `test/`、`tests/` 或 `__tests__/`。

## 判定规则

| 指标 | 默认策略 v0 | 计算方式 |
| --- | --- | --- |
| 新增覆盖 | 至少 1 | 新覆盖行数与新覆盖分支数之和 |
| 变异分数 | 至少 80% | 基线存活、加入测试后被杀死的数量除以基线存活总数，直接按整数比较 |
| CI 耗时变化 | 超过 30000 ms 告警 | 候选耗时减基线耗时，告警本身不改变留存结论 |

基线失败、证据不完整或来源不匹配时请求失败，不能留存。候选失败、丢失已有覆盖、已杀死的变异体重新存活、零新增覆盖、零新增杀死或分数不足均记录拒绝。没有可杀死的存活变异体时也不能通过。每条决策包含策略版本、阈值、指标、拒绝原因和时长告警，仅通过时保留原测试内容。回执的 `fingerprint` 绑定完整报告，Runner 会核对指纹、指标、阈值版本及结论。

## 管理与审批

下列路径以 `/api/healing` 为前缀。只有 `POST /advanced/runner/test-retention` 使用独立 QA 凭据。其余沿用管理身份，浏览器写入需当前会话 CSRF。

- `GET /advanced/test-retention` 返回当前项目的 `policy`、`pending` 和按新到旧排列的 `decisions`。列表和操作记录不含测试正文。用 `GET /advanced/test-retention?id=<决策 ID>` 查看单条，只有通过项的 `test.content` 有源码。
- `POST /advanced/test-retention/policy` 提交一份完整阈值提议。一次仅允许一份待处理提议。示例为 `{"projectId":"sample","repo":"org/cart","expectedVersion":0,"minNewCoverage":2,"minMutationPercent":90,"maxAddedMs":10000,"reason":"提高覆盖要求"}`。新增覆盖取 1 至 40000，百分比取 1 至 100，时长取 0 至 86400000 毫秒，均为整数。
- 核对待审值后向 `POST /advanced/test-retention/decision` 提交 `{"projectId":"sample","repo":"org/cart","id":"提议的 UUID","decision":"approve","reason":"已核对样本"}`。也可用 `reject` 驳回。审批不能改提议内容。仅批准会增加策略版本，此后新上报须使用最新版本。重放已完成的审批或引用过期版本返回 409。沿用单管理身份，未提供人员分权。

## 存储和恢复

测试、阈值提议、审批及操作记录在数据目录的 `test-retention/console-state.json` 内原子提交。各项目按项目 ID 和仓库隔离。共用上限为 1000 条、4 MiB，较低的服务容量设置优先。每个待审项预留一条记录和 8192 字节。达到容量上限会拒绝新增记录，不静默淘汰。定期备份独立目录。操作记录和台账不一致会阻止加载该库，主任务和 Worker 仍可运行，管理快照的 `testRetentionError` 会返回错误码。应恢复一致备份，不要单独删除审计记录。
