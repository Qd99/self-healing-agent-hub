const activityActions = {
  trigger: ["发起巡检", "tasks", "Plus"],
  retry: ["重试任务", "tasks", "RotateCcw"],
  cancel: ["取消任务", "tasks", "Square"],
  running: ["Agent 领取任务", "tasks", "Play"],
  proposal: ["提交候选方案", "approvals", "GitPullRequestArrow"],
  "worker-connected": ["Agent 接入服务", "other", "Plug"],
  pending: ["任务进入队列", "tasks", "Clock3"],
  completed: ["任务已完成", "tasks", "Check"],
  failed: ["任务执行失败", "tasks", "CircleAlert"],
  cancelled: ["任务已取消", "tasks", "Square"],
  skipped: ["任务已跳过", "tasks", "ArrowRight"],
  "review-requested": ["提交审批", "approvals", "GitPullRequestArrow"],
  approve: ["通过审批", "approvals", "CheckCheck"],
  reject: ["拒绝审批", "approvals", "X"],
  "approve-gate": ["通过审批节点", "approvals", "CheckCheck"],
  "reject-gate": ["拒绝审批节点", "approvals", "X"],
  "resubmit-approval": ["重新提交审批", "approvals", "GitPullRequestArrow"],
  "toggle-rule": ["变更路由规则", "rules", "Workflow"],
  "update-rule": ["变更路由规则", "rules", "Workflow"],
  "update-monitoring": ["保存监控配置", "other", "Settings2"],
  "save-monitoring": ["保存监控配置", "other", "Settings2"],
  "cancel-requested": ["请求取消任务", "tasks", "Square"],
  "retry-interrupted": ["重试任务已停止", "tasks", "Square"],
  "late-result": ["补录执行回执", "tasks", "History"],
  reconciled: ["核对执行结果", "tasks", "CheckCheck"],
};

export const actionPresentation = (key) =>
  typeof key === "string" && Object.hasOwn(activityActions, key) ? activityActions[key] : null;

// Match the Hub snapshot contract: missing scope is historical, never current.
export function activitySources(snapshot) {
  const { id, repo } = snapshot?.project ?? {};
  const scope = typeof id === "string" && id.trim() && typeof repo === "string" && repo.trim()
    ? JSON.stringify([id, repo]) : null;
  const current = [], history = [], visible = [];
  const available = Array.isArray(snapshot?.activity);
  if (available) for (const row of snapshot.activity) {
    if (!row || typeof row !== "object" || Array.isArray(row)) continue;
    if (row.projectScope === undefined) history.push(row);
    else if (scope !== null && row.projectScope === scope) current.push(row);
    else continue;
    visible.push(row);
  }
  return { current, history, visible, available, bound: Boolean(scope) };
}

export const visibleActivity = (snapshot) => activitySources(snapshot).visible;

export function activityScopeSummary({ current, history, available, bound }) {
  const count = (rows, known) => available && known ? rows.length + " 条" : "未核对";
  return `<p data-activity-scope-summary class="v-note">本次快照：当前项目已绑定 ${count(current, bound)} · 归属未核验的历史 ${count(history, true)}。不是全组织或跨服务的完整审计。</p>`;
}
