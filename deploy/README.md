# Hub 独立测试交付

本分支 `gitops/hub-test` 只供隔离测试。禁止把运行时归档、测试清单或 Helm 注册资源合入产品主干。现有线上 Hub 的服务和数据不在本链路中。

- `deploy/jenkins/job.py` 输出可导入的 `healing-hub-verify` 定义。手动触发，禁止并发。构建在独立临时 Pod 中检出公开的 Hub main，运行仓库的 CI 命令。只有全通过才归档提交、目录树、校验和、行为演练与候选包。无部署凭据、仓库写入或自动发布步骤。
- `node deploy/package.mjs <完整源码提交> <新目录>` 从受信任 Git 对象中仅打包运行所需的前后端和示例配置，不携带环境文件、历史记录和 Worker 数据。测试环境使用固定摘要的 Node 22，启动前校验归档 SHA-256。
- 经审核的 `release/runtime.tgz` 和 `release/deploy.yaml` 放入本分支的 `deploy/test/`。用 `kubectl kustomize deploy/test` 离线检查结果只有该命名空间的 ConfigMap 和 Deployment。先核对候选 SHA、CI 和差异，再创建单独的 GitOps 提交。首次接入的候选来自已合并且主干检查通过的源提交，独立于后续 Jenkins 构建。
- Helm 引导包只允许在 argocd 命名空间注册名为 `healing-hub-test` 的独立 release。管理员审核后以 `--set-string revision=<完整 GitOps 提交>` 选择版本。Argo CD 固定到该提交，推送其他分支或更新 main 不会自动晋级。回退时选择上次验收通过的 GitOps 提交。
- AppProject 只接受本仓库和 `healing-hub-test` 目的地。独立的网络隔离和资源配额由引导包管理。仅一副本、临时数据、仅回环监听，没有域名、宿主端口、对外服务、共享卷和服务账号令牌。重建会丢弃测试数据。
- 本链路仅测试。不要把业务凭据写入公共仓库。
