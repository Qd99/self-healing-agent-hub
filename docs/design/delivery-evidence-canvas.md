# 交付证据画布 · #119

[需求 #98](https://github.com/Qd99/self-healing-agent-hub/issues/98) 要求在交付页查看 PR、CI 和部署状态。[交付工作台设计](../superpowers/specs/2026-12-26-delivery-workbench-v2-design.md) 定义了项目隔离和六阶段证据。[依赖 #115](https://github.com/Qd99/self-healing-agent-hub/pull/115) 提供有界的 Jenkins 阶段日志读取。本票从其提交 `ad80138` 上的红测 `09c5fc3` 开始，沿用已有 Argo 环境测试的断言。

| 入口 | 保留能力 | 增量 |
| --- | --- | --- |
| `/#delivery`、`/console-v20.html#delivery` | PR/CI 门禁清单、任务、审批、晋级与回滚确认框、四列核验和 Jenkins 入口 | 候选、构建、环境的只读证据画布 |
| `/v20/#delivery` | 项目隔离、搜索/精确 PR 与 CI 联合筛选、清空、六阶段展开、任务跳转 | 共用画布和证据详情 |

## 读侧接入

登录管理控制台，打开交付页并选择“读取证据”。查询 `GET /api/healing/workbench/delivery-environment` 时须提供当前会话的 `projectId` 和 `repo`。目录返回已绑定环境名。带 `environment` 时，Hub 从固定 Argo CD 源读取该环境的应用。目录为空、应用 404、上游鉴权失败和身份不符分别报告。切项目、退出或离开交付页会丢弃待返回的观测。

| 服务端配置 | 意义 |
| --- | --- |
| `HUB_ARGOCD_ORIGIN` | Argo CD API 的 HTTPS origin。隔离测试可使用回环 HTTP |
| `HUB_ARGOCD_READ_TOKEN_FILE` 或 `HUB_ARGOCD_READ_TOKEN` | 指定应用的只读 bearer，文件配置优先 |
| `HUB_ARGOCD_BINDINGS` | JSON 数组。每个元素绑定 `projectId`、`repo`、`environment`、`application`、`applicationNamespace`、`argoProject`、`sourceRepo`、`destinationNamespace`，并在 `destinationName`、`destinationServer` 中选一个 |
| 绑定中的 `receiptFile`（可选） | 受信发布系统以只读卷提供的单个回执文件绝对路径。生产者负责原子替换及写权限隔离，Hub 仅读取。浏览器无法指定文件路径 |

桌面和 375px 卡片均提供 Run、PR 和 CI 的本地详情入口。每个详情标出所读对象、关联依据及状态；缺少对应来源时保留缺项。

Hub 使用 `GET /api/v1/applications/{application}`，固定 `appNamespace` 与 `project`。匹配源仓、应用、控制器命名空间和目标后，仅投影目标命名空间资源和同源历史。多源应用需要独立版本映射，当前保守处理。回滚草稿只展示历史修订，真实同步、晋级和回滚需要独立的授权执行接口。

## 证据身份

- GitHub CI 继续按任务 repo、PR、完整 head/base/tree、proposal ID、内容摘要、策略摘要及已有四项检查核验。
- Jenkins 限当前项目已配置的 job。构建身份包含来源指纹、构建号和起始毫秒时间。SCM 回执用于比对候选提交，日志另绑定阶段 ID。归档名与 BUNDLE_SHA 构建输入分别显示。
- Argo 显示服务端读取时间、对账时间和完整修订。候选所属仓、完整修订、对账新鲜度、Synced 和 Healthy 分项判断。同仓直接比对候选与应用修订。不同 GitOps 仓须另有受信制品和激活回执，将同一构建的候选和 digest 映射到所读应用修订。无此映射时仅显示环境观测。上游缺少本次源/目标比对时仅显示原始状态。进行中的部署、较新的同 SHA 部署或重建的应用实例都会使此前的激活回执失效。新鲜度窗口为 5 分钟，长期开页的采样按已过时长自动过期。
- 可选回执文件 v1 顶层包含 `schemaVersion: 1`、绑定的全部项目/应用/源/目标字段、`artifact`、`activation`。两条记录可分别为空。制品回执关联 repo、PR、head/base/tree、构建来源指纹、编号、时间、`sha256:<64 hex>` 产出摘要及产出时间。激活回执关联 repo、head、Argo 修订、相同构建身份和制品摘要，并要求 `result: "activated"` 和激活时间。各项与当前采样一致时才展示对应结论。
- 真实 Jenkins/Argo 凭据、发布者回执、同步/回滚写接口和发布审批由环境所有者管理。仓库只包含合成验收样本。

## 验收

原 `tests/delivery-environment.test.mjs` 的两个 404 是服务端红测。项目隔离、上游失败、旧修订 Healthy、构建/制品/激活失配、旧请求迟到及原交付页能力纳入回归。用临时 Hub、独立合成上游和 Chromium 从实际入口登录，覆盖桌面和 375px、长标识、详情、日志及禁用的写操作。定版 HTML 的桌面与 375px 同页截图、真实只读连接和正式发布验收由 Air 对照实际候选。
