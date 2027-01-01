# SL-01 现役能力、21条需求与验收基线只读对账

状态：**21/21 条需求已逐项登记**；本报告只读，不构成实现验收、授权或外部写入。

## 固定输入

- 仓库：`Qd99/self-healing-agent-hub`
- 方案：`HUB-FLOW-20261212 v1.1`
- 方案 SHA256：`fa94a49d6a975c71842f9297f6222e5c13e0ba5810284ddb2683ce82b78bb593`
- 代码基线：`2727b074706229f93511cd683bd12c4acdd1351a`
- 基线 tree：`5dfdbb2d2ab2463e05bcb104a14770bf31457c9c`
- 查询时间：`2026-12-13T14:55:49+08:00`
- 采集身份：`github-readonly-mcp/Qd99/self-healing-agent-hub`
- 保护事实摘要：`59bfc65e4c5ed0b9696c1b1b092922ac4b3d108dd54b02bde4f4c1730080b8f8`
- 状态计数：implemented=0，partial=19，planned=2，unverified=0

## 21 条需求矩阵

| Issue | 标题 | 实现 | 启用 | 验收 | 决定 | Owner | 当前差距 |
|---|---|---|---|---|---|---|---|
| #3 | [需求·待评审][HUB-CORE-001] Hub 与 Agent Autoloop 执行层统一集成 | partial | unverified | unverified | supplement | 开发 | 已有 Autoloop connector，但 Hub Worker 协议尚未统一为同一执行事实。 |
| #4 | [需求·待评审][HUB-CORE-002] 完成 PR #2 与最新 main 集成及真实 Jenkins 自愈验收 | partial | unverified | unverified | supplement | 开发/ci-cd | PR #2/#23 已合并；真实 Jenkins、模型、Docker 与外部闭环未验收。 |
| #5 | [需求·待评审][HUB-GOV-001] GitHub 需求生命周期、标签同步与三方评审账本 | partial | unverified | unverified | supplement | 产品/开发/review | 已有三角色工作台记录；服务端独立 principal、授权与 Issue 生命周期契约未冻结。 |
| #6 | [需求·待评审][HUB-PIPE-001] 版本化研发、测试和自愈流水线与阶段级断点续跑 | partial | unverified | unverified | supplement | 开发 | 已有任务/租约/advanced job；端到端版本化 workflow 与跨入口 attempt 账本未实现。 |
| #7 | [需求·待评审][HUB-AGENT-001] 多 Agent 研发任务 DAG、原子认领与隔离工作区 | planned | unverified | unverified | defer | 开发 | 当前仅有局部租约/Trace，通用多 Agent DAG 与复杂调度未实现。 |
| #8 | [需求·待评审][HUB-EVID-001] 可信证据账本与程序化质量门禁 | partial | unverified | unverified | supplement | 开发/测试/review | 已有候选与高级证据模型；跨阶段可信证据账本和统一 gate 仍待冻结。 |
| #9 | [需求·待评审][HUB-TEST-001] 统一自动化 TestRunner、用例计划与测试中心 | partial | unverified | unverified | supplement | 测试/开发 | 已有 Node/QA runner 组件；完整测试中心和真实多框架环境未验收。 |
| #10 | [需求·待评审][HUB-TEST-002] Bug 先红后绿、差分回归与测试防篡改门禁 | partial | unverified | unverified | supplement | 测试/开发 | 已有 compareRedGreen；真实独立 harness、防篡改和差分回归未验收。 |
| #11 | [需求·待评审][HUB-DELIVERY-001] PR、Jenkins CI、测试环境部署及生产版本核验闭环 | partial | unverified | unverified | supplement | ci-cd/测试 | 已有 Draft PR/Commit Status 核验；测试环境部署、生产版本核验未验收。 |
| #12 | [需求·待评审][HUB-OBS-001] 统一工作流身份、事件采集与全链路 Trace 关联 | partial | unverified | unverified | supplement | 开发 | 已有 OTLP/Worker 事件模型；跨 Agent 全链路关联和真实上报未验收。 |
| #13 | [需求·待评审][HUB-OBS-002] 全链路可视化中心：DAG、流水线、瀑布图、日志及回放 | partial | unverified | unverified | supplement | 开发/测试 | 已有部分 Trace/DAG UI；完整可视化与浏览器验收未完成。 |
| #14 | [需求·待评审][HUB-OBS-003] 标准可观测基础设施、模型用量、研发效能与异常告警 | partial | unverified | unverified | supplement | ci-cd | 已有 Hub/Worker 指标与采样；完整基础设施和研发效能口径未核验。 |
| #15 | [需求·待评审][HUB-REC-001] 统一失败分类、死因指纹、有限修复循环与模型升级 | partial | unverified | unverified | supplement | 开发 | 已有有限 retry/reconciliation 逻辑；统一失败分类、预算熔断与模型升级未冻结。 |
| #16 | [需求·待评审][HUB-SEC-001] 统一 Agent 沙箱、网络凭据隔离与可信外部动作执行器 | partial | unverified | unverified | supplement | 开发/review | 已有路径保护、Docker argv 和凭据隔离；统一沙箱和独立身份未验收。 |
| #17 | [需求·待评审][HUB-DISC-001] 统一缺陷发现台账、主动巡检与故障复诊 | partial | unverified | unverified | supplement | 产品/开发 | 已有 Jenkins/来源读取；统一缺陷台账、主动巡检和复诊闭环未实现。 |
| #18 | [需求·待评审][HUB-ENV-001] 多项目、测试环境资源锁、测试数据及 RBAC 治理 | partial | unverified | unverified | supplement | 开发/ci-cd | 当前单项目/单 Worker；多项目资源锁、测试数据和 RBAC 未实现。 |
| #19 | [需求·待评审][HUB-RESEARCH-001] 平台原生技术雷达、差异评估与需求自动登记中心 | partial | unverified | unverified | supplement | 产品/开发 | 已有 radar 代码；真实来源分页、查重和人工确认闭环未验收。 |
| #20 | [需求·待评审][HUB-KNOW-001] 跨 Agent 工程知识库、按需上下文注入与会话恢复 | partial | unverified | unverified | supplement | 产品/开发 | 已有 approvedKnowledge 筛选；跨 Agent 知识库与恢复效果未验收。 |
| #21 | [需求·待评审][HUB-EVAL-001] Agent、模型与 Skills 的独立能力评估、A/B 对比及版本回归 | partial | unverified | unverified | supplement | 测试/开发 | 已有固定评估形态；完整 Agent/Skill 盲测、沙箱和版本回归未验收。 |
| #24 | [需求·待评审][HUB-UPSTREAM-001] 内嵌 Autoloop 上游版本治理、选择性同步与兼容验收 | partial | unverified | unverified | supplement | 开发 | 内嵌上游存在但未建立选择性同步与兼容验收治理。 |
| #25 | [需求·待评审][HUB-TEST-QUALITY-001] 独立测试有效性评估：变异测试、断言检出能力与质量报告 | planned | unverified | unverified | defer | 测试 | 变异/断言检出能力报告尚未形成当前基线验收。 |

状态含义：implemented=有当前源码落点且证据足够；partial=部分能力存在；planned=当前基线无足够实现落点；unverified=资料或运行事实尚未核验。任何 unverified 不计成功。事实摘要和采集身份由脚本固定校验，普通输入不能同时修改事实与期望摘要。

## PR 与基线事实

| PR | 状态 | 合并/草稿 | mergeable | base | head | 链接 |
|---|---|---|---|---|---|---|
| #2 | closed | merged | — | main @ 051b8e3b3377c0867d04c0c896fa33f3ccbd6fa4 | 1aa13919634eb7411236b4993ce5c90626973772 | https://github.com/Qd99/self-healing-agent-hub/pull/2 |
| #23 | closed | merged | — | main @ 0bc418319f6287756bc13e7837dc2d907dac17a0 | 43dd2e7f1275cfeb87dfaffe81bd91ad667408a8 | https://github.com/Qd99/self-healing-agent-hub/pull/23 |
| #22 | open | open draft | — | main @ 0bc418319f6287756bc13e7837dc2d907dac17a0 | dade100d6b5ccf013c66789c92e03cbeb04b80e6 | https://github.com/Qd99/self-healing-agent-hub/pull/22 |
| #28 | open | open draft | dirty | refactor/architecture-de-entropy-20261130 @ 333153ebcd0971d07ccefb55090f9081c67e6da8 | d9cd30095bb039d0da7917dbc0db10398a9db2a1 | https://github.com/Qd99/self-healing-agent-hub/pull/28 |

- #2、#23 的合并事实不等于当前 main 的生产验收。
- #22 仅为设计 Draft；#28 为旧 base 且 dirty，不作为本次依赖。

## CI、测试数字与阻塞

- CI 状态：**unverified**；证据：GitHub main/Actions and external Jenkins configuration read-back pending。GitHub-side read-back does not establish external Jenkins presence; B-01 remains blocked.
- 历史测试数字：`812 / 818 / 710`；状态：**blocked**。The three counts have different commit, environment, discovery, or suite scope; B-02 remains blocked and counts are not added or called green.
- 外部 Jenkins 是否存在不能由根目录无 \.github 推导；本快照只记录可核验事实与 unknown。

保留阻塞：`B-01`、`B-02`、`B-03`、`B-04`、`B-05`、`B-06`、`B-07`、`B-08`。

## 来源与复核

- #3: https://github.com/Qd99/self-healing-agent-hub/issues/3；git:2727b074706229f93511cd683bd12c4acdd1351a；code:apps/healing-hub/src/autoloop-connector.mjs；docs:docs/agent-worker-api.md；test:tests/autoloop-connector.test.mjs；证据：baseline:2727b074706229f93511cd683bd12c4acdd1351a；tree:5dfdbb2d2ab2463e05bcb104a14770bf31457c9c
- #4: https://github.com/Qd99/self-healing-agent-hub/issues/4；git:2727b074706229f93511cd683bd12c4acdd1351a；code:apps/healing-hub/src/jenkins-source.mjs；code:apps/healing-worker/src/runtime.mjs；docs:docs/design/console-v13-worker.md；证据：baseline:2727b074706229f93511cd683bd12c4acdd1351a；tree:5dfdbb2d2ab2463e05bcb104a14770bf31457c9c
- #5: https://github.com/Qd99/self-healing-agent-hub/issues/5；git:2727b074706229f93511cd683bd12c4acdd1351a；code:apps/healing-hub/src/workbench-records.mjs；code:apps/healing-hub/src/console-service.mjs；test:tests/workbench-requirements-sync.test.mjs；证据：baseline:2727b074706229f93511cd683bd12c4acdd1351a；tree:5dfdbb2d2ab2463e05bcb104a14770bf31457c9c
- #6: https://github.com/Qd99/self-healing-agent-hub/issues/6；git:2727b074706229f93511cd683bd12c4acdd1351a；code:apps/healing-hub/src/console-service.mjs；code:apps/healing-hub/src/advanced-store.mjs；test:tests/console-service.test.mjs；证据：baseline:2727b074706229f93511cd683bd12c4acdd1351a；tree:5dfdbb2d2ab2463e05bcb104a14770bf31457c9c
- #7: https://github.com/Qd99/self-healing-agent-hub/issues/7；git:2727b074706229f93511cd683bd12c4acdd1351a；code:apps/healing-hub/src/advanced-model.mjs；code:apps/healing-hub/src/advanced-store.mjs；test:tests/advanced-workbench.test.mjs；证据：baseline:2727b074706229f93511cd683bd12c4acdd1351a；tree:5dfdbb2d2ab2463e05bcb104a14770bf31457c9c
- #8: https://github.com/Qd99/self-healing-agent-hub/issues/8；git:2727b074706229f93511cd683bd12c4acdd1351a；code:apps/healing-hub/src/advanced-store.mjs；code:apps/healing-hub/src/worker-protocol.mjs；test:tests/console-worker-receipts.test.mjs；证据：baseline:2727b074706229f93511cd683bd12c4acdd1351a；tree:5dfdbb2d2ab2463e05bcb104a14770bf31457c9c
- #9: https://github.com/Qd99/self-healing-agent-hub/issues/9；git:2727b074706229f93511cd683bd12c4acdd1351a；code:scripts/advanced-qa-executor.mjs；code:scripts/advanced-report-adapters.mjs；test:tests/worker-checks.test.mjs；证据：baseline:2727b074706229f93511cd683bd12c4acdd1351a；tree:5dfdbb2d2ab2463e05bcb104a14770bf31457c9c
- #10: https://github.com/Qd99/self-healing-agent-hub/issues/10；git:2727b074706229f93511cd683bd12c4acdd1351a；code:apps/healing-hub/src/advanced-model.mjs；code:scripts/advanced-qa-executor.mjs；test:tests/advanced-workbench.test.mjs；证据：baseline:2727b074706229f93511cd683bd12c4acdd1351a；tree:5dfdbb2d2ab2463e05bcb104a14770bf31457c9c
- #11: https://github.com/Qd99/self-healing-agent-hub/issues/11；git:2727b074706229f93511cd683bd12c4acdd1351a；code:apps/healing-hub/src/github-verification.mjs；code:apps/healing-worker/src/github-publisher.mjs；docs:docs/design/console-v20-jenkins-handoff.md；证据：baseline:2727b074706229f93511cd683bd12c4acdd1351a；tree:5dfdbb2d2ab2463e05bcb104a14770bf31457c9c
- #12: https://github.com/Qd99/self-healing-agent-hub/issues/12；git:2727b074706229f93511cd683bd12c4acdd1351a；code:apps/healing-hub/src/advanced-model.mjs；code:apps/healing-hub/src/advanced-store.mjs；test:tests/advanced-workbench.test.mjs；证据：baseline:2727b074706229f93511cd683bd12c4acdd1351a；tree:5dfdbb2d2ab2463e05bcb104a14770bf31457c9c
- #13: https://github.com/Qd99/self-healing-agent-hub/issues/13；git:2727b074706229f93511cd683bd12c4acdd1351a；code:apps/console/public/trace-views.js；code:apps/healing-hub/src/advanced-store.mjs；test:tests/console-trace-page.test.mjs；证据：baseline:2727b074706229f93511cd683bd12c4acdd1351a；tree:5dfdbb2d2ab2463e05bcb104a14770bf31457c9c
- #14: https://github.com/Qd99/self-healing-agent-hub/issues/14；git:2727b074706229f93511cd683bd12c4acdd1351a；code:apps/healing-hub/src/advanced-metrics.mjs；docs:docs/design/console-v20-advanced-handoff.md；test:tests/console-monitoring.test.mjs；证据：baseline:2727b074706229f93511cd683bd12c4acdd1351a；tree:5dfdbb2d2ab2463e05bcb104a14770bf31457c9c
- #15: https://github.com/Qd99/self-healing-agent-hub/issues/15；git:2727b074706229f93511cd683bd12c4acdd1351a；code:apps/healing-hub/src/console-service.mjs；code:apps/healing-worker/src/runtime.mjs；test:tests/worker-runtime.test.mjs；证据：baseline:2727b074706229f93511cd683bd12c4acdd1351a；tree:5dfdbb2d2ab2463e05bcb104a14770bf31457c9c
- #16: https://github.com/Qd99/self-healing-agent-hub/issues/16；git:2727b074706229f93511cd683bd12c4acdd1351a；code:apps/healing-worker/src/workspace-safety.mjs；code:apps/healing-worker/src/process-runner.mjs；test:tests/worker-workspace.test.mjs；证据：baseline:2727b074706229f93511cd683bd12c4acdd1351a；tree:5dfdbb2d2ab2463e05bcb104a14770bf31457c9c
- #17: https://github.com/Qd99/self-healing-agent-hub/issues/17；git:2727b074706229f93511cd683bd12c4acdd1351a；code:apps/healing-hub/src/jenkins-source.mjs；code:apps/healing-hub/src/console-service.mjs；test:tests/jenkins-source.test.mjs；证据：baseline:2727b074706229f93511cd683bd12c4acdd1351a；tree:5dfdbb2d2ab2463e05bcb104a14770bf31457c9c
- #18: https://github.com/Qd99/self-healing-agent-hub/issues/18；git:2727b074706229f93511cd683bd12c4acdd1351a；code:apps/healing-hub/src/console-config.mjs；code:apps/healing-hub/src/console-store.mjs；test:tests/console-storage-recovery.test.mjs；证据：baseline:2727b074706229f93511cd683bd12c4acdd1351a；tree:5dfdbb2d2ab2463e05bcb104a14770bf31457c9c
- #19: https://github.com/Qd99/self-healing-agent-hub/issues/19；git:2727b074706229f93511cd683bd12c4acdd1351a；code:apps/healing-hub/src/advanced-external.mjs；code:scripts/advanced-research-eval.mjs；test:tests/advanced-workbench.test.mjs；证据：baseline:2727b074706229f93511cd683bd12c4acdd1351a；tree:5dfdbb2d2ab2463e05bcb104a14770bf31457c9c
- #20: https://github.com/Qd99/self-healing-agent-hub/issues/20；git:2727b074706229f93511cd683bd12c4acdd1351a；code:apps/healing-hub/src/advanced-model.mjs；code:apps/healing-hub/src/advanced-store.mjs；test:tests/advanced-workbench.test.mjs；证据：baseline:2727b074706229f93511cd683bd12c4acdd1351a；tree:5dfdbb2d2ab2463e05bcb104a14770bf31457c9c
- #21: https://github.com/Qd99/self-healing-agent-hub/issues/21；git:2727b074706229f93511cd683bd12c4acdd1351a；code:scripts/advanced-research-eval.mjs；code:apps/healing-hub/src/advanced-store.mjs；test:tests/advanced-workbench.test.mjs；证据：baseline:2727b074706229f93511cd683bd12c4acdd1351a；tree:5dfdbb2d2ab2463e05bcb104a14770bf31457c9c
- #24: https://github.com/Qd99/self-healing-agent-hub/issues/24；git:2727b074706229f93511cd683bd12c4acdd1351a；code:apps/agent-autoloop/package.json；code:apps/agent-autoloop/；docs:docs/design/console-v20-advanced-handoff.md；证据：baseline:2727b074706229f93511cd683bd12c4acdd1351a；tree:5dfdbb2d2ab2463e05bcb104a14770bf31457c9c
- #25: https://github.com/Qd99/self-healing-agent-hub/issues/25；git:2727b074706229f93511cd683bd12c4acdd1351a；code:tests/；docs:docs/design/console-v20-advanced-handoff.md；test:tests/advanced-workbench.test.mjs；证据：baseline:2727b074706229f93511cd683bd12c4acdd1351a；tree:5dfdbb2d2ab2463e05bcb104a14770bf31457c9c

重新运行 node scripts/sl01-reconcile.mjs --input <snapshot.json> --output-dir <output-dir> 应生成相同 JSON 与 Markdown 字节；脚本不会访问网络、写 GitHub、修改项目运行时或启用任何策略。
