# 行为评估门禁

评估使用同一批输入，对原模型重复测量两次，再与候选模型比较。每个输入只计一票。现有高级工作区的 `evaluation` 任务仍按原协议产出对比样本，任务完成本身不能证明候选可以接受。

## CI 与离线演练

```sh
npm run eval:gate -- --self-test --report behavior.json
```

Hub CI 使用这个命令，并把聚合结果写入 GitHub Actions 的步骤摘要。演练在本机生成数值比较用例，基线按字符串排序，候选按数值比较。运行时生成的隐藏集不会提交进仓库。演练不访问网络，也不使用模型凭据。其报告标为 `fixture`，只能用来验证门禁代码。

## 真实评估

由可信评估进程执行已审核的运行器。不要在被评 Agent 的进程、可写工作区或不可信 PR 的工作流中挂载隐藏集和凭据。配置和模型网关由评估人员控制。网关将收到单个输入，须按项目的数据使用要求限制日志和保留期限。

```sh
HUB_EVAL_HOLDOUT=/private/eval/held-out.json \
  npm run eval:gate -- --config /private/eval/profile.json --report /private/eval/reports/run-001.json
```

通过独立环境变量注入网关令牌。配置使用原 Runner 的模型与预算字段，`cases` 是可见集。模型标识应固定到实际版本。以下均为示例值。

```json
{
  "cases": [{"id":"example","input":"Return the smaller integer: 5, 8","expected":"5"}],
  "baseline": {
    "endpoint":"https://gateway.example/v1/chat/completions",
    "model":"baseline-v1","tokenEnv":"BASELINE_TOKEN",
    "inputMicrosPerMillion":1000000,"outputMicrosPerMillion":2000000
  },
  "candidate": {
    "endpoint":"https://gateway.example/v1/chat/completions",
    "model":"candidate-v2","tokenEnv":"CANDIDATE_TOKEN",
    "inputMicrosPerMillion":1000000,"outputMicrosPerMillion":2000000
  },
  "maxCalls":150,
  "maxOutputTokens":256,
  "maxObservedTokens":50000,
  "maxObservedMicros":1000000
}
```

隐藏集为另一个 JSON 数组，元素与 `cases` 相同。放在仓库外的普通文件中，权限 0600 或更严，不使用符号链接或硬链接。每份文件最多 1 MiB。可见集至少 1 例，隐藏集至少 10 例，合计至多 50 例。标识符全局唯一，输入按 Unicode NFKC、大小写与空白归一化后不得重复。使用独立且有代表性的输入，避免同一问题换一种说法重复投票。

网关必须返回与请求精确匹配的 `model`、唯一的普通文本答案、正常停止标记以及正整数的输入和输出用量。若含总量则须与分项一致。基线和候选不能使用相同端点和模型标识。调用顺序在每组三个用例中打乱并均衡分配候选位置。隐藏集有未完成样本时，仅返回总数和未完成数。

同一个模型请求只收到当前输入和固定指令。运行器打乱两组用例，交替安排基线与候选的调用顺序。答案在本机去掉首尾空白后精确比较。请求不含用例标识、分组或期望值。两组共享一次预算，调用次数至少需要用例数的三倍。令牌和费用是响应后观测限额，最后一次超额也会拒绝。超时、异常输出、缺失用量、取消或结果不全不会放行。

## 解释审计记录

每轮选用新的报告路径，禁止覆盖。保存真实运行的 `live` 报告及对应的受控数据版本。报告按组汇总基线分数、复测分数、候选分数、胜负、未完成数量、翻转率和检验结果，并记录运行 ID、完成时间、公开模型配置摘要及总用量。输入、期望值、模型原始回答与单例结果不写入报告。报告用于审核和后续对账，不触发合并、调参或部署。

- 可见集任一基线答对而候选答错，拒绝候选。
- 两次基线都答错且候选答对才算胜。任一基线答对而候选答错算负。隐藏集的净增益为胜负之差除以有效样本数，必须严格大于同组两次基线结果不一致的比例。
- 隐藏集只对有胜负的输入做单侧精确符号检验，以公平抛币模型下至少取得当前胜数的概率为 p 值。预设阈值为 0.00135，零负时至少需要 10 胜。该判据依赖输入独立，不能把反复试探同一隐藏集当作多轮独立证据。
- 退出码 0 表示本轮通过，2 表示已评估但未达到接受条件，1 表示配置、文件或运行故障。只有可信运行器的完整 `live` 报告可以作为真实候选评审依据。
