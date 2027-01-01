# 真实管理 API 与部署

v11 把工作台接入同源持久管理服务。`apiVersion` 保持 `1`，增加版本号、身份及运行阶段字段；原任务、状态与结果类型保留。生产模式的任务、审批、规则修改、监控配置和审计均由服务端确认，不再调用浏览器演示 reducer。

## 启动与部署

```bash
npm start
```

默认 `http://127.0.0.1:8787/`，同时提供 UI 与 `/api/healing/*`。入口按自身位置查找仓库配置，不依赖启动目录。`HOST`、`PORT`、`HEALING_DATA_DIR` 可覆盖默认值。

非回环监听要求 `CONSOLE_API_TOKEN`。管理令牌与 `HEALING_WORKER_TOKEN` 必须不同。远程部署通过 HTTPS 反向代理保持 UI 与 API 同源，设置 `CONSOLE_SECURE_COOKIE=true`。代理必须保留原始 Host，不能将静态工作台与管理 API 放在不同的 browser origin。

例如 Nginx 的 HTTPS server 块中可使用：

```nginx
location / {
    proxy_pass http://127.0.0.1:8787;
    proxy_set_header Host $http_host;
    proxy_set_header X-Forwarded-Proto $scheme;
    proxy_http_version 1.1;
}
```

TLS 证书与 server_name 由你的部署配置提供。服务不信任客户端传入的身份头，也不依靠 `X-Forwarded-For` 放行本机模式。无令牌仅接受真实回环 socket 和回环 Host。

嵌入 Node 服务：

```js
import { createConsoleServer } from "./apps/healing-hub/src/console-server.mjs";

const server = createConsoleServer({
  rootDir: "/srv/self-healing-agent-hub",
  dataDir: "/var/lib/healing-hub",
  consoleToken: process.env.CONSOLE_API_TOKEN,
  workerToken: process.env.HEALING_WORKER_TOKEN,
  secureCookies: true,
  grafanaAllowedOrigins: ["https://grafana.example.com"],
  grafanaToken: process.env.GRAFANA_SERVICE_ACCOUNT_TOKEN,
});
server.listen(8787, "127.0.0.1");
// 退出前 await server.shutdown()，等待请求完成并释放状态写锁。
```

未指定的 `publicDir` 默认为 rootDir 下 `apps/console/public`。指定自定义静态目录时仍需把持久数据目录放在其外；符号链接的真实路径和未创建目录的已有父路径也会检查。

## 认证、请求与错误

浏览器发送 `POST /api/healing/session`，请求头为 `Authorization: Bearer <管理令牌>`。响应为 `{ snapshot, message }`，并设置 HttpOnly、SameSite=Strict 会话 Cookie。会话默认 8 小时有效，服务重启后需要重新登录。启用 `CONSOLE_SECURE_COOKIE` 时添加 Secure。令牌不返回给客户端、不保存在 localStorage。

所有浏览器写请求携带 `X-Heal-CSRF: <snapshot.csrfToken>` 和同源 Cookie。服务校验 Origin / Fetch Metadata，并校验 CSRF。`DELETE /session` 注销当前会话。管理 API 也接受独立脚本直接使用管理 Bearer；显式 Bearer 不依赖 Cookie，免除 CSRF nonce，但仍检查提供的 Origin。

协作的建房、发消息、创建 Run 与创建协调计划接受可选 `requestId`。同一项目、操作者与请求标识的成功回执和业务变更在同一事务持久保存；相同命令及内容的重放返回原回执，不重复派活。标识绑定其他内容或命令时返回 `409 IDEMPOTENCY_CONFLICT`。浏览器在网络错误、超时或无效成功响应后复用原标识，收到确认后下一次明确提交使用新标识。主任务存储只读时暂停协作管理写入，节点协议权限保持独立。

Worker 路由只接受 `HEALING_WORKER_TOKEN`，管理令牌不能领取任务，Worker 令牌不能调用管理快照、批准方案或核对执行结果。所有 Worker 成功响应也不携带管理 snapshot。

除登录/注销外，写请求要求 `Content-Type: application/json` 和 JSON 对象，最大 1 MiB。超大、畸形、慢请求及错误方法返回结构化错误；未知 API 不回退到 HTML。

```json
{
  "error": {
    "code": "STATE_CONFLICT",
    "message": "任务状态已变化，请刷新后重试。"
  }
}
```

常用 HTTP 状态：`400` 参数非法，`401` 未认证，`403` CSRF/来源/能力拒绝，`404` 对象或接口不存在，`409` 版本/租约/幂等冲突，`413` 请求过大，`415` 非 JSON，`422` 路由/证据/保护路径不满足，`429` 登录尝试过多，`500/503` 配置、存储或服务不可用。异常响应不包含堆栈、原始配置或上游凭据。

## 公共快照

`GET /api/healing/snapshot` 返回：

- `apiVersion: 1`、`mode: "live"`、`generatedAt`、全局 `revision`。
- `configRevisions: { rules, monitoring }` 与 `storage` 容量/只读状态；完整字段见 [配置版本与存储恢复](console-storage-recovery.md)。
- `project`、`rules`、`rulesVersion`、`safety`、`triggers`、`monitoring`。
- `configSource`、`rulesSource`：分别为 `configured` 或 `example`。
- `rulesOverridden`、`monitoringSource`：持久覆盖来源。
- `capabilities`：`trigger/cancel/retry/approve/updateRules/updateMonitoring/reconcile/importCi/verifyResult`；存储只读降级时全部写能力为 false。
- `integrations.jenkins` 与 `.verification`：已配置状态、公开来源/必需 context 和中文说明；不包含凭据，configured 不代表连通性已验收。
- `auth: { required, actor }` 与当前会话 `csrfToken`。
- `tasks`、`activity` 与基于最近 Worker 通信的 `engines`。

`trigger` 表示管理服务可以接收并持久化任务，不保证执行器在线。配置存在而没有活跃 Worker 时，引擎仍显示不可用。一次领取或心跳证明 Worker 最近联系过服务，不代表模型、仓库和集群都健康。

任务包装沿用 `task/status/title/engineId/trace/diff/result`，增加：

```ts
{
  revision: number;
  execution: {
    phase: "diagnose" | "review" | "execute" | "done";
    cancelRequested: boolean;
    workerId?: string;
    leaseExpiresAt?: string;
    blockedByReconciliation?: { taskId: string; reason: string; at: string };
  };
  proposal?: { id: string; kind: "code-change" | "action"; summary: string; submittedAt: string; contentHash: string };
  evidence?: object; // 提案证据，与最后的 result.evidence 区分
  reviewState?: "pending" | "approved" | "rejected";
  approvalFlow?: object;
  reconciliation?: {
    status: "required" | "resolved";
    reason: string;
    updatedAt: string;
    resolution?: { outcome: "no-changes" | "changes-recorded"; note: string; actor: string; at: string };
    history?: object[];
  };
  resultReceipts?: { kind: "complete" | "cancelled"; receivedAt: string; result?: object }[];
}
```

浏览器快照不包含私有 lease ID、Worker 凭据或配置秘密。图表和本地筛选直接消费此快照；服务端时间戳来自实际创建、领取和结果事件。

## 管理写接口

成功响应统一为 `{ snapshot, message, taskId?, report? }`。前端使用响应快照更新界面，不能把点击或请求发出当作保存成功。

| 方法与路径（前缀 `/api/healing`）   | 请求体                                                                                                   |
| ----------------------------------- | -------------------------------------------------------------------------------------------------------- |
| POST `/trigger`                     | `{ title, type, priority, description?, branch?, requestId? }`                                           |
| POST `/tasks/:id/cancel`            | `{ expectedRevision, requestId? }`                                                                       |
| POST `/tasks/:id/retry`             | `{ expectedRevision, requestId? }`                                                                       |
| POST `/tasks/:id/reconcile`         | `{ expectedRevision, requestId?, outcome, note }`；outcome 为 `no-changes` 或 `changes-recorded`         |
| POST `/tasks/bulk`                  | `{ type, items: [{ id, revision }], requestId? }`；type 为 `cancel` 或 `retry`                           |
| POST `/approvals/:id/decision`      | `{ decision, nodeId?, round, comment, expectedRevision }`；decision 为 `approve`、`reject` 或 `resubmit` |
| PATCH `/rules/:id`                  | `{ enabled: boolean, expectedConfigRevision }`；兼容旧 `expectedRevision`                                |
| PUT `/monitoring`                   | `{ monitoring: { grafana, datasource, namespaces }, expectedConfigRevision }`；兼容旧 `expectedRevision` |
| POST `/monitoring/check`            | `{}`；返回 `{ check, monitoring, revision }`，无保存副作用                                               |
| POST `/integrations/jenkins/builds` | `{ sourceId, buildNumber, requestId? }`；返回 `{snapshot,taskId?,triggerEvent?,outcome,message}`                       |
| POST `/tasks/:id/verification`      | `{ expectedRevision }`；返回 `{snapshot,verification?,message}`                                          |

### Jenkins 来源和独立核验

管理会话可在 Jenkins 工作区查询目录、最近六次构建和构建详情。默认只允许绑定作业读取阶段日志及核验 SCM。管理员可以在 Hub 的 `configs/healing-integrations.json` 中为 `jenkins` 设置以下可选字段。

- `catalogEvidence: "read"` 允许管理会话在当前 Jenkins 读取账号的可见目录内读取所有流水线的阶段日志和安全参数。只对可信目录开启，授权范围会随目录变化。关闭时删除该字段。目录读取权限与执行、导入和 SCM 核验权限相互独立。
- `publicOrigin` 指定浏览器访问 Jenkins 的 HTTPS 原站，例如 `https://ci.example.org`。只支持根路径，不传递 Hub 认证信息。未配置时隐藏外链。

构建详情接口 `GET /workbench/jenkins-build-detail` 的 `logs` 可指定从 1 开始的 `page`，每组最多三个步骤。日志预览会对常见凭据信息做脱敏，仍需确保 Jenkins 自身正确屏蔽敏感输出。截断时可登录原站查看。参数只展示受限的 SHA 和布尔输入，未核实的候选值不参与导入。报告使用构建级 JUnit 汇总，未发布时仅供核对相关阶段。产物列表只含安全文件名。

以上两个新接口均要求管理身份和浏览器 CSRF，Worker 令牌无权调用。导入 URL 由配置构造，buildNumber 必须是正整数；同一来源代次/构建编号按事件原子去重，结果 outcome 为 created、duplicate 或 ignored。运行中构建返回冲突，SCM 来源不支持返回 `SCM_PROVENANCE_UNSUPPORTED`。手动 trigger 无法注入 trustedSource。

首次建单及重复投递均返回原始 `taskId` 和 `triggerEvent`，快照的原始任务也保留该记录。指纹 `fingerprint` 来自来源 ID、构建事件 ID、提交与失败结果。事件 ID 包含 Jenkins 地址、Job 路径、来源代次和构建号。每次独立投递增加 `count` 并更新 `lastSeenAt`，保留 `firstSeenAt`、任务版本和审批依据。同一操作者、项目、来源、SCM 绑定与请求内容重放相同 `requestId` 时，新版回执可在上游离线时返回，计数不增加。旧回执缺少任务和提交依据时仍需上游核验。投递时间取 Hub 时钟，`lastSeenAt` 在时钟回拨时不倒退。旧任务从一次投递开始计数，同一构建提交冲突返回 409。任务存在期间始终去重，重试任务不占用事件指纹。

带时间的失败构建按 Jenkins `timestamp + duration`（毫秒，缺少时长按 0）计算完成时间。超过 24 小时，或同一 Job 的 [`lastStableBuild`](https://javadoc.jenkins.io/hudson/model/Job.html#getLastStableBuild()) 证实之后已有成功构建时，记录 `trigger-ignored`，不新建任务。已建单的迟到事件仍关联原任务，保持其状态。明确超窗时不再查询恢复状态。直接导入成功构建也留下恢复记录。Hub 在同一事务中保存来源、Job 和代次对应的最高已确认成功构建号，防止另一个副本晚到的旧响应重新建单。Job 重置构建编号时须同步更新来源代次。无效时间、未来时间和不明确的恢复查询均拒绝。旧 Jenkins 响应缺少 `timestamp` 时保留手动导入兼容路径，只验证来源并去重，无法确认时效和后续恢复。

可信来源在 `task.payload.context.source` 保存 `kind/sourceId/eventId/generation/jobName/buildNumber/buildUrl/repo/branch/commitSha/result/observedAt`。重试保留原 repo、branch、来源与冻结 CI policy。v2 proposal 公开 version、candidate manifest 和稳定 contentHash，字段约束见 [Agent 协议](agent-worker-api.md)。

核验只接受任务 expectedRevision。服务从已接受的 PR/commit 回执与批准候选读取目标，不能传入 URL、替代 SHA 或成功标志。公开 `verification` 包含 schemaVersion/provider/status/checkedAt/message、target、四项 checks 和所需 context 的状态摘要；不暴露原始上游响应。HTTP 请求成功仅表示完成本次查询，CI pending/failed/mismatch/error 均不能显示成功提示。

核验先用短事务保留私有 attempt，再在事务外访问 GitHub，最后用 attempt/目标/版本条件保存。新回执使已有或在途核验失效；乱序查询不能覆盖较新结果。原 result、审批和人工核对结论保持各自语义。每次读取限制为总计 10 秒、最多 8 个请求、单 JSON 256 KiB、总响应 1 MiB；已知未读完的分页会拒绝证明通过。

可选集成配置和部署步骤见 [Worker 运行指南](healing-worker-guide.md)。

### 任务与批量操作

创建接口返回 `201`。`title` 最多 200 字符；`type` 使用框架中的任务类型；`priority` 必须为 `urgent/high/medium/low`。仓库始终取服务端项目配置，不接受表单覆盖。分支经过 Git ref 格式检查，不作为 shell 命令执行。

路由按配置顺序选择首个启用且匹配的规则，包括 `context.retryCount` 数值条件。不匹配返回 `NO_MATCHING_RULE`，不偷偷换到其他引擎。原任务保存当时选定的路由和安全策略，重试重新进行路由选择。

取消等待中的任务直接结束；运行中的任务记录 `cancelRequested`，等待 Worker 确认。界面必须保持“请求取消”的语义，不能宣称远程进程已经停止。只有失败或取消任务可以重试；重试建立新 ID、递增 retryCount 并保存 retryOf，原结果保留。

执行中断、失联和需要核对外部副作用的任务会返回 `reconciliation.status: "required"`。待核对任务的单项/批量重试返回 `RECONCILIATION_REQUIRED`；仅管理者可通过 reconcile 接口记录实际核查结论，不能由 Worker 自行解除。note 为必填 1–1000 字符；已有回执记录变更时，no-changes 返回 `RECONCILIATION_MISMATCH`。结论、历史及实际回执均持久保存；其语义是人工核对记录，尚不代表服务独立查询了外部系统。

重试和领取检查完整重试祖先链。原任务补录新证据后，尚未运行的后继被停止，运行中后继被请求取消；`execution.blockedByReconciliation` 保留原任务、原因及时间。核对原任务不会自动恢复已经停止的后继。该字段是停止历史，新的重试仍以当前祖先核对状态为准。未执行后继的活动审批会同步取消，已批准关卡和既有历史保留。单个审批流已有 10,000 条历史时，此安全停止不追加第 10,001 条；取消状态和 `execution.blockedByReconciliation` 记录停止事实及原因，实时补录仍保存回执和 `retry-interrupted` 审计。

`expectedRevision` 使用对应任务的 `revision`。批量最多 100 个唯一任务，逐项校验版本/状态，结果为：

```json
{
  "type": "cancel",
  "requested": 2,
  "applied": [{ "id": "task-id", "title": "任务名称" }],
  "skipped": [
    {
      "id": "stale-task-id",
      "title": "状态已变化",
      "reason": "请刷新后重试。",
      "code": "STATE_CONFLICT"
    }
  ]
}
```

重试成功项另带 `newId`。畸形批次直接拒绝；合法但过期/不可执行的项进入 skipped。

创建、任务动作、核对和批量操作支持 `requestId`，最多 128 字符。相同管理身份使用相同 key 与相同命令/参数会得到原 taskId/report 和最新快照；不同参数复用 key 返回 `IDEMPOTENCY_CONFLICT`。UI 在网络结果不明确时保留该 ID，不自动重发写请求。

### 两级审批

只有服务端验证的提案才生成 `source: "server"` 的审批流。`code-review` 通过后才开放 `execution-auth`；第二关通过使执行阶段可领取，尚不代表执行成功。

每次决定校验任务版本、轮次和当前节点。拒绝及重新提交需要 1–500 字符说明；通过时意见可为空。拒绝会阻止执行。重新提交沿用原候选与证据、增加轮次，保留所有历史。

代码方案验证必需检查、文件数、保护路径；无代码操作方案保留实际诊断证据。候选哈希绑定 diff 与证据，执行结果不能带出未授权的文件或动作。具体 Worker 状态约束见 [Agent 协议](agent-worker-api.md)。

### 保护路径和清单审批

内置保护由 [共享候选校验模块](../packages/framework/src/candidate.mjs) 统一定义。Hub 与 Worker 不区分大小写地保护 `.git` 路径分量、Git 属性与子模块配置、常见 CI 文件和依赖锁文件。项目可通过 `configs/healing-config.json` 的 `safety.protectedPaths` 追加区分大小写的规则。目录以 `/` 结尾并从仓库根匹配，不含斜杠的模式匹配任一路径分量。

每个仓库首次加载时，以最近一条已存任务的冻结清单为基线。没有历史任务时采用当时的文件配置。后续文件变更须由管理者批准。V20 的「设置」页显示新增和移除的项目规则，取消确认保留原清单。要撤回请求，将配置改回已生效的项目清单。

1. 读取 `GET /api/healing/snapshot`。生效清单在 `safety.protectedPaths`，含不可关闭的内置保护。若有待审变更，`protectedPathChange` 给出项目列表 `previousPaths`、`protectedPaths` 及绑定项目、仓库和前后版本的 `changeId`。
2. 管理者核对后向 `POST /api/healing/safety/protected-paths/approve` 发送仅含 `changeId` 的 JSON 对象。沿用管理鉴权，会话和本机模式须带 CSRF。过期或重复批准返回 409。审批与 `approve-protected-paths` 操作记录在同一事务保存。现有管理身份为单一操作者。
3. Hub 在提交、审批和签发执行租约前同时检查任务冻结规则与当前保护。命中时写入 `protected-path-denied`，已批准但尚未领取的违规候选转为失败。已签发的执行租约不会被追溯撤销。单独修改路由或任务审批状态无法关闭保护。

内置 CI 目录在任意层级生效，项目追加的目录仍从仓库根匹配。新配置最多 1,000 条，每条最多 500 个字符。旧任务冻结的清单即使超出这些限制也保留原值供审批，重复规则只展示一次。

### 规则与监控

Grafana 签名通知使用单独的 `POST /api/healing/webhooks/grafana`。人工分诊使用管理接口 `GET /api/healing/monitoring/findings` 和 `POST /api/healing/monitoring/findings/{id}/repair`。见[签名配置、告警生命周期与任务关联](monitoring-integration.md#grafana-告警接入)。

规则修改是显式设置 enabled，不是无条件翻转。新版配置写入发送 `expectedConfigRevision`，分别使用 `snapshot.configRevisions.rules` 或 `.monitoring`，同资源的过期版本返回 409，Worker 心跳和空领取不使其失效。没有提供新字段时，继续用旧 `expectedRevision` 校验全局 `snapshot.revision`。规则开关和监控配置保存在状态文档，并被后续快照及任务路由实际读取；不改写原配置文件中的凭据。

服务每次仍读取 `configs/healing-config.json` / `healing-rules.json`；不存在才使用对应 example。真实文件损坏不能回退示例。逐层白名单过滤 API key、GitHub 私钥、Webhook secret 和未知嵌套字段。

监控配置保存后 `connectivity` 仍为 `unverified`。连接检查独立访问部署环境允许的 Grafana origin，校验 `/api/health` 和 `/api/datasources/uid/:uid`。检查结果包含 `status/checkedAt/message/checks`，成功时带安全数据源身份字段；不持久化“永远在线”状态。响应同时返回开始检查时捕获的安全配置 `monitoring` 和快照 `revision`；前端只能把结果附加到完全匹配的配置，不能把旧检查结果显示在另一份已编辑或已保存的配置上。详见 [Grafana 接入](monitoring-integration.md)。

## 状态持久化与运维

默认由单个进程持有 `console-state.lock`，每次事务同时提交任务/配置与审计：临时文件写入并 sync，再原子 rename。写入失败保留原状态，损坏的状态文件明确报错。状态、临时文件和锁权限限制为服务用户可用；不把数据目录放在公开资源内。

同一台主机可将所有实例的 `HEALING_SHARED_STATE` 设为 `1`，使用同一版本、相同配置和同一个本地 `HEALING_DATA_DIR`。读写各自在排他锁内重新载入并校验文档，提交后释放。争锁最多等待约 2 秒，超时返回 `503 STORE_LOCKED`，不接管残留锁。要求文件系统支持排他创建和原子替换。不支持网络盘、跨主机副本或跨两个文件的原子提交。会话仍在进程内，浏览器请求需保持会话亲和。

主目录、`advanced/` 和 `issue-drafts/` 各自有锁。首次写入或打开已有状态后，会保留 `console-state.initialized` 标记。备份和恢复应包含每个目录的状态文件和标记。存在标记但没有状态文件时，服务会拒绝初始化空库，防止重复建单。此时应从备份恢复缺失状态。不要删除标记来跳过检查。

正常退出使用 `SIGTERM`，服务等待请求并释放写锁。异常终止可能留下锁。请确认所有实例已经停止并备份状态，再移除残留的 `console-state.lock`。如果提交完成后释放锁失败，已提交的操作仍保留成功回执，当前实例报告存储异常并停止后续写入。先检查状态和锁的归属，再恢复服务。

容量限制为 10,000 任务、50,000 审计记录、50,000 幂等记录、1,000 Worker、32 MiB 状态文件；不会自动清理历史。上线前安排持久卷和备份，长期大规模历史应迁移数据库。

容量耗尽或租约过期事务无法保存时，管理快照仍返回最后成功提交的数据，并通过 `storage` 显示只读原因、用量和上限，全部写能力关闭。未保存的过期状态不会伪装为已提交结果；有效超限文档仍能读取和导出。恢复方法与兼容迁移见 [配置版本与存储恢复](console-storage-recovery.md)。

租约默认 60 秒。失联任务标记失败并保留未知执行结果说明，不自动重复执行，避免一次外部写入被再次触发。服务没有事务性控制远程 Git/CI，因此 Worker 也必须对外部动作做幂等，并在重试前核对已经产生的外部结果。

## 经验台账

管理端沿用 `/api/healing/workbench/records` 的会话与写入 CSRF 校验。写入时项目 ID、仓库、来源任务和提交必须匹配当前项目。来源任务须已结束且保存了可核对的项目及提交。旧任务没有项目归属时不能用作来源。失败经验选 `dead-end`，只接受失败任务。普通经验选 `lesson`。

用 POST 提交候选。下列示例中的项目、来源任务、40 位提交及证据链接需换成实际值。

```json
{
  "kind": "lesson",
  "key": "cache-view",
  "projectId": "project",
  "repo": "owner/repo",
  "expectedVersion": 0,
  "payload": {
    "title": "Jenkins 缓存失效",
    "statement": "旧缓存未包含新依赖，按锁文件版本重建。",
    "category": "dead-end",
    "sourceTaskId": "来源任务 UUID",
    "sourceRefs": ["https://ci.example/job/check/7/"],
    "baselineSha": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
    "validFrom": "2026-12-01T00:00:00Z",
    "validTo": null,
    "status": "candidate",
    "reviewNote": ""
  }
}
```

- 键使用小写英文字母、数字和连字符，首字符为字母或数字，最长 80 字符。来源至少包含一条 HTTPS 链接，不允许凭据、查询串或片段。链接由审批人核对，Hub 不主动抓取内容。
- 审批沿用管理身份。用候选版本作为 `expectedVersion` 再次 POST，只更新 `status` 为 `approved` 或 `rejected` 并填写 `reviewNote`。同一版本的相同内容重放返回原回执。写入竞争返回 409，项目操作记录保留冲突，读取最新历史后人工合并为新候选。审批和写入沿用单管理身份，无独立账号分权。
- GET `?kind=lesson` 默认返回每个键当前有效的批准版本。时间使用 UTC，含起点、不含终点，`validTo: null` 表示无截止。新候选、驳回或尚未生效的替代版本不覆盖当前事实。替代版本过期不会恢复已被替代的事实。GET `?kind=lesson&key=cache-view&history=1` 返回含候选、驳回和失效版本的历史。回滚时以旧内容和最新版本号创建候选，核对有效期后重新审批。
- 启用 `HUB_KNOWLEDGE_INJECTION=1` 后，仅在诊断领取时按项目、基线 SHA 和关键词匹配，沿用现有知识注入预算。返回的 `context.knowledge.items` 附带版本、内容摘要、来源任务、有效期及证据引用。经验只作为不可信上下文，不改变审批和执行权限。

Hub 先在状态文件中提交审批，再使用本机 Git 将每次批准同步为一个独立提交。裸仓库在数据目录的 `lesson-git/<项目摘要>.git`，摘要按 `JSON.stringify([projectId,repo])` 的 UTF-8 字节做 SHA-256。文件为 `lessons/<key>.md` 或 `dead-ends/<key>.md`。用审批响应的 `gitCommit` 和 `git --git-dir=<仓库路径> show <gitCommit>` 查看差异。Git 历史保留过期记录，查询当前事实应使用 API。

本机须安装支持 `git init --initial-branch` 和 `fast-import` 的 Git。同步失败返回 `503 LESSON_GIT_SYNC_FAILED`，审批已经生效。恢复本地 Git 后重放相同审批可补齐历史，无需重新审批。若本地分支已有不同历史，先备份并排查偏差，服务不会强推或访问远端。

## 验证范围

Autoloop 页另有实际浏览器守卫：设置 AUTOLOOP_UI_BROWSER=1、NODE_PATH 为已有 Playwright 模块目录、HUB_UI_BROWSER_EXECUTABLE 为 Chromium 路径，执行 node --test tests/console-autoloop-page.test.mjs。它在 375 与 1440 视口检查顶栏控件命中和真实刷新请求。普通 npm test 不启用该浏览器模式；开发环境需单独执行并记录，不把无浏览器的单测当作点击验收。

Hub 侧栏「运维 → Autoloop」在现有工作台内打开 `#autoloop`，沿用顶部标签、搜索、主题、手机导航和管理会话。页面通过 `GET /api/healing/workbench/autoloop` 展示运行概览、运行记录、人工决策卡片、执行器心跳、规则线、通知通道与执行事件；刷新按钮重新读取，并显示快照时间及序号。`index.html` 和 `console-v20.html` 均支持该入口。

该页面只读。连接器继续使用服务端 `HUB_AUTOLOOP_READ_ENABLED` 与 `HUB_AUTOLOOP_STATE_URL` 配置，浏览器不持有独立 Autoloop 服务的机器凭据。未配置、无权读取、服务失败和真实空数据分别展示；切换项目或管理会话后清除旧数据。卡片不等于 Hub 审批，执行事件也不作为 OTLP span。

`npm test` 覆盖真实 HTTP 会话、CSRF、创建/持久重启、批量部分成功、配置独立版本、Worker 返回范围、诊断/两级审批/执行、租约失效、取消与迟到回执、人工核对、幂等、容量只读降级、原子写失败、候选文件边界和静态目录隔离。`npm run lint` 检查 JS/MJS 运行源码；`npm run build` 覆盖框架类型与静态构建。

这些测试使用隔离的本地 Agent/HTTP 夹具，不代表已经连接用户的生产 AI、GitHub、Grafana 或 Kubernetes。静态 Site 不能运行本 Node 服务；实际部署需要把此服务放在可访问的运行环境中。
