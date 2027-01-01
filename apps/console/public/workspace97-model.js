// Pure helpers for the minimalist workspace (HUB-UI-07-A / #97).
// Everything derives from the existing snapshot and agent/run summaries.
import { getDashboardAnalytics } from "./analytics-model.js";
import { filterTasks } from "./model.js";
import { projectTasks, taskCost } from "./task-model.js";
import { visibleActivity } from "./v20/shared/activity-ledger.js";
import { projectScope } from "./v20/shared/project-scope.js";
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
const measured = (v) => Number.isFinite(v) && v >= 0;
function costAmount(values) {
  return values.length
    ? values.reduce((sum, n) => sum + n, 0).toLocaleString("zh-CN", { maximumFractionDigits: 6 })
    : "未采集";
}
// Agent and Run balances start at zero, even before a cost is reported.
function ledgerCost(rows, select) {
  const values = rows.map(select).filter(measured);
  if (!values.length) return "未采集";
  return `${costAmount(values)}（${values.length < rows.length ? "部分" : ""}账面值）`;
}
function taskCostReadings(tasks) {
  const values = tasks.map(taskCost).filter(measured);
  return { amount: costAmount(values), reported: values.length, total: tasks.length };
}
export function reportedTaskCost(tasks) {
  const { amount, reported, total } = taskCostReadings(tasks);
  return reported ? `${amount}（已上报 ${reported}/${total}）` : amount;
}

export const isBlocked = (item) =>
  item?.status?.status === "failed" || item?.reconciliation?.status === "required";
export const blockedReason = (item) =>
  item?.reconciliation?.status === "required" ? "待核对"
    : item?.status?.status === "failed" ? (item.result?.error?.message || item.status?.message || "执行失败")
    : item?.status?.message || "阻塞";

export function blockedList(snapshot) {
  return tasksOf(snapshot).filter(isBlocked);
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

function hasEnabledTrigger(triggers) {
  return triggers?.manual?.enabled === true || triggers?.webhooks?.enabled === true ||
    ["healthCheck", "qualityScan", "dependencyAudit"].some(name => triggers?.cron?.[name]?.enabled === true);
}

/** Six-ring signal completeness from snapshot evidence (not a server score). */
export function sixRings(snapshot) {
  const tasks = tasksOf(snapshot);
  const any = (fn) => tasks.some(fn);
  const scope = projectScope(snapshot?.project);
  const boundPr = scope && any(item => {
    const pr = item.result?.changes?.pr;
    return Number.isSafeInteger(pr) && pr > 0 && item.deliveryBinding?.projectScope === scope &&
      item.task?.payload?.repo === snapshot.project.repo;
  });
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
    ring("上线", [Boolean(snapshot?.capabilities?.approve), boundPr, any((t) => t.approvalFlow)]),
    ring("修复", [any((t) => t.trace?.length), any((t) => t.approvalFlow),
      any((t) => t.status?.status === "completed")]),
    ring("监控", [(snapshot?.monitoring?.namespaces || []).length > 0,
      (snapshot?.activity || []).length > 0, hasEnabledTrigger(snapshot?.triggers)]),
  ];
}

export function costSummary(snapshot, collab) {
  const agents = collab?.loaded ? collab.agents || [] : [];
  const runs = collab?.loaded ? collab.runs || [] : [];
  return {
    agentCost: ledgerCost(agents, agent => agent.costTotal),
    runCost: ledgerCost(runs, run => run.cost),
    taskCost: reportedTaskCost(projectTasks(snapshot)),
    blockedRuns: collab?.loaded ? runs.filter(run => run.status === "blocked").length : null,
    waitingRuns: collab?.loaded ? runs.filter(run => run.status === "waiting_approval").length : null,
    online: collab?.loaded
      ? agents.filter(a => ["online", "running", "blocked"].includes(a.status)).length
      : (snapshot?.engines || []).filter((x) => ["idle", "running"].includes(x.status)).length,
    onlineKnown: Boolean(collab?.loaded),
  };
}

export function decisionSummary(snapshot, collab) {
  const rings = sixRings(snapshot);
  const cost = costSummary(snapshot, collab);
  const approvals = pendingApprovals(snapshot);
  const blockers = blockedList(snapshot);
  return {
    approvals, blockers,
    pending: approvals.length,
    blocked: blockers.length,
    online: cost.online,
    onlineKnown: cost.onlineKnown,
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
  return { drawerTaskId: "", drawerTab: "detail", convertNumber: null, convertPriority: "medium",
    newOpen: false, readerOpen: false, approvalTaskId: "", summary: null, loading: false };
}

const timestamp = value => typeof value === "string" ? Date.parse(value) : NaN;
function workerSummary(tasks, end) {
  let starts = 0, terminals = 0, errors = 0, tokens = 0, reports = 0;
  const durations = [];
  for (const { observation } of tasks) {
    if (!Array.isArray(observation?.events) ||
        (observation.source != null && observation.source !== "worker-observation")) continue;
    for (const event of observation.events) {
      const at = timestamp(event?.observedAt);
      if (!Number.isFinite(at) || at > end) continue;
      if (event.stage === "model-usage" && event.state === "observed") {
        const total = event.usage?.total;
        if (Number.isSafeInteger(total) && total >= 0) {
          tokens += total;
          reports++;
        }
      }
      if (event.stage !== "model") continue;
      if (event.state === "start") starts++;
      if (event.state !== "returned" && event.state !== "error") continue;
      terminals++;
      if (event.state === "error") errors++;
      const ms = event.durationMs;
      if (Number.isSafeInteger(ms) && ms >= 0 && ms <= 86400000) durations.push(ms);
    }
  }
  durations.sort((a, b) => a - b);
  return { starts, terminals, errors, tokens, reports, valid: durations.length,
    p95: durations[Math.ceil(durations.length * 0.95) - 1] };
}

/** All task report breakdowns use the same project and Shanghai creation dates. */
export function overviewStats(snapshot, collab, now = Date.now(), period = 7) {
  const tasks = filterTasks(projectTasks(snapshot), { days: 0, now });
  const scoped = { ...snapshot, tasks, activity: visibleActivity(snapshot) };
  const report = getDashboardAnalytics(tasks, { days: period, now });
  const failureGroups = new Map();
  for (const item of report.tasks) {
    if (item.status?.status !== "failed") continue;
    const label = item.result?.error?.code || item.task.type || "其他失败";
    failureGroups.set(label, (failureGroups.get(label) || 0) + 1);
  }
  const taskCosts = report.tasks.filter(item => measured(taskCost(item)))
    .map(item => ({ label: item.title || item.task.id, cost: taskCost(item) }));
  const rank = rows => rows.sort((a, b) => b.cost - a.cost).slice(0, 6);
  const captured = timestamp(snapshot.generatedAt);
  return {
    worker: workerSummary(report.tasks, Number.isFinite(captured) ? Math.min(captured, now) : now),
    decision: decisionSummary(scoped, collab),
    today: taskCostReadings(filterTasks(report.tasks, { days: 1, now })),
    queue: priorityQueue(scoped),
    activity: recentActivity(scoped, 10),
    days: report.daily.map(day => ({
      ...day, key: day.date,
      successRate: day.completed + day.failed ? Math.round(100 * day.completed / (day.completed + day.failed)) : null,
    })),
    week: report.metrics,
    weekSuccessRate: report.metrics.successRate == null ? null : Math.round(report.metrics.successRate),
    total: report.metrics.total,
    statusCounts: Object.fromEntries(report.statuses.filter(row => row.count).map(row => [row.id, row.count])),
    failures: [...failureGroups].map(([label, count]) => ({ label, count }))
      .sort((a, b) => b.count - a.count).slice(0, 6),
    failureTotal: report.metrics.failed,
    periodCosts: rank(taskCosts),
    costCount: taskCosts.length,
    // Agent totals have no per-period attribution. Keep a separate cumulative ranking.
    costRanking: rank((collab?.loaded ? collab.agents || [] : []).filter(agent => measured(agent.costTotal))
      .map(agent => ({ label: agent.name || agent.id, cost: agent.costTotal }))),
  };
}
