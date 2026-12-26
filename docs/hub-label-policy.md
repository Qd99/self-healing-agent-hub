# HUB-LABEL-001 · 离线标签规范提案

[Issue #44](https://github.com/Qd99/self-healing-agent-hub/issues/44) 记录的双轨名称为 2026-12-14 历史证据，并非当前远端标签清单。[拟议清单](../configs/hub-label-policy.proposed.json) 以 slash 表示规范候选；P1 和其他历史需求文字中的标签也是候选，不视作已验实际挂载。

四组同值 colon 别名仅作为检查中的等价观察。`type:architecture`、`status:proposed` 与旧授权式标签语义尚未冻结，保留原文，不自动映射。非托管标签（包括内嵌交付协议的 `deliver` 等）和未知名称也原样保留。仅 priority、status 互斥；同值别名与候选本身不构成两种不同值。遇到未定义或歧义的托管名称时，不声称检查完整无冲突。维度前缀的大小写或边缘空白只用于识别疑似托管名称，不改变原标签或建立等价映射。

仅接收调用者提供的一份本地 JSON，例如：

```json
{"labels":["priority:P0","priority/P0","status/待评审"],"complete":true}
```

```sh
node scripts/check-label-policy.mjs --input /path/to/local.json
```

可用 `--manifest <本地JSON>` 指定同格式提案。报告写至标准输出；完整且未观察到冲突退出 0，冲突或无法确认退出 1，非法输入或读取失败退出 2。即使 `complete:true` 也只表示调用者声明该份单 Issue 名单完整，不证明全仓标签、实际远端状态或任何授权。

本切片不查询 GitHub、不修改标签、不触发 CI、不自动登记/派工/迁移。实际目录评审、全仓完整对账、迁移、同步与模板仍待完成，标签不能代替独立评审或可信开发授权。
