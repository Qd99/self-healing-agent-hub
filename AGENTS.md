# 工程规则

本文件是 `self-healing-agent-hub` 的工程规则入口，适用于在本仓库工作的 Bot 与人工贡献者。内嵌平台 `apps/agent-autoloop/` 另有独立工具链与 [AGENTS.md](apps/agent-autoloop/AGENTS.md)；改该目录时同时遵守其约定。

分层、导入与控制台边界由 `npm run lint` 执行，细则见 [`eslint.config.mjs`](eslint.config.mjs)、[`scripts/eslint/console-boundaries.mjs`](scripts/eslint/console-boundaries.mjs)、[`scripts/eslint/repo-boundaries.mjs`](scripts/eslint/repo-boundaries.mjs)。浏览器契约由 `node scripts/generate-contract.mjs --check` 核对。本文只写这些检查覆盖不到的判断与流程。

## 全员通用铁律

- **动手前先读透并复述。** 用自己的话写出目标、范围、非目标，以及任务未写明但必须保住的不变量（真实数据、审批门禁、租约、幂等、只读降级、容量拒绝写入）。复述与原文冲突时先停，问清再改。
- **实证验收（Prove It Works）。** 完成以真实产物为准：跑起来的功能、读到的实际值、可复查的 diff 与命令输出。编译通过、文件时间戳、缓存截图、口头「已完成」都不算验收。交付末尾附上关键权衡依据与验证结果（命令、环境、观察到的行为）。
- **环境加固左移（Shift Left）。** 同类错误出现 ≥ 2 次，把约束前移到架构、类型、Lint 或测试；删掉对应的重复文字。判断类约束才留在本文。
- **真实数据底线。** 需求、Issue、标签或回执标为 `accepted` 只表示被接收或进入下一状态，不等于功能已实现、已合入或已在真实环境验收。默认 live 路径只展示服务端真实状态；非显式 `?demo=1` / `npm run build:demo` 严禁注入、回填或展示造假数据。
- **严禁写入密钥与口令。** 令牌、私钥、会话、管理口令不得进入源码、文档、测试夹具、日志、截图或提交。凭据只从部署环境注入；示例配置保持占位符。

## 需求与产品规则（Product / Requirements）

- 用 `/reframe` 把口语需求改写成精准的工程与 UX 术语（空态、等待态、只读降级、版本冲突、租约、幂等），再用 `/sharpen` 做深当前切片，不把范围做大。
- 每项需求必须定义：真实空态、等待态、只读降级态、错误态，以及客观的外部验收判据（可观察的页面/API 行为，而不是「代码已写」）。
- 高不确定性先做低成本、可跑的 Demo，用同一真实服务路径横比后再拍板。Demo 数据必须可辨认，且不得写入真实状态文件。

## 开发规则（Development）

- **Redesign from First Principles：** 接入变更时按「该需求从第一天就存在」重做受影响设计，把改动传播到类型、契约、文档与调用方。
- **Foundational Thinking：** 先定数据结构与状态机，再写流程与界面。共享状态先问并发下另一执行者改同一份数据会怎样。
- **Outcome-Oriented Execution：** 迁移以可验证的终态为准。同一波次迁完即删除旧过渡层、兼容开关与双写；计划内的中间破坏须可回退，完成时做完整静态与运行验证。
- 先拿 1 个最小纵向切片跑通「真实 API + UI + 自动化测试 + 截图对比」闭环，再并行铺开其余表面。
- UI 复刻必须启动真实服务，对亮色/暗色 × 桌面/窄屏做截图并排比对。禁止用固定高度、隐藏关键控件或假数据凑视觉效果。
- 严守 ESLint 边界：控制台分层走 `architecture/boundaries`（`console-boundaries`），仓库分层走 `repo-architecture/boundaries`（`repo-boundaries`）。新增 Hub/Worker 生产模块须在 `repo-boundaries.mjs` 登记层级。越界由 lint 失败，不要在文档里复述层表。

## 测试规则（Testing / QA）

- 既有测试是行为规格，只读。禁止为迁就实现而删除、放宽或改写既有断言。禁止 `vacuously true` 空真测试（无断言、恒真条件、未执行到被测路径却标通过）。
- 测外部可观察行为（HTTP 状态与响应体、持久状态、页面可见结果、审计记录），不测内部实现细节。
- 新修 Bug 或新增检查：先在真实失败场景复现红灯，再改到绿灯，并沉淀为回归测试或属性测试。
- 性能与容量数字须给出基线、真实配置、多轮复现与错误率核查。单次耗时、夹具吞吐或「感觉更快」不能当结论。容量上限以服务端明确拒绝为准，见 README 与 [存储恢复文档](docs/console-storage-recovery.md)。

## 运维与发布规则（Operations / Release）

- 先升级读取方，再发布写入方；保留可回退的上一版本基线（提交、制品摘要、配置与状态备份）。
- 诚实报告外部依赖与物理上限（Jenkins、GitHub、Grafana、Docker、Argo CD、凭据、镜像 digest、磁盘与容量）。本地端到端可用夹具替代外部响应；离线夹具、合成样本与 `--self-test` 不能冒充真实集群或生产验收。
- 生产发布（如 `healing-hub-release`）与 Argo CD 生产同步是单向门。须用户当次明示后才执行；合并 `main`、打开 PR 或 CI 变绿都不构成该授权。

## 合入前验证

与 [Hub CI](.github/workflows/hub-ci.yml) 对齐，至少跑通：

```bash
npm run lint
node scripts/generate-contract.mjs --check
npm run build
npm test
```

未跑、失败或跳过的项如实列出，不得记为通过。
