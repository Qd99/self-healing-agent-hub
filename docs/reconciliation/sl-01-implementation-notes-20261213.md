# SL-01 实施说明与影响矩阵

- Task：GitHub #32（#6 子议题）
- 方案：HUB-FLOW-20261212 v1.1
- 方案 SHA256：`fa94a49d6a975c71842f9297f6222e5c13e0ba5810284ddb2683ce82b78bb593`
- 代码基线：`2727b074706229f93511cd683bd12c4acdd1351a`
- 实施分支：`feat/sl01-reconciliation-20261213`
- 范围：只读对账器、固定快照、生成报告和回归测试。

## 实现边界

本切片读取已冻结的本地 JSON 快照，不访问 GitHub，不调用 Jenkins，不写 Issue/标签，不修改 Hub 运行时、Worker、TaskStatus、QA gate、授权、CI 配置或生产。

对账器强制校验：

- 方案 ID/version/SHA 必须是 v1.1 固定值。
- 仓库、commit SHA、tree SHA 必须绑定 `main@2727b074706229f93511cd683bd12c4acdd1351a`。
- 快照必须含固定采集身份 `github-readonly-mcp/Qd99/self-healing-agent-hub` 与完整事实摘要；摘要期望值受脚本保护，不从普通快照输入读取。
- 任一需求字段、证据引用、测试数字、CI 状态、PR 状态/base/head/draft/mergeability、采集身份或摘要缺失/变化均被拒绝；报告不会对篡改输入生成 `21/21`。
- 需求矩阵必须恰有 #3–#21、#24、#25 共 21 条，顺序和 URL 唯一。
- 每条需求必须有实现、启用、验收三态，状态只允许 `implemented`、`partial`、`planned`、`unverified`，且必须有 gap、decision、owner、sourceRefs、evidenceRefs。
- PR #2/#23/#22/#28 的状态事实必须齐全；#28 必须保留 `dirty`。
- CI 与测试数字没有可信证据时保留 `unverified`/`blocked`；B-01～B-08 必须完整保留。
- 任何重复运行都生成相同 JSON/Markdown 字节；输入不完整、旧方案、旧 commit、旧 tree、缺证据或事实摘要/采集身份/任一受保护字段变更直接拒绝。

## 影响矩阵

| 改动 | 影响 | 消费方 | 验证方法 |
|---|---|---|---|
| `scripts/sl01-reconcile.mjs` 新增 CLI | 读取受保护快照并生成机器/人读对账产物；不访问网络，不产生外部副作用；完整事实摘要/采集身份不匹配即拒绝 | `npm run reconcile:sl01`；`tests/sl01-reconcile.test.mjs`通过子进程调用；开发、测试读取输出 | `node --check scripts/sl01-reconcile.mjs`；目标测试 5/5；重复生成字节一致 |
| `tests/sl01-reconcile.test.mjs` 新增 5 个契约用例 | 锁定完整 21 条正例、旧方案/基线、缺证据、空/重复矩阵、任意事实/PR/摘要篡改拒绝 | `scripts/run-tests.mjs` 自动发现；无生产消费方 | `node --test tests/sl01-reconcile.test.mjs` 输出 5 pass / 0 fail |
| `docs/reconciliation/sl-01-baseline-20261213.snapshot.json` 新增固定输入快照 | 固定查询时间、21 条需求、PR、基线、阻塞、证据引用、采集身份和事实摘要；不作为运行时配置 | CLI 输入；review/test 只读 | CLI schema+完整事实摘要校验；21/21、精确方案/commit/tree、B-01～B-08 保留 |
| `docs/reconciliation/sl-01-baseline.json`、`.md` 由 CLI 生成 | 对账矩阵和人读报告可复核；状态不等于功能验收 | Issue #32、review/test 读取；无系统运行时消费 | `npm run reconcile:sl01` 输出 `SL-01 reconciliation: 21/21`；生成物 hash 固定 |
| `package.json:scripts.reconcile:sl01` 新增命令 | 提供稳定复核入口；未增加依赖和 workspace | 开发/test/review 执行该 npm script | `npm run reconcile:sl01` exit 0；原有 scripts 未删除/改签名 |

本批没有删除或修改既有函数/字段/路由，故无删除项消费方 grep；新增 CLI 为静态路径，无动态 import、反射或外部配置消费。服务器 systemd/nginx/环境变量不在本批改动范围，未声称已核对生产漂移。

## 结果与未解除阻塞

- 当前快照登记 21/21；状态计数：implemented=0、partial=19、planned=2、unverified=0。
- PR #2/#23 已合并事实、#22 设计 Draft、#28 旧 base/dirty 已记录。
- CI 外部 Jenkins 仍 unknown；812/818/710 测试数字仍 B-02 blocked；B-01～B-08 不因报告生成解除。
- 当前副本没有 `node_modules`：`npm run lint` 和 `npm run typecheck` 分别因 `eslint`、`tsc` 不存在返回 exit 127；未安装依赖。
- 完整 Node 回归排除了这两个仅依赖 eslint 的测试文件后，75 个文件 / 815 项通过；这不是“全仓完整门禁通过”。原始完整套件在缺少 eslint 时仍有两项加载失败。

## 复核命令

```bash
npm run reconcile:sl01
node --test tests/sl01-reconcile.test.mjs
node --test tests/test-discovery.test.mjs tests/github-verification.test.mjs
node --test <由 scripts/run-tests.mjs --list 生成，排除 architecture-policy 与 console-layering>
npm run build:console
git diff --check
```
