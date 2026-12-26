# Worker 轨迹质量与修复任务

Hub 开启 `HUB_ADVANCED_ENABLED=1` 后，在领取响应中声明 `context.qualityTraceVersion: 1`。支持该版本的 Worker 才会把 `qualityTrace` 放进候选、完成和取消回执。未启用时不采集、不建单，管理接口返回 403。无需新增服务或模型调用。

## 查看和处理任务

使用现有管理会话或管理令牌。会话写入还需匹配的 `X-Heal-CSRF` 和来源。Worker 凭据不能确认合并。

1. 从 `GET /api/healing/advanced/trace-quality` 读取当前项目的 `tasks`、最近 100 次 `runs`、最近 500 条 `activity` 和实际生效的 `policy`。每张任务附带最多三个证据链接，打开 `evidence[].url` 可查单次运行及评分时的配置。
2. 处理 `status: open` 的修复任务。它们由管理端单独跟踪，不会自动授予代码写权限。检查代表性轨迹，在现有评审流程中修复。
3. 管理员核实修复已合入目标仓库后，向 `POST /api/healing/advanced/trace-quality/merged` 提交以下 JSON。替换项目、任务 ID 和真实合并提交。此步按管理员确认记录，未连接 GitHub 自动验真。

```json
{
  "projectId": "cart",
  "repo": "owner/cart",
  "id": "来自 tasks 的任务 ID",
  "commitSha": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
}
```

4. 任务进入 `monitoring`，继续告警。重复提交相同 SHA 不重置进度。不同 SHA 返回冲突。必须有合并后的健康样本覆盖完整窗口且数量达到 `minRuns`。样本间隔超过一个窗口、失败或评分未知会中断连续恢复。满足条件才标记 `closed` 和 `resolved`。无新样本时保持原状。

## 评分配置

Hub 从环境变量 `HUB_TRACE_QUALITY_JSON` 读取 JSON。下列示例使用默认阈值，并为示例模型指定单价。价格按每百万 token 的微货币单位填写。成本使用同一单位，合计后向上取整。请用受信任的价格表替换示例，并通过管理接口核对实际生效值。缺失或非法配置项使用默认值，默认价格表为空。

```json
{
  "windowMs": 900000,
  "minRuns": 5,
  "minScore": 80,
  "failureCount": 3,
  "cooldownMs": 3600000,
  "maxRetries": 2,
  "maxSteps": 64,
  "maxCostMicros": 1000000,
  "prices": {
    "example-model": { "inputMicrosPerMillion": 500000, "outputMicrosPerMillion": 1500000 }
  }
}
```

同一项目、仓库、任务类型、阶段和模型为一组。若故障发生在调用模型之前，后续轨迹还需明确显示原故障阶段在调用模型前已成功返回。窗口按 Hub 接收时间计算，配置不同的分数不混合。有效分数从 100 分起算。失败计 0 分。重试、轨迹长度及成本分别超过上限各扣 30 分。已结束工具调用的错误占比乘 60，向上取整后扣分，最低 0 分。取消、跳过和无效轨迹不作为恢复证据。发生过模型调用但没有有效用量或单价时，成本未知。缺失证据只能用于已知退化，不能据此判定恢复。

窗口内有足够有效样本且均分低于 `minScore`，或同类失败达到 `failureCount`，即创建一张跟踪任务。已有未关闭任务时只更新监测状态。关闭后在冷却期内不重复开单。评分、开单、告警、冷却、合并和关闭均有记录。

## 数据边界

Hub 从已接受回执的租约和任务推导身份、阶段、重试次数和结果。使用租约摘要，拒绝保存原始租约、命令、提示词和工具输出。步骤只保留白名单中的阶段和状态，上限 128 条。轨迹是 Worker 上报的观测数据，不能替代独立发布证据。

质量台账独立保存在数据目录下的 `trace-quality/console-state.json`，复用 Hub 的原子写入、锁和 32 MiB 上限。脱敏评分先随主任务回执持久化，再按接收顺序写入质量台账。台账暂时不可写时，管理接口的 `missedSinceStartup` 记录本进程的写入失败次数。恢复后，下一次回执、读取或合并确认会自动补录。清理已落盘的待写副本失败时，列表和证据仍可读取。主任务存储只读时暂停新的合并确认。持续故障会占用主存储容量，请及时恢复。每个租约只计首次接受的结果，迟到成功不能证明恢复。未收到回执的运行不参与评分。`attempt` 与高级工作区持久化轨迹使用同一摘要，关联实时观察缓存请用任务 ID 和阶段。
