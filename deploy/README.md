# Hub 独立测试交付

本分支 `gitops/hub-test` 只供隔离测试。禁止把运行时归档、测试清单或 Helm 注册资源合入产品主干。现有线上 Hub 的服务和数据不在本链路中。

- `deploy/jenkins/job.py` 输出可导入的 `healing-hub-verify` 定义。手动触发，禁止并发。构建在独立临时 Pod 中检出公开的 Hub main，运行仓库的 CI 命令。只有全通过才归档提交、目录树、校验和、行为演练与候选包。无部署凭据、仓库写入或自动发布步骤。
- `node deploy/package.mjs <完整源码提交> <新目录>` 从受信任 Git 对象中仅打包运行所需的前后端和示例配置，不携带环境文件、历史记录和 Worker 数据。测试环境使用固定摘要的 Node 22，启动前校验归档 SHA-256。
- 经审核的 `release/runtime.tgz` 和 `release/deploy.yaml` 放入本分支的 `deploy/test/`。用 `kubectl kustomize deploy/test` 离线检查结果只有该命名空间的 ConfigMap 和 Deployment。先核对候选 SHA、CI 和差异，再创建单独的 GitOps 提交。首次接入的候选来自已合并且主干检查通过的源提交，独立于后续 Jenkins 构建。
- Helm 引导包只允许在 argocd 命名空间注册名为 `healing-hub-test` 的独立 release。管理员审核后以 `--set-string revision=<完整 GitOps 提交>` 选择版本。Argo CD 固定到该提交，推送其他分支或更新 main 不会自动晋级。回退时选择上次验收通过的 GitOps 提交。
- AppProject 只接受所选清单源和 `healing-hub-test` 目的地。独立的网络隔离和资源配额由引导包管理。Hub 仅一副本、临时数据、仅回环监听，没有域名、宿主端口、对外服务、共享卷和服务账号令牌。重建会丢弃测试数据。
- 本链路仅测试。不要把业务凭据写入公共仓库。

## GitHub 拉取超时时使用只读快照

运行 `deploy/render-snapshot.sh <已验收的完整 GitOps SHA> <全新目录>`。脚本只读取该提交中的测试清单，在本地渲染 Kustomize，核对目标命名空间和归档摘要，生成可重复验证的 `chart.tgz` 并打印 SHA-256。需要本机 Git、kubectl 的本地渲染功能、Python 3 和 PyYAML。

将引导包与已核验的快照一起交给现役管理端。设置环境变量 `CHART_ARCHIVE` 为该包绝对路径、`CHART_DIGEST` 为校验值。Helm 参数指定 `revision` 为完整 GitOps SHA、`snapshot` 为其前 12 位、`chartDigest` 为校验值，全部使用 `--set-string`。指定 `--post-renderer` 为 `deploy/bootstrap/snapshot.sh` 的绝对路径。先演练并核对对象清单，再升级同名测试 release。

该模式只允许 Argo CD 的仓库服务读取集群内固定版本的 Helm 索引和归档。额外的静态服务仅使用内网 ClusterIP 和一个限额 Pod。清单源不可写。应用版本中的 GitOps SHA 与 Deployment 注释内的 Hub 源码 SHA 分别用于定位清单与运行版本。更换候选需重新验收、生成快照并显式更新测试 release。
