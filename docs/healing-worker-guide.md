# Jenkins 修复 Worker 运行指南

第二阶段提供一个可启动的独立 Worker：读取 Hub 中经过验证的 Jenkins 失败来源，在隔离 Git 工作区复现、生成并检查候选，经过两级审批后发布同仓库 Draft PR。Hub 通过独立读取凭据核验 PR 和 CI。支持范围是单仓库、单普通分支 Jenkins Git-plugin job、`ci-failure → create-pr`。

## 1. 准备运行条件

- Linux、Node.js 20.3+、Git、Docker，以及预先拉取的可信检查镜像。镜像使用完整 `name@sha256:...`；示例中的全零 digest 必须替换。
- 一个由部署者同步的本地可信 Git 仓库或 mirror，包含失败构建的精确提交。Worker 从该路径建立独立 checkout，不从任务携带的 URL 获取代码。
- 一个 OpenAI 兼容 Chat Completions HTTP 服务，支持 `response_format: {type: "json_object"}`。配置 endpoint 为完整聊天路径。
- Jenkins 构建读取凭据、Worker 访问 Hub 的独立令牌、GitHub 发布凭据和 Hub 独立核验的读取凭据。通过环境注入，配置文件只记录环境变量名。

Worker Git/检查进程使用受限环境，外部 Git 和 Docker 可执行文件需位于 `/usr/local/bin:/usr/bin:/bin`。凭据只用于相应 HTTP 客户端；检查容器不挂载 Worker 数据目录或凭据。

## 2. 配置 Hub 来源与路由

复制 `configs/healing-integrations.example.json` 为 `configs/healing-integrations.json`，编辑两个配置块。此文件缺失时集成禁用；配置完成只证明可用配置已加载，连通性以实际请求为准。

| 字段                          | 要求                                                                        |
| ----------------------------- | --------------------------------------------------------------------------- |
| `jenkins.enabled`             | 配置确认后显式设为 `true`                                                   |
| `sourceId` / `generation`     | 来源身份和配置代次；来源重建或构建编号语义改变时使用新代次                  |
| `baseUrl`                     | 固定 Jenkins 根地址；默认 HTTPS，私网 HTTP 需显式 `allowHttp:true`          |
| `jobSegments`                 | job 路径分段，例如 `["team","main-tests"]` 对应 `/job/team/job/main-tests/` |
| `repo` / `branch`             | 必须与 `healing-config.json` 的项目一致，也与 Worker 配置一致               |
| `scmBranch`                   | Git plugin 的精确分支键，例如 `origin/main`                                 |
| `scmRemoteUrls`               | SCM remote URL 别名白名单，必须与实际 BuildData 相符                        |
| `usernameEnv` / `tokenEnv`    | Jenkins 读取凭据的环境变量名；需要认证时成对配置                            |
| `githubVerification.enabled`  | 显式启用独立读取核验                                                        |
| `githubVerification.tokenEnv` | Hub 独立只读 GitHub 凭据的环境变量名                                        |
| `requiredStatusContexts`      | 至少一个精确 Commit Status context，例如 `ci/jenkins/tests`                 |
| `trustedStatusCreators`       | 可信状态发布者的精确 login，GitHub App bot 包含 `[bot]` 后缀                |

Jenkins 构建必须已经结束且失败。适配器要求唯一 Git BuildData、当前 buildNumber、单一指定分支，以及一致的 revision/marked/lastBuiltRevision SHA。多 SCM、历史分支条目、合成 merge、缺少精确来源的 job 会被拒绝；不会猜测当前分支 tip。当前不采集 console 日志。

在 `healing-rules.json` 中添加 `configs/healing-rules.worker.example.json` 中的专用 `ci-failure → create-pr` 规则，并放在会匹配同一任务的普通 retry 规则之前。保留现有其他规则，核对工作台当前启用的规则；不要把原 retry 动作直接视为代码写入授权。

`healing-config.json` 的 `safety.requiredChecks` 必须与 Worker `checks.commands` 的键完全对应。除内置 Git、CI 和锁文件保护外，请追加项目专用 CI 定义、测试断言及禁止模型修改的文件。[清单变更需要管理者审批](console-api.md#保护路径和清单审批)。已有任务继续遵守创建时的规则，并在提交、审批和领取执行租约时叠加当前保护。重试继承来源仓库、分支和核验 policy。更改核验 policy 后需导入新的来源任务。

### 自动修复前的故障分诊

先更新 Worker，再更新 Hub。Jenkins 任务仅向声明 `triageVersion: 1` 和候选版本 2 的 Worker 签发诊断或执行租约。旧版已在运行的工作应先停止或等其完成。缺少分诊记录的旧候选无法继续通过审批或领取执行租约，请拒绝或取消后重试。历史记录仍可查看。

Hub 先核对 Jenkins 构建与 Git 来源，再去重。新导入任务和重试任务的 `findings` 记录规则编号、故障类型、证据、置信度和可修复性。旧版尚未领取的任务在首次诊断前补分诊。手动任务不能通过请求体伪造 Jenkins 来源或结论。

| 规则 | 处理 |
| --- | --- |
| `jenkins.unverified-source.v1` | 来源不唯一或缺少可信提交，返回原来的 422，记录人工核对原因，不建修复任务。 |
| `jenkins.no-checks.v1` | 没有可用的复现检查，任务直接转为失败，修正配置后由管理者重试。 |
| `jenkins.verified-failure.v1` | 确认指定提交的构建失败，允许领取诊断。此时仍无法判断是否为代码缺陷。 |
| `worker.baseline-reproduced.v1` | 至少一个基线检查退出码在 1–124，且没有执行异常。模型只接收失败检查、结构化结论及允许的上下文，返回摘要和候选修改。 |
| `worker.baseline-execution-error.v1` | 已核验的基线进程以 125–255 退出或容器报告 OOM 时，按执行异常转人工，优先于其他检查失败。保留 Docker 启动失败、清理未确认和全部检查通过的原有处理。 |
| `worker.invalid-triage-input.v1` | Worker 发现输入证据与任务不一致，在检出代码前停止并转人工。 |
| `jenkins.unverified-baseline.v1` | 旧候选缺少分诊记录或可复现的检查结果，停止签发执行租约。 |

在操作记录中用任务 ID 查 `repair-triage` 和 `ruleId`。成功提交的候选在任务轨迹中保留复现规则，检查名和退出码在 `evidence.beforeState.summary`。模型无权回传分诊结论。低置信度事件在模型请求前停止。此流程适用于已接入的 Jenkins 自动修复链路，未增加告警接收端或计费服务。

## 3. 配置 Worker 与检查镜像

复制 `configs/healing-worker.example.json` 为 `configs/healing-worker.json`。关键关系如下：

| 字段                             | 用途                                                                      |
| -------------------------------- | ------------------------------------------------------------------------- |
| `hub.url`                        | Hub origin，例如 `http://127.0.0.1:8787`；客户端自行追加 `/api/healing`   |
| `workerId` / `engineId`          | 稳定 Worker 身份与 Hub 路由引擎，默认引擎 `fast`                          |
| `dataDir`                        | 私有持久目录，保存候选、ACK、发布意图和回执 outbox                        |
| `repository.fullName` / `branch` | 必须与 Hub 来源和任务完全一致                                             |
| `repository.localPath`           | 含精确失败 SHA 的可信本地仓库/mirror                                      |
| `model.endpoint` / `model`       | 完整 Chat Completions URL 与部署模型名                                    |
| `model.contextPaths`             | 显式上下文文件，最多 20 个，总计不超过 128 KiB                            |
| `checks.image`                   | 已准备的可信镜像 digest，Worker 不自动拉取                                |
| `checks.commands`                | 可信检查名到 argv 数组的映射，例如 `"npm run test": ["npm","run","test"]` |
| `publish.enabled`                | 默认 `false`，只诊断；设为 `true` 才领取已批准执行阶段                    |

配置中的相对路径以配置文件所在目录解析。Hub 和 Worker 示例端口默认为 `8787`，部署到其他端口时同步调整 `hub.url`。同一 `dataDir` 仅允许一个 Worker 进程；重启保持相同 workerId、engineId、repo、branch，以及 Hub Worker 凭据身份。数据目录权限 `0700`，journal 文件 `0600`。

检查命令来自部署者的 argv 注册表，模型只能返回结构化文件替换，不能提供 shell 命令、工具调用或检查通过声明。Docker 使用无网络、只读根文件系统、降权能力、CPU/内存/PID 限额和临时目录；`.git` 只读。检查前后比较 Git 元数据与全部 checkout 文件，**任何修改都拒绝，包括依赖安装、覆盖率文件和测试报告**。应在镜像内准备依赖，将缓存/临时输出安排在容器 `/tmp`，使 checkout 保持只读行为。

工作区快照上限为 50,000 个条目、256 MiB，候选 patch 不超过 512 KiB，并继续服从 Hub 的文件、行数和 1 MiB 请求限制。首版支持 UTF-8 普通文件，不支持 symlink、submodule、二进制修改、rename 或模式改变。

上下文和候选修改共用不可关闭的敏感路径拦截，按路径分段、不区分大小写匹配：`.env`/`.env.*`/`*.env`/`*.env.*`；`credential(s)`、`secret(s)` 及其带扩展名形式；`.aws/.ssh/.azure/.kube/.gnupg/.docker`、`.config/gcloud`；`.npmrc/.pypirc/.netrc/_netrc/.git-credentials/.boto`；常用 `id_rsa/id_dsa/id_ecdsa/id_ed25519` 前缀；`.pem/.key/.p12/.pfx/.jks/.keystore/.kdbx` 后缀；`service-account` 或 `service_account` JSON。示例/模板文件和公钥若匹配也会拒绝。该策略按路径识别，并非通用内容密钥扫描；部署者仍应在 `safety.protectedPaths` 中补齐项目专属敏感路径。

候选还校验待发布文件的原始字节与暂存 Git blob 完全一致。若仓库的 CRLF、`working-tree-encoding` 等属性造成被检查的字节与批准的 tree 不同，会明确拒绝该候选；不会静默转换发布内容。普通 UTF-8 BOM、无末尾换行和既有 executable 位会保留。

候选摘要及证据文本在保存 artifact 和首次提交前使用 Hub/Worker 共享规则规范化，首尾空白不再造成 ACK hash 失配。文件路径是精确身份：合法内部空格和 Unicode 保持原样；新候选拒绝首尾空白、控制字符、冒号、反斜杠、路径逃逸、大小写变体 `.git` 和超过 500 字符的路径，不会静默改名。

每次检查按「持久保存工作区与容器创建意图 → `docker create` → 保存完整容器 ID → `docker start --attach`」启动。新容器使用 `--restart=no`，保留执行元数据直到核验检查确实运行并退出，然后显式清理，不使用 `--rm` 自动删除该证据。恢复清理也支持容器已经不存在的情况。容器带有唯一运行标识和所有者 label，journal 保存相同身份；删除目标始终是经核验的完整容器 ID。

### 审批 Jenkins 修复范围

先升级 Hub 和 Worker，等现有 Jenkins 租约结束。未接入策略的项目沿用本机固定仓库、分支、命令注册表和受保护路径。首次提交策略会立即暂停该项目的修复领取，驳回首份提议也不会恢复旧模式。已接入的项目只给能核验策略的 Jenkins Worker 发放代码修复租约。

1. 在受信任机器上核对镜像摘要及完整参数，运行 `npm run worker -- --config configs/healing-worker.json --check-config`。输出的 `repairCommands` 包含检查标识与摘要，另有依赖准备步骤的 `prepareDigest`。摘要按 UTF-8 编码的 `JSON.stringify([image, argv])` 计算 SHA-256。无准备步骤时填 `null`。检查标识会显示在 Hub 中，禁止在标识中写密钥。
2. 管理员调用 `GET /api/healing/repair-policy` 查看当前项目的 `active` 和 `pending`。使用管理令牌或携带 CSRF 的管理会话向 `POST /api/healing/repair-policy/propose` 提交下列字段。示例摘要需替换为本机核对过的值，涵盖所有必需检查。

```json
{
  "projectId": "cart",
  "repo": "owner/cart",
  "branch": "main",
  "expectedRevision": 0,
  "checks": [{ "id": "unit", "digest": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" }],
  "prepareDigest": null,
  "writePaths": ["src/cart/", "tests/cart.test.mjs"],
  "allowPublish": false,
  "reason": "仅诊断购物车模块"
}
```

3. 核对返回的 `{id, policy}`。向 `POST /api/healing/repair-policy/decision` 提交 `{projectId, repo, id, decision, reason}`，其中 `decision` 取 `approve` 或 `reject`。只审批原提议，变更权限必须重新提议。管理员身份沿用现有控制台鉴权，同一管理员可以提议和审批。
4. 首次版本从 1 开始，后续按生效版本填写 `expectedRevision`。有旧版本时，待审期间仍用旧版，审批切换要求无活动 Jenkins 租约。分支变更后须批准新分支策略。已生成的候选不能跨版本执行，请重新诊断。

`writePaths` 只匹配精确文件或以斜杠结尾的目录下的文件，空数组禁止修改。受保护路径和数量限制仍生效。默认 `publish.enabled` 为 `false`，可在隔离副本中验证候选，禁止写入远端。发布还要求策略 `allowPublish: true`、代码审查及执行授权全部通过。策略拒绝记录在 `repair-action-denied`，错误码为 `REPAIR_SCOPE_DENIED`。命令摘要不能证明脚本内容可信，仍需维护受信任的镜像和检查入口。

受管项目只支持来源已核实的 Jenkins `create-pr` 代码修复。手动 `auto-commit` 等缺少可信来源的代码修改，在匹配的执行器领取时会被标为失败并记录拒绝；只读任务仍可按路由执行。接入前请先检查原有自动提交路由。单个检查标识最多 300 个字符，提交的通过项和运行项须与必检项顺序及内容一致。

### 模型输入预算

在 Worker 的 `model.contextBudget` 中设置 `maxInputTokens`（1,024–196,608，默认 196,608）和 `maxMessages`（2–1,024，默认 64）。省略任一字段会使用该字段的默认值。先更新 Hub，再使用启用预算的 Worker。

Worker 以最终请求体的 UTF-8 字节数保守估算输入 token。实际模型分词和账单用量以网关回报为准。消息阈值计算打包前的系统指令、任务和每项基线检查记录，打包后发送系统和用户两条消息。此协议每次诊断只有一次模型请求。

任一指标达到上限的 90%，或单个失败输出流超过 8192 个 UTF-8 字节时，Worker 先计量未裁剪的请求并记录触发原因，再对检查日志做一次本地摘要。摘要保留首尾，优先选取含文件位置的诊断，跳过通过的用例和零错误统计。源码路径推断单独使用有界摘录，不改写计量输入。任务、检查名和退出码、源码上下文、已有分诊与知识字段保持原样。短日志无需裁剪时请求大小可能不变。指定源码依旧受 128 KiB 读取限制。模型请求的 192 KiB 硬上限不变。

在操作记录按任务查 `context-budget-started` 和 `context-budget-compacted` 或 `context-budget-blocked`。每个 started 代表一次压缩尝试。记录仅含计量、限额、文件和失败检查数量。超限返回 `CONTEXT_BUDGET_EXCEEDED`，记录未获确认返回 `CONTEXT_BUDGET_AUDIT_FAILED`，均停止且不自动重试。排查时先检查 Hub 协议与租约，再缩小文件范围或检查输出。预算记录供成本统计使用，不代表已发生计费。

## 4. 启动与操作

在环境中提供配置引用的令牌后执行：

```bash
npm run worker -- --config configs/healing-worker.json --check-config
npm run worker -- --config configs/healing-worker.json --once
# 持续轮询：
npm run worker -- --config configs/healing-worker.json
```

`--check-config` 返回经过白名单处理的配置状态，明确 `remoteConnectivityChecked:false`；它不会检查 Docker 镜像、真实仓库 SHA 或远端权限。`--once` 执行一次领取/恢复周期；连续模式默认每 5 秒轮询，每 15 秒续租。

操作顺序：

1. 在「全部任务 → 导入 CI」输入构建编号。来源由服务配置提供，界面不能任意输入 URL。重复导入返回已有原始任务；已完成的非失败构建显示忽略原因。
2. Worker 读取远端基线，按失败 SHA 建立隔离 checkout，先运行基线检查。未复现失败就停止。复现后请求模型，运行候选全部必需检查，提交 v2 候选。
3. 在任务详情查看来源、diff、检查证据和候选 hash。依次通过「代码审阅」「执行授权」。审批前不会发布；`publish.enabled:false` 时审批后也不会领取执行阶段。
4. 部署者确认发布配置后启用 `publish.enabled:true` 并重启 Worker。Worker 重放保存的 patch、重跑检查、核对候选 hash/tree 和当前基线。候选损坏或基线移动即停止，不重新生成/rebase。
5. 发布到确定性 `heal/<task UUID>` 分支，创建带任务/候选身份的同仓库 Draft PR，记录实际 commit/PR/files。没有自动 merge、force push 或部署。
6. 点击详情「核验 PR / CI」。Hub 独立读取 PR 身份、修复 commit 唯一父节点与 tree、完整文件分页、所需 Commit Status 的最新状态及可信 creator，最后再读 PR 检查漂移。

「PR 已创建」与「CI 核验通过」分别展示。CI 尚未产生是 pending，失败是 failed，目标/身份不符是 mismatch，读取异常是 error，后续回执使证据失效是 stale。核验不会改写 Worker 结果，也不会自动解除「待核对」。第一版只读 Commit Status API，不将任意 Check Run 当作所需 context。

## 5. 中断恢复与故障处理

| 情形                         | 行为与处理                                                                      |
| ---------------------------- | ------------------------------------------------------------------------------- |
| 提案/结果响应丢失            | journal 保留完全相同的请求，重启先幂等重放；不会重新生成候选                    |
| 提案在取消期间返回明确拒绝   | 保存取消回执并确认停止；响应不明确时保留原请求，重放确认后再决定终态            |
| PR 创建响应不明确            | 根据确定性分支、任务标记、parent/tree/head 查询已有事实；不盲目再次 POST        |
| 执行中进程中断               | 重启只读恢复既有发布事实，补录失败/中断回执，进入人工核对；旧租约不授权继续写入 |
| 取消或续租失败               | 中止模型/检查，等待清理后回传停止事实；已经发生的外部产物仍保留                 |
| 基线移动                     | `BASE_MOVED`，停止发布，导入新失败来源或核对后按业务决定重试                    |
| 检查不可启动/失败/改写工作区 | 停止并报告失败；确认 Docker、镜像、注册命令和只读检查行为                       |
| 保存候选缺失或被改动         | 停止发布，恢复正确私有数据或人工处理；不会生成另一候选套用旧审批                |
| 外部结果不确定               | `PUBLICATION_UNCERTAIN`，禁止自动重试，由管理者核对实际分支/PR/CI               |
| journal/身份/锁异常          | 进程停止；先确认没有另一个存活 Worker，保留数据并人工检查，再恢复               |

### 容器清理与异常重启

`docker rm` 返回成功或已经尝试清理，都不等于证明任务已停止。Worker 使用有界 Docker 全状态查询核验身份与清理结果；只有确认原容器 ID 不存在后才清除资源记录、删除工作区、发送终止回执。停止状态本身不作为最终证明，避免延迟的旧启动请求重新启动同一个容器。

若 daemon 不可用、查询失败/超时、容器仍存在或归属不符，journal 保持 `cleanup-pending` 和资源身份。此时不发送 complete/cancelled，不删除可能仍挂载的工作区，也不领取新任务。Docker 恢复后，下一次轮询或 `--once` 先恢复清理，再补录原租约的失败/取消事实；不会恢复旧检查、重新调用模型或继续旧租约发布。已存在的 outbox 也必须先通过资源清理门禁。

升级前遗留的 `claimed` / `executing` 记录若没有 `resourceVersion:1` 及可恢复资源身份，会保持 `cleanup-pending`，标记 `LEGACY_RESOURCE_IDENTITY_MISSING`。旧版本随机容器名没有持久保存，无法自动证明其归属；不得靠容器名前缀批量删除或直接重置 journal。先停止该 Worker，由部署者保留并核对原 journal、Docker 容器与挂载、Hub 租约及已有远端产物，确认旧工作确已停止并完成必要核对后再安排迁移。不得用改写旧租约或旧候选来恢复执行。

### 已接受但未确认的历史提案

历史 `proposal-pending` 若仅摘要/证据首尾空白不同，Worker 先验证保存的 body 与 artifact 对应同一规范候选，保留原 `submissionId` 和请求 body，按原请求重放，严格验证 Hub ACK hash/manifest 后保存规范 artifact。改写已发送的 body 会破坏 Hub 的幂等指纹，不能用于修复。

历史路径不规范或保存的 body/artifact 不一致时，记录进入 `candidate-blocked`（`CANDIDATE_RECONCILIATION_REQUIRED`），不会重放、重新生成、确认另一份候选或继续领取。保留记录，在 Hub 核对原提案/审批/外部结果后由部署者处理，不通过放宽 hash 校验绕过。

不要删除 journal 来跳过候选、审批或外部结果核对。远端 GitHub 与本地文件不构成分布式事务；提案被明确拒绝时会转为失败或取消回执；仍无法确认的提案请求、无法获得确认的终态回执会阻塞后续领取，需要保留记录人工排查。每个 Worker 独占自己的 journal。Hub 支持[同机多进程共享状态](console-api.md#状态持久化与运维)，跨主机高可用与队列归档仍属后续工作。

## 验收范围

开发联调详见 [第二阶段验收记录](design/console-v13-worker.md) 和 [候选及资源恢复修复记录](design/worker-recovery-fixes-2026-11-11.md)。生产首次运行还需对真实 Jenkins BuildData、精确失败 SHA、可信镜像、模型响应格式、两个审批节点、PR 写权限和 CI context/creator 做一次受控闭环。开发测试夹具不能代替这次验收。
