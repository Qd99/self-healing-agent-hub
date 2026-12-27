# V2 交付质量与发布工作台实施计划

**目标**　在 `feat/delivery-workbench-v2` 上完成 [设计中的 A 批](../specs/2026-12-26-delivery-workbench-v2-design.md)。基线固定为 #67 的 `45ac54fe360b9a527b3bb24557f67ced487d9b9c`。使用 Node ESM、原生 HTML 和 v20 共享组件。

## A · 真实 snapshot 与只读交付页

1. 对照 `domains/operations/index.js`、`app/main.js`、`app/routes.js`、`shared/workspace.js` 以及服务端 `publicTask`、`verificationTarget` 确定数据来源。检查同仓跨项目和旧策略回执两个反例。
2. 独立 QA 拥有 `tests/console-v20-delivery.test.mjs`。开发每 20 秒检查指定 RED 产物，最多 180 秒。核对基线、测试完成、预期缺失导致的失败及接口约定，确认 QA 已停止写入才改产品。到期缺少有效 RED 时只交付设计与计划。
3. 在 delivery 专属模块从项目范围内的任务派生列表和 CI 状态，使用完整 repo/PR/head/base/tree/proposal/hash/policy 比对。核对检查项、context、时间和异常态。仅使用当前任务的可信绑定；数据不足时显示未核验。
4. 从 operations 保留旧导出；在 main 接入只读筛选、清空、无匹配与会话生命周期。收起显示四项，展开显示六阶段、证据来源和缺项。渲染复用转义工具；搜索与展开仅处理当前快照。
5. 开发仅做轻量语法、差异和文件范围检查。核对完整 HEAD、工作树、未跟踪文件及暂存区。独立 QA 保留红测和复验所有权，Review 对准确候选另行签结。

## B · 合成只读制品与发布回执接口（后续）

1. 在合成数据源上定义授权 GET 投影，明确项目 ID/repo、PR、完整 head/base/tree、制品 SHA-256 digest、环境、采集来源和时间。发布回执引用同 scope、同候选的已核验制品 digest。
2. 服务端按会话限定 scope，再解析关联。用跨项目同名任务、同 PR 不同 head、tree/digest 漂移、缺字段和过期回执验收。仅完整匹配才展示对应阶段结果；无可信源时返回未核验。

## C · 实际浏览器、API 与独立签结（后续）

1. 在隔离本地环境用实际浏览器打开 `#delivery`，经授权 API 验证正常、稀疏、跨项目及旧请求晚到的样本。覆盖六阶段、搜索与状态组合、清空、刷新及退出，核对网络请求只读。
2. 独立 QA 记录候选提交或文件清单、tree、操作和实际响应；独立 Review 核对同一候选的身份绑定、转义和缺证据处理。两者分别给出结论，发布状态另由可信发布回执证明。
