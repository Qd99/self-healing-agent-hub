// Pure helpers for the minimalist workspace (HUB-UI-07-A / #97).
// Everything derives from the existing snapshot and agent/run summaries.
import { getApprovalFlow } from "./approvals.js";

// refreshWorkspace renders before sync. Keep ownership out of the view data and DOM.
const owners = new WeakMap();
export const liveWorkspace = (s) => s.mode === "live" && Boolean(s.snapshot?.project?.id) &&
  !s.authRequired && !s.authPending && s.pendingAction !== "session-logout";

export function bindWorkspace(s, data, source) {
  const { id, repo } = s.snapshot?.project || {};
  const session = s.snapshot?.csrfToken;
  const origin = source?.(s);
  const active = liveWorkspace(s);
  owners.set(data, (next) => active === liveWorkspace(next) && id === next.snapshot?.project?.id &&
    repo === next.snapshot?.project?.repo && session === next.snapshot?.csrfToken && origin === source?.(next));
  return data;
}

export function currentWorkspace(s, name) {
  const data = s[name];
  return owners.get(data)?.(s) === false ? null : data;
}

export function workspaceSummary(s) {
  if (!liveWorkspace(s)) return null;
  if (s.collab?.loaded && s.collab.matchesSnapshot?.(s.snapshot)) return s.collab;
  return currentWorkspace(s, "workspace97")?.summary;
}

export const PRIORITY_RANK = { urgent: 4, critical: 4, high: 3, medium: 2, low: 1 };
export const priorityLabel = (p) =>
  ({ urgent: "紧急", critical: "紧急", high: "高", medium: "中", low: "低" })[p] || p || "未设";
export const statusLabel97 = (s) =>
  ({ review: "待审批", running: "运行中", pending: "队列中", failed: "失败",
     completed: "已完成", cancelled: "已取消", skipped: "已跳过" })[s] || s || "未知";
export const displayStatus = (item) =>
  item?.reviewState === "pending" ? "review" : item?.status?.status || "unknown";

const tasksOf = (snapshot) => (Array.isArray(snapshot?.tasks) ? snapshot.tasks : []);
const num = (v) => (typeof v === "number" && Number.isFinite(v) ? v : 0);

export const isBlocked = (item) =>
  item?.status?.status === "failed" || item?.reconciliation?.status === "required";
export const blockedReason = (item) =>
  item?.reconciliation?.status === "required" ? "待核对"
    : item?.status?.status === "failed" ? (item.result?.error?.message || item.status?.message || "执行失败")
    : item?.status?.message || "阻塞";

export function blockedList(snapshot) {
  return tasksOf(snapshot).filter(
    (t) => t.status?.status === "failed" || t.reconciliation?.status === "required",
  );
}

export function pendingApprovals(snapshot) {
  return tasksOf(snapshot).filter((t) => {
    const flow = getApprovalFlow(t);
    return flow.status === "pending" && flow.currentNodeId;
  });
}

export function approvalHistory(snapshot, limit = 8) {
  const rows = [];
  for (const item of tasksOf(snapshot)) {
    for (const h of item.approvalFlow?.history || [])
      rows.push({ taskId: item.task.id, title: item.title, ...h });
  }
  return rows.sort((a, b) => Date.parse(b.at || 0) - Date.parse(a.at || 0)).slice(0, limit);
}

/** Six-ring signal completeness from snapshot evidence (not a server score). */
export function sixRings(snapshot) {
  const tasks = tasksOf(snapshot);
  const any = (fn) => tasks.some(fn);
  const ring = (name, checks) => ({
    name,
    score: Math.round((checks.filter(Boolean).length / checks.length) * 100),
    present: checks.filter(Boolean).length,
    total: checks.length,
  });
  return [
    ring("需求", [Boolean(snapshot?.project?.repo), Boolean(snapshot?.project?.defaultBranch), tasks.length > 0]),
    ring("开发", [(snapshot?.engines || []).some((x) => x.configured || x.status === "idle" || x.status === "running"),
      (snapshot?.rules || []).length > 0, any((t) => t.diff?.length)]),
    ring("测试", [(snapshot?.safety?.requiredChecks || []).length > 0,
      any((t) => t.evidence || t.result?.evidence), any((t) => t.status?.status === "completed")]),
    ring("上线", [Boolean(snapshot?.capabilities?.approve),
      any((t) => t.deliveryBinding || t.result?.changes?.pr), any((t) => t.approvalFlow)]),
    ring("修复", [any((t) => t.trace?.length), any((t) => t.approvalFlow),
      any((t) => t.status?.status === "completed")]),
    ring("监控", [(snapshot?.monitoring?.namespaces || []).length > 0,
      (snapshot?.activity || []).length > 0, (snapshot?.triggers || []).length > 0]),
  ];
}

export function costSummary(snapshot, collab) {
  const agents = collab?.loaded ? collab.agents || [] : [];
  const runs = collab?.loaded ? collab.runs || [] : [];
  const taskCost = tasksOf(snapshot).reduce(
    (sum, t) => sum + num(t.result?.cost) + num(t.cost), 0);
  return {
    known: Boolean(collab?.loaded) || taskCost > 0,
    agentCost: agents.reduce((s, a) => s + num(a.costTotal), 0),
    runCost: runs.reduce((s, r) => s + num(r.cost), 0),
    taskCost,
    budgetAlerts: runs.filter((r) => ["blocked", "waiting_approval"].includes(r.status)).length,
    online: collab?.loaded
      ? agents.filter((a) => a.status !== "offline").length
      : (snapshot?.engines || []).filter((x) => ["idle", "running"].includes(x.status)).length,
    onlineKnown: Boolean(collab?.loaded),
  };
}

export function decisionSummary(snapshot, collab) {
  const rings = sixRings(snapshot);
  const cost = costSummary(snapshot, collab);
  return {
    pending: pendingApprovals(snapshot).length,
    blocked: blockedList(snapshot).length,
    online: cost.online,
    onlineKnown: cost.onlineKnown,
    budgetAlerts: cost.budgetAlerts,
    completeness: Math.round(rings.reduce((s, r) => s + r.score, 0) / rings.length),
    rings,
    cost,
  };
}

/** Priority queue: actionable tasks first, priority desc, oldest first. */
export function priorityQueue(snapshot, limit = 6) {
  return tasksOf(snapshot)
    .filter((t) => ["review", "running", "pending"].includes(displayStatus(t)))
    .sort((a, b) =>
      (PRIORITY_RANK[b.task?.priority] ?? 0) - (PRIORITY_RANK[a.task?.priority] ?? 0) ||
      Date.parse(a.task?.metadata?.createdAt || 0) - Date.parse(b.task?.metadata?.createdAt || 0))
    .slice(0, limit);
}

export function recentActivity(snapshot, limit = 6) {
  return [...(snapshot?.activity || [])]
    .sort((a, b) => Date.parse(b.at || 0) - Date.parse(a.at || 0))
    .slice(0, limit);
}

/** Requirement priority from GitHub labels (P0..P3 / priority:*), else 中. */
export function requirementPriority(item) {
  const labels = (item?.labels || []).map((l) => String(l).toLowerCase());
  for (const [re, label, rank] of [[/p0|urgent|critical/, "P0", 4], [/p1|high/, "P1", 3],
    [/p2|medium/, "P2", 2], [/p3|low/, "P3", 1]])
    if (labels.some((l) => re.test(l))) return { label, rank };
  return { label: "未标", rank: 0 };
}

/** Subtask tree nodes from a Markdown checklist in the issue body. */
export function checklistSubtasks(body) {
  if (typeof body !== "string") return [];
  const out = [];
  for (const line of body.split("\n")) {
    const m = /^(\s*)[-*]\s+\[( |x|X)\]\s+(.+)$/.exec(line);
    if (m) out.push({ depth: Math.min(3, Math.floor(m[1].length / 2)),
      done: m[2].toLowerCase() === "x", title: m[3].trim().slice(0, 160) });
    if (out.length >= 50) break;
  }
  return out;
}

export function requirementTree(items, detailItem) {
  return (items || []).map((item) => ({
    item,
    priority: requirementPriority(item),
    subtasks: detailItem && detailItem.number === item.number
      ? checklistSubtasks(detailItem.body) : [],
  })).sort((a, b) => b.priority.rank - a.priority.rank || a.item.number - b.item.number);
}

export function initialWorkspace97State() {
  return { drawerTaskId: "", convertNumber: null, convertPriority: "medium",
    newOpen: false, approvalTaskId: "", summary: null, loading: false };
}

const dayKey = (v) => {
  const d = new Date(v);
  if (Number.isNaN(+d)) return "";
  return new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Shanghai",
    year: "numeric", month: "2-digit", day: "2-digit" }).format(d);
};

/**
 * Overview numeric reports (#113) derived from the existing snapshot +
 * agent/run summaries. Server-side aggregation (long-range trend, per-model
 * cost) has no API yet and is labelled 待后端 in the view.
 */
export function overviewStats(snapshot, collab, now = Date.now()) {
  const tasks = tasksOf(snapshot);
  const days = [];
  for (let i = 6; i >= 0; i--) {
    const key = dayKey(now - i * 86400000);
    days.push({ key, label: key.slice(5), total: 0, completed: 0, failed: 0 });
  }
  const byDay = new Map(days.map((d) => [d.key, d]));
  const statusCounts = {};
  const failureGroups = new Map();
  for (const item of tasks) {
    const status = displayStatus(item);
    statusCounts[status] = (statusCounts[status] || 0) + 1;
    const day = byDay.get(dayKey(item.task?.metadata?.createdAt));
    if (day) {
      day.total++;
      if (status === "completed") day.completed++;
      if (status === "failed") day.failed++;
    }
    if (status === "failed" || item.reconciliation?.status === "required") {
      const label = item.reconciliation?.status === "required" ? "待核对"
        : item.task?.type || item.result?.error?.code || "其他失败";
      failureGroups.set(label, (failureGroups.get(label) || 0) + 1);
    }
  }
  for (const day of days) {
    const done = day.completed + day.failed;
    day.successRate = done ? Math.round((day.completed / done) * 100) : null;
  }
  const week = days.reduce((a, d) => ({
    total: a.total + d.total, completed: a.completed + d.completed,
    failed: a.failed + d.failed }), { total: 0, completed: 0, failed: 0 });
  const weekDone = week.completed + week.failed;
  const agents = collab?.loaded ? collab.agents || [] : [];
  const costRanking = [
    ...agents.map((a) => ({ label: a.name || a.id, cost: num(a.costTotal), kind: "Agent" })),
    ...tasks.map((t) => ({ label: t.title || t.task.id,
      cost: num(t.result?.cost) + num(t.cost), kind: "任务" })),
  ].filter((r) => r.cost > 0).sort((a, b) => b.cost - a.cost).slice(0, 6);
  return {
    days, week,
    weekSuccessRate: weekDone ? Math.round((week.completed / weekDone) * 100) : null,
    total: tasks.length,
    statusCounts,
    failures: [...failureGroups].map(([label, count]) => ({ label, count }))
      .sort((a, b) => b.count - a.count).slice(0, 6),
    failureTotal: [...failureGroups.values()].reduce((a, b) => a + b, 0),
    costRanking,
    costKnown: Boolean(collab?.loaded) || costRanking.length > 0,
  };
}
