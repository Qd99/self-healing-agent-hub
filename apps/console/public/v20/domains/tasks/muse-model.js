import { taskListModel, taskRows } from "./model.js";

export const LEASE_LABELS = Object.freeze({
  diagnose: "诊断中",
  execute: "执行中",
  reconcile: "租约过期·待核对",
  blocked: "被上游核对阻断",
});

export function leaseState(item) {
  if (item?.execution?.blockedByReconciliation) return "blocked";
  if (item?.reconciliation?.status === "required") return "reconcile";
  if (item?.status?.status === "running" && item.execution?.phase === "execute")
    return "execute";
  if (item?.status?.status === "running" && item.execution?.phase === "diagnose")
    return "diagnose";
  return null;
}

export function museTaskRows(snapshot) {
  const byId = new Map((snapshot?.tasks ?? []).map((item) => [item.task.id, item]));
  return taskRows(snapshot).map((row) => {
    const item = byId.get(row.id);
    const lease = leaseState(item);
    return {
      ...row,
      lease,
      leaseLabel: lease ? LEASE_LABELS[lease] : "",
      workerId: item?.execution?.workerId ?? null,
      leaseExpiresAt: item?.execution?.leaseExpiresAt ?? null,
      blocked: Boolean(item?.execution?.blockedByReconciliation),
      reconcileRequired: item?.reconciliation?.status === "required",
      createdAt: item?.task?.metadata?.createdAt ?? null,
      startedAt: item?.status?.startedAt ?? null,
      completedAt: item?.status?.completedAt ?? null,
      diff: item?.diff ?? [],
      files: (item?.diff ?? []).map((file) => file.path).filter(Boolean),
      history: item?.approvalFlow?.history ?? item?.trace ?? [],
      verification: item?.verification ?? null,
      raw: item,
    };
  });
}

export function museTaskList(snapshot, ui = {}) {
  const base = taskListModel(snapshot, {
    query: ui.query ?? "",
    scope: ui.scope ?? "all",
    page: ui.page ?? 1,
    pageSize: ui.pageSize ?? 20,
  });
  const rows = museTaskRows(snapshot);
  const ids = new Set(base.items.map((row) => row.id));
  return {
    ...base,
    items: rows.filter((row) => ids.has(row.id)),
    all: rows,
    view: ["list", "board", "gantt"].includes(ui.view) ? ui.view : "list",
  };
}

export function exportSummary(rows) {
  return rows.map((row) => ({
    id: row.id,
    title: row.title,
    state: row.statusLabel,
    lease: row.leaseLabel,
    engine: row.engineName,
  }));
}
