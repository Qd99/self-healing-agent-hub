# Autoloop 接单只读接入

这是一条默认关闭的管理读路径。接单源是独立程序，不加载 Autoloop 内核或改动其安装；Hub 只访问源端私有 Unix socket。经典控制台和兼容入口共用「全部任务 → 接单」与「需求工作区 → 接单进度」，不会打开审批、派单、答卡或重新执行能力。

## 本批边界

- **直接入站和轮次。** 核对数字事件 ID、来源、请求键、事件类型、仓库/Issue 和留存的 `contractHash`。只有轮次的全部输入及祖先都能核验到同一 Issue 和版本，才展示轮次状态。
- **派生轮次。** 执行器派生通过原生 `projection_refs` 按事件 ID 找到 `finish` 回执，核对回执与父轮 `emitted` 保存的数字关系。目标规则须符合该事件当时的路由。派生沿用已核验祖先留存的版本，自带单据或版本字段时须完整一致。卡片答复核对唯一的 `answer_event` 以及卡片所属轮次；这条链只用于轮次归属。混单、混版、断链、循环或只有文本键的定时唤醒都保留为归属未知。每单最多扩展 12 层、512 个轮次或事件节点，并受查询次数、时间和回执字节限制。
- **历史答复和评审。** 既有试点的 `historicalAnswer` 要核对原始输入、卡片和确切答复事件，只显示「历史答复 · 需求版本未核验」。`historicalReview` 用既有评审引用核对 Issue、`reviewSha` 和评论，不是 `contractHash`。只有卡片仍开放且能核验投递时的飞书身份、同版和消息引用，才显示「待飞书答复」；或显示「未确认飞书送达」。这两类回执均不代表批准或完成。
- **Jenkins 告警佐证。** 和 Hub 已保存的 Jenkins 失败导入记录核对作业完整路径、编号、失败 SHA、构建地址和项目。不同地址或提交不能只凭同号合并。页面不返回内部比对字段，也不绑定自愈任务或尝试。GET 读取已提交的账本，不调用可能写回租约过期的通用 `snapshot()`。

证据表不等于完整历史，返回会标覆盖有限。不得根据当前正文、标题、时序或同构建号填造历史证据。跨版本不覆盖；只有 Issue 详情另外核对可信 GitHub 仓库数字 ID、对象类型和完整版本后，才可显示「当前版本」。上述适配只做了隔离验证，没有为 174 生成或部署生产引用。

## 隔离验证

在 Hub 源码根目录使用 Node.js 24，在支持 Unix socket 的系统运行：

```sh
node --test --test-concurrency=1 tests/autoloop-intake-source.test.mjs tests/console-intake-http.test.mjs tests/console-intake-view.test.mjs
```

测试自建临时投影、Hub 账本和 socket；GitHub、Jenkins 用受控响应，不访问现役数据库、规则、凭据或网络服务。定向测试不是两入口线上验收，A.5 仍缺真实合格样本。

## 代码入口及配置边界

- 读侧程序入口：`node apps/autoloop-intake/main.mjs /absolute/path/to/intake.json`。配置需由运行身份或系统管理员持有，并放在受控目录，不能交给网页或 Hub；包含 `database`（源端投影路径）、`socketPath`、`project`（`id`、`repoId`）、`instance`、`format`（预先核对的投影格式）和 `evidence`（可信引用数组）。引用字段见 `tests/helpers/intake-fixture.mjs`；其中数据全部是夹具，不是可用于现役的配置。
- 源端以只读模式打开投影，不加载 Autoloop owner/来源配置。确认实际运行身份无源库写权限、能安全读取现役 SQLite WAL 状态、socket 目录和专用组权限正确后，才能单独评估部署。换库或回退时先更换 `instance` 并重新验证格式和证据。不得把该 socket 加入任何公网反代，也不扩大对 `/v1/state` 的访问。
- Hub 仅在 `HUB_INTAKE_SOCKET`、`HUB_INTAKE_PROJECT`、`HUB_INTAKE_REPO`、`HUB_INTAKE_REPO_ID`、`HUB_INTAKE_INSTANCE` 均为有效的固定配置时启用 `GET /api/healing/workbench/intake`，并再次校验管理会话、项目和响应作用域。已存在的 GitHub 只读配置仅供单 Issue 详情核验，接单列表不逐条读 GitHub。

`evidence` 的来源必须是既有可信记录。新类型的引用还需带与 `project.repoId` 一致的 `repoId`：

| 引用类型             | 核对字段与证据                                                                                                                                                                                                                          |
| -------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `historicalAnswer`   | `issueNumber`、`cardId`、`rule`、试点原始 `eventId`、`answerEventId`。Issue 身份应由独立的试点回执验证，不从卡片标题推断。                                                                                                              |
| `historicalReview`   | `issueNumber`、`cardId`、`rule`、`reviewSha`、`commentId`，来自已核对的评审记录及其评论。可附 `feishuDelivery`（`channel`、卡片 `version`、消息引用的 SHA-256 `refHash`）；只在可信记录证明投递时为飞书时填入，不能从当前通道名称回填。 |
| `ciBuildObservation` | `eventId`、`source`、`key`、`jobName`、`buildNumber`、`commitSha`、`buildUrl`，来自已核对的告警源记录。仅用于服务端精确核对，不跟随该地址，不交给浏览器。                                                                               |

没有安装服务、派发或生成现役证据的脚本。启用或部署不属于本地开发验收。
