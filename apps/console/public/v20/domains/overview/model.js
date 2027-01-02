import { snapshotAnalytics, periodDays } from "../../shared/period-analytics.js";

const ended = (status) => ["completed", "cancelled", "skipped"].includes(status);

export function overviewPageModel(snapshot, { days = 7, now = Date.now() } = {}) {
  const tasks = Array.isArray(snapshot?.tasks) ? snapshot.tasks : [];
  const pendingApprovals = tasks.filter(
    (item) =>
      item.reviewState === "pending" || item.approvalFlow?.status === "pending",
  ).length;
  const blocked = tasks.filter(
    (item) =>
      item.reconciliation?.status === "required" ||
      item.execution?.blockedByReconciliation,
  ).length;
  const running = tasks.filter((item) => item.status?.status === "running").length;
  const queued = tasks.filter((item) => item.status?.status === "pending").length;
  const attention = tasks.filter((item) => {
    const status = item.status?.status;
    return (
      status === "failed" ||
      item.reviewState === "pending" ||
      item.reconciliation?.status === "required" ||
      item.execution?.blockedByReconciliation
    );
  });
  const stages = { diagnose: 0, review: 0, execute: 0, done: 0 };
  for (const item of tasks) {
    const phase = item.execution?.phase;
    if (Object.hasOwn(stages, phase)) stages[phase] += 1;
  }
  const analytics = snapshotAnalytics(tasks, { days: periodDays(days), now });
  return {
    empty: tasks.length === 0,
    counts: {
      total: tasks.length,
      pendingApprovals,
      blocked,
      running,
      queued,
      ended: tasks.filter((item) => ended(item.status?.status)).length,
    },
    stages,
    attention: attention.slice(0, 8).map((item) => ({
      id: item.task.id,
      title: item.title,
      status: item.status?.status,
      message: item.status?.message || "",
    })),
    analytics,
    generatedAt: snapshot?.generatedAt ?? null,
    enginesOnline: (snapshot?.engines ?? []).filter((engine) => engine.implemented).length,
    enginesTotal: (snapshot?.engines ?? []).length,
  };
}
