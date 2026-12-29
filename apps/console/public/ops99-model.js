// Pure helpers for the ops group (HUB-UI-07-C / #99): metrics cost,
// healing findings, engines model/key, activity audit. Existing APIs only;
// unknown facts stay unknown (no budget / cost is invented).
import { describeActivity, filterActivities } from "./administration-model.js";
import { visibleActivity } from "./v20/shared/activity-ledger.js";

export const OPS99_VIEWS = Object.freeze(["metrics", "healing", "engines", "activity"]);
export const isOps99View = (view) => OPS99_VIEWS.includes(view);

export function initialOps99State() {
  return {
    // superagent agents/runs + per-agent usage/config
    agents: [], runs: [], usageByAgent: {}, configByAgent: {},
    superState: "idle", superError: "",
    // metrics
    rangeDays: 7,
    // healing findings
    findings: null, findingsState: "idle", findingsError: "",
    findingId: "", findingFilter: "all", dispatchAgent: "", dispatchNote: "",
    // engines
    configAgent: "", configState: "idle", configError: "",
    // activity
    actor: "all", actionKind: "all", activityId: "",
    busy: "",
  };
}

export const RANGE_DAYS = Object.freeze([[1, "今天"], [7, "近 7 天"], [30, "近 30 天"]]);

const DAY = 86_400_000;
const finite = (v) => (Number.isFinite(v) ? v : 0);

/** Runs inside the last `days` (inclusive of today), by createdAt. */
export function runsInRange(runs, days, now = Date.now()) {
  const start = now - Math.max(1, days) * DAY;
  return (runs || []).filter((run) => {
    const at = Date.parse(run.createdAt || "");
    return Number.isFinite(at) && at >= start && at <= now + DAY;
  });
}

/**
 * Daily cost buckets for the cost chart. Cost is the Run-reported `cost`
 * only; days without Runs stay 0 and are labelled as no data by callers
 * via `runs` count, never interpolated.
 */
export function costSeries(runs, days, now = Date.now()) {
  const count = Math.max(1, Math.min(30, days));
  const buckets = Array.from({ length: count }, (_, i) => {
    const at = new Date(now - (count - 1 - i) * DAY);
    return { date: at.toISOString().slice(0, 10), cost: 0, runs: 0 };
  });
  const byDate = new Map(buckets.map((b) => [b.date, b]));
  for (const run of runsInRange(runs, count, now)) {
    const bucket = byDate.get(String(run.createdAt).slice(0, 10));
    if (!bucket) continue;
    bucket.cost += finite(run.cost);
    bucket.runs += 1;
  }
  const total = buckets.reduce((sum, b) => sum + b.cost, 0);
  const max = buckets.reduce((m, b) => Math.max(m, b.cost), 0);
  return { buckets, total, max, runCount: buckets.reduce((n, b) => n + b.runs, 0) };
}

/** Agent cost ranking inside the range (name + cost + runs). */
export function agentRanking(agents, runs, days, now = Date.now()) {
  const names = new Map((agents || []).map((a) => [a.id, a.name || a.id]));
  const rows = new Map();
  for (const run of runsInRange(runs, days, now)) {
    const row = rows.get(run.agentId) || {
      agentId: run.agentId, name: names.get(run.agentId) || run.agentId, cost: 0, runs: 0,
    };
    row.cost += finite(run.cost);
    row.runs += 1;
    rows.set(run.agentId, row);
  }
  // Agents with a lifetime costTotal but no Run in range still show, at 0.
  for (const agent of agents || [])
    if (!rows.has(agent.id))
      rows.set(agent.id, { agentId: agent.id, name: agent.name || agent.id, cost: 0, runs: 0 });
  return [...rows.values()].sort((a, b) => b.cost - a.cost || b.runs - a.runs || a.name.localeCompare(b.name));
}

/**
 * Budget bar state from real usage/config. No budget configured -> ratio
 * null (labelled 未设预算), never a fake percentage. Alert at >=80%,
 * exceeded at >=100% (server rejects dispatch past the daily budget).
 */
export function budgetState(usage, config) {
  const dailySpend = finite(usage?.dailySpend);
  const budgetDaily = usage?.budgetDaily ?? config?.budgetDaily ?? null;
  const budgetPerRun = usage?.budgetPerRun ?? config?.budgetPerRun ?? null;
  const ratio = Number.isFinite(budgetDaily) && budgetDaily > 0 ? dailySpend / budgetDaily : null;
  return {
    dailySpend, budgetDaily, budgetPerRun, ratio,
    level: ratio === null ? "none" : ratio >= 1 ? "exceeded" : ratio >= 0.8 ? "warning" : "ok",
    keyStatus: config?.keyStatus || "none",
  };
}

export const FINDING_FILTERS = Object.freeze([
  ["all", "全部"], ["firing", "触发中"], ["resolved", "已恢复"], ["linked", "已关联任务"],
]);

export function visibleFindings(findings, filter) {
  const items = findings?.items || [];
  if (filter === "firing" || filter === "resolved")
    return items.filter((row) => row.status === filter);
  if (filter === "linked") return items.filter((row) => row.taskId);
  return items;
}

/** Task text for dispatching a finding to a SuperAgent (real Run create). */
export function findingTaskText(row) {
  return [
    `处理监控告警：${row.alertName}（${row.severity} · ${row.namespace}）`,
    `开始 ${row.startsAt}，投递 ${row.deliveries} 次，指纹 ${row.fingerprint}。`,
    "请诊断原因、给出修复方案；合并/晋级/部署须走审批，不要自动执行。",
  ].join("\n").slice(0, 2000);
}

/** Repair replay rows: finding events + linked task, in time order. */
export function repairReplay(row, tasks) {
  const events = (row?.events || []).map((event) => ({
    at: event.at, kind: event.kind, count: event.count,
  }));
  const task = (tasks || []).find((item) => item.task?.id === row?.taskId);
  return { events, task: task || null };
}

/** Distinct actors / actions present in the snapshot activity. */
export function activityFacets(snapshot) {
  const actors = new Set();
  const actions = new Set();
  for (const entry of visibleActivity(snapshot)) {
    const d = describeActivity(entry);
    actors.add(d.actor);
    actions.add(entry.action || d.label);
  }
  return { actors: [...actors].sort(), actions: [...actions].sort() };
}

/**
 * Activity rows after the existing category/level/days/query filters plus
 * this group's actor + action filters. Snapshot-scoped only (visibleActivity),
 * same scope note as the legacy page.
 */
export function opsActivityRows(snapshot, filters, actor, actionKind) {
  return filterActivities(visibleActivity(snapshot), filters).filter((entry) => {
    if (actor && actor !== "all" && describeActivity(entry).actor !== actor) return false;
    if (actionKind && actionKind !== "all" && (entry.action || "") !== actionKind) return false;
    return true;
  });
}

const csvCell = (value) => {
  let text = value === null || value === undefined ? "" : String(value);
  // Neutralise spreadsheet formula injection from free-text fields.
  if (/^[=+\-@\t\r]/.test(text)) text = `'${text}`;
  return /[",\n\r]/.test(text) ? `"${text.replaceAll('"', '""')}"` : text;
};

/** Real CSV of the filtered activity rows (BOM so Excel reads UTF-8). */
export function activityCsv(rows) {
  const head = ["id", "at", "action", "label", "actor", "level", "taskId", "ruleId", "message"];
  const lines = rows.map((entry) => {
    const d = describeActivity(entry);
    return [entry.id, entry.at, entry.action, d.label, d.actor, d.level.raw || d.level.value,
      entry.taskId, entry.ruleId, entry.message].map(csvCell).join(",");
  });
  return `\uFEFF${head.join(",")}\n${lines.join("\n")}${lines.length ? "\n" : ""}`;
}

export const money = (value) =>
  Number.isFinite(value) ? String(Math.round(value * 10000) / 10000) : "—";
