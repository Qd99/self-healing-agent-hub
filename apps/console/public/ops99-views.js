import { escapeHtml as e } from "./model.js";
import { icon } from "./icons.js";
import { uiButton, uiEmpty, uiSearch, uiSelect, uiStatus } from "./ui.js";
import { renderWorkbenchPage } from "./workbench-views.js";
import { workbenchScope } from "./workbench-model.js";
import { table } from "./workbench-view-kit.js";
import { renderRulesPage } from "./administration-views.js";
import {
  describeActivity, describeRuleConditions, describeRuleProcessor,
  ACTIVITY_FILTER_FIELDS, canUpdateRules, DEFAULT_ACTIVITY_FILTERS, getActivityPage,
} from "./administration-model.js";
import { agentStatusLabel } from "./collab-model.js";
import { findingEvents } from "./monitoring-findings.js";
import { currentWorkspace } from "./workspace97-model.js";
import { repairAssociations, repairStates } from "./v20/shared/repair-associations.js";
import { workspaceExecution } from "./workspace-model.js";
import { renderWorkspacePager } from "./workspace-views.js";
import { activitySources, activityScopeSummary } from "./v20/shared/activity-ledger.js";
import { renderRepairPolicy } from "./repair-policy-ui.js";
import { renderProtectedPaths } from "./protected-paths-ui.js";
import {
  FINDING_FILTERS, RANGE_DAYS, activityFacets, agentRanking, budgetState,
  costSeries, initialOps99State, money, opsActivityRows, repairReplay,
  ALERT_WRITE_UNAVAILABLE, runsInRange, visibleFindings,
} from "./ops99-model.js";

const ops = (s) => currentWorkspace(s, "ops99") || initialOps99State();
const time = (value) => {
  const d = new Date(value);
  return Number.isNaN(+d) ? "—" : new Intl.DateTimeFormat("zh-CN", {
    timeZone: "Asia/Shanghai", month: "2-digit", day: "2-digit",
    hour: "2-digit", minute: "2-digit", hour12: false,
  }).format(d);
};
const empty = (title, description = "") =>
  `<div class="o99-empty">${uiEmpty({ icon: "Inbox", title, description })}</div>`;
const more = (label, body) =>
  `<details class="ui-card ui-fold o99-fold"><summary>${e(label)}</summary><div class="ui-fold-content">${body}</div></details>`;
const chips = (items, current, action) => `<div class="o99-chips" role="group">
  ${items.map(([value, label]) => `<button type="button" class="o99-chip ${String(value) === String(current) ? "is-on" : ""}"
    data-action="${action}" data-value="${e(value)}" aria-pressed="${String(value) === String(current)}">${e(label)}</button>`).join("")}</div>`;
const mobileBar = (items) => `<nav class="o99-mobilebar" aria-label="主操作">
  ${items.map(([label, action, attrs = ""]) =>
    `<button type="button" data-action="${action}" ${attrs}>${e(label)}</button>`).join("")}</nav>`;
const drawer = (title, body, closeAction) => `<aside class="o99-drawer ui-card" aria-label="${e(title)}">
  <header class="ui-section-header"><button type="button" class="o99-back" data-action="${closeAction}">‹ 返回</button>
  <h2>${e(title)}</h2></header>${body}</aside>`;
const props = (rows) => `<dl class="ui-config-grid o99-props">${rows.map(([k, v]) =>
  `<div><dt>${e(k)}</dt><dd>${v}</dd></div>`).join("")}</dl>`;
const card = (title, iconName, body, extra = "") => `<section class="ui-card o99-card">
  <header class="ui-section-header"><h2>${icon(iconName, 16)}${e(title)}</h2>${extra}</header>${body}</section>`;
const kpis = (items) => `<section class="ui-card o99-kpis">${items.map(([label, value, detail]) =>
  `<div class="o99-kpi"><span>${e(label)}</span><strong>${e(value)}</strong><small>${e(detail || "")}</small></div>`).join("")}</section>`;
const tabs = (items, current, action) => `<nav class="o99-tabs" role="tablist" aria-label="运维工作区">${items.map(([value, label]) =>
  `<button type="button" role="tab" aria-selected="${current === value}" data-action="${action}" data-value="${value}">${e(label)}</button>`).join("")}</nav>`;
const unavailable = label => `<button type="button" class="ui-button btn o99-unavailable" disabled title="${e(ALERT_WRITE_UNAVAILABLE)}">${e(label)}</button>`;
const findingBadge = row => uiStatus({ label: row.status === "firing" ? "触发中" : "已恢复", tone: row.status === "firing" ? "warning" : "success" });
const findingLink = row => uiButton({ label: row.alertName, action: "ops99-finding", variant: "ghost", attrs: `data-id="${e(row.id)}"` });

function namespaceTools(s, o) {
  const names = s.snapshot?.monitoring?.namespaces || [];
  return `<div class="o99-tools"><span>命名空间</span>${chips(names.map(name => [name, name]), o.namespace || names[0], "ops99-namespace")}
    <span class="o99-spacer"></span>${uiButton({ label: "刷新", action: "ops99-refresh", icon: "RefreshCw", loading: o.findingsState === "loading" || o.alertState === "loading" })}</div>`;
}

function findingPager(o) {
  const total = o.findings?.total;
  if (!Number.isSafeInteger(total) || total <= 15) return "";
  return `<nav class="o99-tools" aria-label="告警翻页">
    ${uiButton({ label: "上一页", action: "ops99-finding-page", disabled: o.findingPage <= 1, attrs: `data-value="${o.findingPage - 1}"` })}
    <span>第 ${o.findingPage} / ${Math.ceil(total / 15)} 页 · 共 ${total} 条</span>
    ${uiButton({ label: "下一页", action: "ops99-finding-page", disabled: o.findingPage * 15 >= total, attrs: `data-value="${o.findingPage + 1}"` })}</nav>`;
}

function superNote(s, o) {
  if (s.mode === "demo") return empty("演示模式不读取 SuperAgent 用量", "切到真实服务后显示成本与预算。");
  if (o.superState === "loading" && !o.agents.length) return empty("正在读取…");
  if (o.superState === "error") return empty("读取失败", o.superError);
  return "";
}

const budgetLabels = {
  unknown: ["预算用量未采集", "neutral"], none: ["未设预算", "neutral"],
  "zero-limit": ["每日预算为 0", "neutral"], ok: ["预算正常", "success"],
  warning: ["预算告警 ≥80%", "warning"], exceeded: ["预算已超支", "error"],
};

function budgetRow({ agent, config, budget: b }, asTable) {
  const [label, tone] = budgetLabels[b.level];
  const badge = uiStatus({ label, tone });
  const name = e(agent.name || agent.id);
  const spend = b.dailySpend === null ? "未采集" : money(b.dailySpend);
  const limit = b.level === "none" ? "未设" : money(b.budgetDaily);
  const pct = b.ratio === null ? null : Math.round(b.ratio * 100);
  const detail = [
    b.budgetPerRun != null && `单 Run 上限 ${money(b.budgetPerRun)}`,
    b.keyStatus === "revoked" && "Key 已撤销，停派活",
  ].filter(Boolean).join(" · ");
  if (asTable) {
    const model = [config?.provider, config?.model].filter(Boolean).join(" · ");
    return [name, e(model || "未采集"), spend, limit, pct === null ? "—" : pct + "%",
      badge + (detail ? `<small>${e(detail)}</small>` : ""), e(agentStatusLabel(agent.status))];
  }
  return `<div class="o99-budget">
    <div class="o99-rowline"><span>${name}</span>
      ${pct === null ? "" : `<div class="o99-track"><i class="is-${b.level}" style="width:${Math.min(100, pct)}%"></i></div><strong>${pct}%</strong>`}
      ${badge}
    </div>
    <small>今日 ${spend} / ${limit}${detail ? " · " + e(detail) : ""}</small>
  </div>`;
}

function costToolbar(s, o) {
  return `<div class="o99-cost-tools">
    ${chips(RANGE_DAYS, o.rangeDays, "ops99-range")}
    <div class="o99-switch" role="group" aria-label="成本与预算视图">
      ${[["chart", "图表"], ["table", "表格"]].map(([value, label]) =>
        `<button type="button" id="ops99-${value}" data-action="ops99-cost-view"
          data-value="${value}" aria-pressed="${o.costView === value}">${label}</button>`).join("")}
    </div>
    ${uiButton({ label: "刷新", action: "refresh", icon: "RefreshCw", loading: s.refreshing })}
  </div>`;
}

export function renderMetrics99(s) {
  // A matching timestamp may survive a refresh even when the whole window went blank.
  const w = s.workbench;
  if (w?.view === "metrics" && w.tab === "metrics" && w.sampleIndex !== null &&
      w.scope === workbenchScope(s) && w.data && !w.data.points.some(([, value]) => Number.isFinite(value))) {
    w.sampleIndex = null;
  }
  const o = ops(s);
  const series = costSeries(o.runs, o.rangeDays);
  const ranking = agentRanking(o.agents, o.runs, o.rangeDays);
  const inRange = runsInRange(o.runs, o.rangeDays);
  const budgets = o.agents.map(agent => {
    const config = o.configByAgent[agent.id];
    return { agent, config, budget: budgetState(o.usageByAgent[agent.id], config) };
  });
  const alerts = budgets.filter(({ budget }) => ["warning", "exceeded"].includes(budget.level));
  const note = superNote(s, o);
  const ready = s.mode === "live" && o.superState === "ready";
  const budgetsKnown = budgets.every(({ budget }) => budget.level !== "unknown");
  const cost = row => row.runs && !row.reported ? "未采集" : money(row.cost);
  const chart = series.reported
    ? `<div class="o99-chart" tabindex="0" role="group" aria-label="近 ${o.rangeDays} 天每日成本">
        ${series.buckets.map((b) => `<div class="o99-bar" title="${e(b.date)} · 账本成本 ${cost(b)} · ${b.reported}/${b.runs} 条含成本">
          <b>${cost(b)}</b>
          <i style="height:${series.max ? Math.round((b.cost / series.max) * 100) : 0}%"></i>
          <small>${e(b.date.slice(5))}</small></div>`).join("")}</div>
       <p class="ui-section-note">按北京时间的创建日汇总 Run 账本中的成本。无 Run 的日期为 0。</p>`
    : empty("该范围内暂无 Run 成本", "账本含成本字段时显示。");
  const asTable = o.costView === "table";
  const budgetContent = note || (!budgets.length ? empty("暂无 Agent", "接入 Agent 并配置预算后显示预算条。")
    : asTable ? table(["Agent", "当前模型", "今日成本", "每日预算", "用量", "预算状态", "Agent 状态"],
      budgets.map(row => budgetRow(row, true)), true)
    : budgets.map(row => budgetRow(row, false)).join(""));
  const budgetPanel = card("各 Agent 预算用量 · 今日 UTC", "ShieldCheck", budgetContent,
    uiButton({ label: "调整预算", action: "navigate", attrs: 'data-view="engines"' }));
  return `<div class="o99-page o99-metrics">
    ${tabs([["cost", "成本与预算"], ["monitor", "Prometheus / Grafana"]], o.metricsTab, "ops99-metrics-tab")}
    <div class="o99-tabpanel" ${o.metricsTab === "cost" ? "" : "hidden"}>
    ${costToolbar(s, o)}
    ${asTable ? budgetPanel : `<div class="o99-cost-grid">
      ${card("每日成本趋势", "Activity", note || chart)}
      ${budgetPanel}
    </div>`}
    ${more("更多详情 · 真实统计", kpis([
      ["范围成本", ready && (!series.runCount || series.reported) ? money(series.total) : "未采集", ready ? `近 ${o.rangeDays} 天 · ${series.reported}/${series.runCount} 条含成本` : "等待用量数据"],
      ["Agent", ready ? String(o.agents.length) : "未采集", ready ? `${o.agents.filter((a) => a.status !== "offline").length} 个在线` : ""],
      ["预算告警", ready && budgetsKnown ? String(alerts.length) : "未采集", ready && alerts.length ? alerts.map(({ agent }) => agent.name).join("、") : ready && budgetsKnown ? "无 ≥80% 预算" : "预算用量未完整读取"],
      ["进行中 Run", ready ? String(inRange.filter((r) => ["queued", "dispatched", "running", "waiting_approval"].includes(r.status)).length) : "未采集", "范围内"],
    ]) + card("Agent 成本排行", "ListChecks", note || (ranking.length
      ? ranking.map((row, i) => `<div class="o99-rowline o99-rank"><span>${i + 1}. ${e(row.name)}</span>
          <small>${row.reported}/${row.runs} 条含成本</small><strong>${cost(row)}</strong></div>`).join("")
      : empty("暂无排行数据"))))}
    </div>
    <section id="ops99-monitor" tabindex="-1" aria-labelledby="ops99-monitor-title" ${o.metricsTab === "monitor" ? "" : "hidden"}>
      <h2 id="ops99-monitor-title">完整性能监控</h2>
      <p class="ui-section-note">监控查询沿用已授权模板；Grafana 面板、实时告警、告警规则、告警接入、服务性能与历史均可切换。</p>
      ${renderWorkbenchPage(s)}
      ${uiButton({ label: "告警运营台", action: "navigate", attrs: 'data-view="healing"' })}
    </section>
    ${mobileBar([["刷新", "refresh"], ["自愈", "navigate", 'data-view="healing"'], ["执行器", "navigate", 'data-view="engines"']])}
  </div>`;
}

function findingDrawer(s, o, row) {
  const replay = repairReplay(row, s.snapshot?.tasks);
  const online = o.agents.filter((a) => a.status !== "offline");
  const blocked = o.busy || s.authRequired || s.authPending || s.pendingAction || s.snapshot?.storage?.status === "read-only";
  const dispatch = row.taskId ? `<p class="ui-section-note">已有修复任务，请在关联任务中继续处理。</p>` : row.status !== "firing"
    ? `<p class="ui-section-note">已恢复，无需派活。</p>`
    : s.mode === "demo"
      ? `<p class="ui-section-note">演示模式不派活。</p>`
      : `<form id="ops99-dispatch-form" class="o99-form" data-id="${e(row.id)}">
          <label>派给 Agent
            <select name="agentId" class="ui-select-input" required>
              <option value="">选择 Agent…</option>
              ${online.map((a) => `<option value="${e(a.id)}" ${o.dispatchAgent === a.id ? "selected" : ""}>${e(a.name)} · ${e(agentStatusLabel(a.status))}</option>`).join("")}
            </select></label>
          ${online.length ? "" : `<p class="ui-section-note">暂无在线 Agent，先在 Agents 页接入。</p>`}
          <label class="o99-check"><input type="checkbox" name="confirm" required>
            确认创建诊断 Run，合并、部署与执行仍须审批</label>
          <p class="ui-section-note">此操作不会关联修复任务或确认告警恢复。需要绑定 Jenkins 构建时，请使用指标页的「告警接入 → 转修复」。</p>
          <div class="o99-actions"><button type="submit" class="ui-button btn primary"
            ${online.length && !blocked ? "" : "disabled"}>${o.busy === "dispatch" ? "派活中…" : "一键派给 Agent"}</button></div>
        </form>`;
  return drawer(row.alertName, `
    ${uiStatus({ label: row.status === "firing" ? "触发中" : "已恢复", tone: row.status === "firing" ? "warning" : "success" })}
    ${props([
      ["级别 / 命名空间", e(`${row.severity} · ${row.namespace}`)],
      ["开始 / 结束", e(`${time(row.startsAt)} / ${row.endsAt ? time(row.endsAt) : "尚未恢复"}`)],
      ["首次 / 最近接收", e(`${time(row.firstSeenAt)} / ${time(row.lastSeenAt)}`)],
      ["投递次数", e(row.deliveries)],
      ["指纹", `<code>${e(row.fingerprint)}</code>`],
      ["关联任务", row.taskId
        ? `${e(row.taskId)} ${uiButton({ label: "查看任务", action: "open-task", variant: "ghost", attrs: `data-id="${e(row.taskId)}"` })}`
        : "未关联"],
    ])}
    <h3>修复记录回放</h3>
    ${replay.events.length ? replay.events.map((event) =>
      `<div class="o99-rowline"><span>${e(findingEvents[event.kind] || event.kind)} ×${e(event.count)}</span><small>${e(time(event.at))}</small></div>`).join("")
      : empty("暂无事件记录")}
    ${replay.task ? `<p class="ui-section-note">关联任务：${e(replay.task.title)}</p>` : ""}
    ${o.dispatchNote ? `<p role="status" class="ui-section-note">${e(o.dispatchNote)}</p>` : ""}
    ${dispatch}`, "ops99-finding-close");
}

export function renderHealing99(s, legacy) {
  const o = ops(s);
  const rows = visibleFindings(o.findings, o.findingFilter);
  const selected = (o.findings?.items || []).find((row) => row.id === o.findingId);
  const firing = (o.findings?.items || []).filter((r) => r.status === "firing").length;
  const body = s.mode === "demo" ? empty("演示模式不读取告警接入记录")
    : o.findingsState === "loading" && !o.findings ? empty("正在读取 findings…")
    : o.findingsState === "error" ? empty("findings 读取失败", o.findingsError)
    : rows.length ? table(["事件", "来源", "级别", "处置建议", "时间", "状态", "操作"], rows.map(row => [
      findingLink(row), e(row.namespace), e(row.severity), row.taskId ? `已关联 ${e(row.taskId)}` : row.status === "firing" ? "核对来源后诊断或转修复" : "以接入恢复事件为准",
      e(time(row.startsAt)), findingBadge(row), uiButton({ label: "处置", action: "ops99-finding", variant: "ghost", attrs: `data-id="${e(row.id)}"` }),
    ]))
    : empty(o.findings?.items?.length ? "没有匹配的 finding" : "暂无告警接入记录",
        o.findings && !o.findings.enabled ? "未配置接入签名，无法接收新告警。" : "");
  const known = s.mode === "live" && o.findingsState === "ready";
  return `<div class="o99-page o99-healing">
    ${tabs([["incidents", "告警 / 事件"], ["postmortem", "处置时间线 / 复盘"], ["alerts", "告警运营台"], ["policy", "修复策略"]], o.healingTab, "ops99-healing-tab")}
    ${kpis([
      ["触发中", known ? String(firing) : "未采集", "当前页 findings"],
      ["已恢复", known ? String((o.findings?.items || []).filter((r) => r.status === "resolved").length) : "未采集", "当前页接入记录"],
      ["已关联任务", known ? String((o.findings?.items || []).filter((r) => r.taskId).length) : "未采集", "当前页"],
      ["在线 Agent", o.superState === "ready" ? String(o.agents.filter((a) => a.status !== "offline").length) : "未采集", "可选诊断 Agent"],
    ])}
    ${namespaceTools(s, o)}
    <section class="o99-tabpanel" ${o.healingTab === "incidents" ? "" : "hidden"}>
    ${card("告警 findings", "ShieldCheck", `${chips(FINDING_FILTERS, o.findingFilter, "ops99-finding-filter")}${body}
      ${findingPager(o)}<p class="ui-section-note">仅统计当前命名空间与当前页。告警不会自动建单；指标页「告警接入」保留 Jenkins 构建转修复及两级审批。</p>
      <a class="ui-button btn" href="#metrics?tab=findings">告警接入 · 转修复</a>`)}
    ${renderRepairRecords(s)}
    </section>
    <section class="o99-tabpanel" ${o.healingTab === "postmortem" ? "" : "hidden"}>${renderFindingTimeline(o)}</section>
    <section class="o99-tabpanel" ${o.healingTab === "alerts" ? "" : "hidden"}>${renderAlertOperations(o)}</section>
    <section class="o99-tabpanel" ${o.healingTab === "policy" ? "" : "hidden"}>${renderRepairPolicy(s, o)}${renderProtectedPaths(s, o)}</section>
    ${selected ? findingDrawer(s, o, selected) : ""}
    ${more("完整自愈（旧视图：关联修复任务 / 需要处理的任务）", legacy(s))}
    ${mobileBar([["刷新", "refresh"], ["指标", "navigate", 'data-view="metrics"'], ["Agents", "navigate", 'data-view="agents"']])}
  </div>`;
}

function renderRepairRecords(s) {
  const associations = repairAssociations(s.snapshot);
  const tasks = new Map((s.snapshot?.tasks || []).map(item => [item.task.id, item]));
  const body = associations.rows.length ? table(["修复任务", "证据", "最近关联", "状态"], associations.rows.map(row => {
    const task = tasks.get(row.taskId);
    const execution = task && workspaceExecution(task, s);
    return [uiButton({ label: task?.title || row.taskId, action: "open-task", variant: "ghost", attrs: `data-id="${e(row.taskId)}"` }),
      e(`${row.count} 条当前项目关联记录`), e(time(row.at)), e(execution?.label || repairStates[row.state] || "未知")];
  })) : empty(associations.available ? "暂无可核对的修复任务关联" : "修复关联待核对");
  return card("自动修复记录", "History", body + `<p class="ui-section-note">关联不等于修复成功；任务详情保留审批、验证、取消、重试与核对操作。</p>`);
}

function renderFindingTimeline(o) {
  const events = (o.findings?.items || []).flatMap(row => (row.events || []).map(event => ({ row, ...event })))
    .sort((a, b) => Date.parse(b.at) - Date.parse(a.at));
  return card("处置时间线 / 复盘", "History", events.length ? `<div class="o99-timeline">${events.map(event =>
    `<article><time>${e(time(event.at))}</time><div>${findingLink(event.row)}<p>${e(findingEvents[event.kind] || event.kind)} ×${e(event.count)}</p></div></article>`).join("")}</div>` + findingPager(o)
    : empty("当前页暂无处置事件", "不补造确认时间、MTTA、MTTR 或复盘结论。"));
}

function renderAlertOperations(o) {
  let content;
  if (o.alertState === "error") content = empty("告警读取失败", o.alertError);
  else if (o.alertState !== "ready") content = empty(o.alertState === "loading" ? "正在读取告警规则与活动实例…" : "等待读取告警规则");
  else {
    const rules = o.alertRules?.items || [];
    const alerts = o.activeAlerts?.items || [];
    content = card("规则管理", "ListChecks", rules.length ? table(["规则", "指标 / 表达式", "持续", "求值健康", "操作"], rules.map(rule => [
      `<strong>${e(rule.name)}</strong><small>${e(rule.group)}</small>`, `<code>${e(rule.expression || "未返回表达式")}</code>`,
      e(Number.isFinite(rule.durationSeconds) ? `${rule.durationSeconds} 秒` : "未知"), e(rule.health || "未知"), unavailable("编辑") + unavailable("启停"),
    ])) : empty("未返回当前命名空间的告警规则"));
    content += card("触发中实例", "Activity", alerts.length ? table(["规则 / 维度", "级别", "状态", "开始时间", "摘要", "操作"], alerts.map(row => [
      e(row.name), e(row.severity || "未提供"), e(row.state), e(time(row.activeAt)), e(row.summary), unavailable("确认 ack") + unavailable("静默"),
    ])) : empty("当前命名空间暂无活动告警"));
    content += `<p class="ui-section-note">只读当前命名空间；活动告警消失不代表已恢复。规则、实例与接入记录按各自来源展示，不按名称自动关联。${o.alertRules?.truncated || o.alertRules?.partial || o.activeAlerts?.truncated ? "上游返回部分结果。" : ""}</p>`;
  }
  return `<p class="o99-capability-note">${e(ALERT_WRITE_UNAVAILABLE)}现有任务路由开关仍在引擎页可用。</p>
    <div class="o99-tools">${["新建规则", "编辑", "启停", "确认 ack", "静默", "通知路由", "测试通知"].map(unavailable).join("")}</div>${content}
    ${card("触发 / 恢复历史", "History", renderFindingTimeline(o))}`;
}

function configDrawer(s, o, agent) {
  const title = `${agent.name} · 模型 / Key`;
  if (o.configState === "loading") return drawer(title, empty("正在读取配置…"), "ops99-config-close");
  if (o.configState === "error") return drawer(title, empty("配置读取失败", o.configError), "ops99-config-close");
  const cfg = o.configByAgent[agent.id] || {};
  const usage = o.usageByAgent[agent.id] || {};
  const b = budgetState(usage, cfg);
  const blocked = o.busy || s.mode !== "live" || s.authRequired || s.authPending || s.pendingAction || s.snapshot?.storage?.status === "read-only";
  return drawer(title, `
    ${props([
      ["状态", e(agentStatusLabel(agent.status))],
      ["Key", cfg.keyMasked ? e(cfg.keyMasked) : b.keyStatus === "revoked" ? "已撤销" : "未配置"],
      ["今日已用 / 累计", e(`${money(usage.dailySpend)} / ${money(usage.costTotal)} · ${usage.runCount ?? "未知"} 个 Run`)],
    ])}
    <form id="ops99-config-form" class="o99-form" data-agent="${e(agent.id)}" data-token="${e(o.configToken)}">
      <label>Provider<input class="ui-input" name="provider" required maxlength="64" value="${e(cfg.provider || "")}"></label>
      <label>模型<input class="ui-input" name="model" required maxlength="128" value="${e(cfg.model || "")}"></label>
      <label>单 Run 预算<input class="ui-input" name="budgetPerRun" type="number" min="0" step="any" value="${e(cfg.budgetPerRun ?? "")}"></label>
      <label>每日预算<input class="ui-input" name="budgetDaily" type="number" min="0" step="any" value="${e(cfg.budgetDaily ?? "")}"></label>
      <label>API Key${cfg.keyMasked ? `（当前 ${e(cfg.keyMasked)}）` : ""}<input class="ui-input" name="apiKey" type="password" autocomplete="off" placeholder="留空不改"></label>
      <div class="o99-actions">
        <button type="submit" class="ui-button btn primary" ${blocked ? "disabled" : ""}>保存</button>
        <button type="button" class="ui-button btn" data-action="ops99-key-rotate" data-id="${e(agent.id)}" ${blocked ? "disabled" : ""}>轮换 Key</button>
        <button type="button" class="ui-button btn" data-action="ops99-key-revoke" data-id="${e(agent.id)}" ${blocked ? "disabled" : ""}>撤销 Key</button>
      </div>
    </form>`, "ops99-config-close");
}

export function renderEngines99(s, legacy) {
  const o = ops(s);
  const rules = s.snapshot?.rules || [];
  const writable = canUpdateRules(s);
  const configAgent = o.agents.find((a) => a.id === o.configAgent);
  const note = superNote(s, o);
  const agentsReady = s.mode === "live" && o.superState === "ready";
  return `<div class="o99-page o99-engines">
    ${tabs([["rules", "路由规则"], ["pool", "模型 / Key 池"], ["limits", "限流 / 熔断"], ["policy", "修复策略"]], o.enginesTab, "ops99-engines-tab")}
    ${kpis([
      ["路由规则", String(rules.length), `${rules.filter((r) => r.enabled).length} 条已启用`],
      ["执行引擎", String(s.snapshot?.engines?.length || 0), "快照配置"],
      ["Agent", agentsReady ? String(o.agents.length) : "未采集", agentsReady ? `${o.agents.filter((a) => a.status !== "offline").length} 个在线` : "等待读取"],
      ["规则开关", writable ? "可写" : "只读", writable ? "服务端配置" : "配置只读"],
    ])}
    <section class="o99-tabpanel" ${o.enginesTab === "rules" ? "" : "hidden"}>
    <div class="o99-tools"><strong>路由模拟</strong>${uiButton({ label: "模拟派活", disabled: true, title: "当前服务没有路由模拟接口，不以真实派活代替模拟。" })}<span class="ui-section-note">暂无路由模拟接口；规则按服务端配置顺序匹配。</span></div>
    ${card("路由规则", "Workflow", rules.length ? table(["顺序", "条件", "路由目标 / 能力", "状态 / 开关", "操作"], rules.map((rule, index) => {
        const processor = describeRuleProcessor(rule);
        return [String(index + 1), e(describeRuleConditions(rule).join("；")), `<strong>${e(rule.name || rule.id)}</strong><small>${e(processor.engine)} · ${e(processor.action)}</small>`,
          uiStatus({ label: rule.enabled ? "启用" : "停用", tone: rule.enabled ? "success" : "neutral" }) +
          uiButton({ label: rule.enabled ? "已启用" : "已停用", action: "toggle-rule", variant: "ghost", disabled: !writable, className: "o99-rule-toggle",
            attrs: `data-id="${e(rule.id)}" role="switch" aria-label="${e(rule.name || rule.id)}" aria-checked="${rule.enabled === true}"` }),
          uiButton({ label: "详情", action: "rule-detail", variant: "ghost", attrs: `data-id="${e(rule.id)}"` })];
      })) : empty("还没有路由规则"))}
    <p class="ui-section-note">开关沿用版本校验保存；新增和编辑规则暂无写接口。审批与受保护路径保持服务端校验。</p>
    ${more("完整路由规则（搜索 / 筛选）", renderRulesPage(s))}
    </section>
    <section class="o99-tabpanel" ${o.enginesTab === "pool" ? "" : "hidden"}>
    ${card("每 Agent 模型 / Key / 预算", "Cpu", note || (o.agents.length ? o.agents.map((agent) => {
        const cfg = o.configByAgent[agent.id];
        const b = budgetState(o.usageByAgent[agent.id], cfg);
        return `<button type="button" class="o99-row" data-action="ops99-config-open" data-id="${e(agent.id)}">
          <span class="o99-row-name">${e(agent.name)}<small>${cfg ? `${e(cfg.provider || "")} / ${e(cfg.model || "")} · Key ${e(cfg.keyMasked || b.keyStatus)}` : "配置未读取"} · 今日 ${money(b.dailySpend)}${b.budgetDaily !== null ? ` / ${money(b.budgetDaily)}` : ""}</small></span>
          ${uiStatus({ label: agentStatusLabel(agent.status), tone: agent.status === "offline" ? "neutral" : "success" })}
        </button>`;
      }).join("") : empty("暂无 Agent", "接入 Agent 后配置模型与 Key。")))}
    </section>
    <section class="o99-tabpanel" ${o.enginesTab === "limits" ? "" : "hidden"}>
      ${card("预算保护 · 今日 UTC", "ShieldCheck", note || (o.agents.length ? o.agents.map(agent => budgetRow({ agent, config: o.configByAgent[agent.id], budget: budgetState(o.usageByAgent[agent.id], o.configByAgent[agent.id]) }, false)).join("") : empty("暂无预算数据")))}
      ${card("限流 / 熔断", "ShieldCheck", props([
        ["失败保护配置", s.snapshot?.safety?.circuitBreaker ? e(JSON.stringify(s.snapshot.safety.circuitBreaker)) : "未配置"],
        ["实时通道 RPM / 熔断状态", "未提供观测接口"],
        ["审批", "诊断、修复与执行沿用现有审批，不自动批准"],
      ]) + uiButton({ label: "半开探活", disabled: true, title: "当前服务没有熔断器重置接口。" }) + uiButton({ label: "修复策略与安全配置", action: "navigate", attrs: 'data-view="safety"' }))}
    </section>
    ${configAgent ? configDrawer(s, o, configAgent) : ""}
    <section class="o99-tabpanel" ${o.enginesTab === "policy" ? "" : "hidden"}>${renderRepairPolicy(s, o)}${renderProtectedPaths(s, o)}</section>
    ${more("完整执行器（旧视图：Worker 观测 / 引擎任务）", legacy(s))}
    ${mobileBar([["刷新", "refresh"], ["Agents", "navigate", 'data-view="agents"'], ["活动", "navigate", 'data-view="activity"']])}
  </div>`;
}

export function renderActivity99(s) {
  const o = ops(s);
  const filters = { ...DEFAULT_ACTIVITY_FILTERS, ...s.activityFilters };
  const facets = activityFacets(s.snapshot);
  const rows = s.snapshot ? opsActivityRows(s.snapshot, filters, o.actor, o.actionKind) : [];
  const selected = rows.find((entry) => entry.id === o.activityId);
  const page = getActivityPage(rows, { page: s.activityPage, pageSize: s.activityPageSize });
  const body = !s.snapshot ? empty("尚未读取操作记录", "连接管理服务后显示。")
    : rows.length ? table(["时间", "事件", "类型", "操作者", ""], page.items.map((entry) => {
        const d = describeActivity(entry);
        return [e(time(entry.at)), e(entry.message || d.label), uiStatus({ label: d.label }), e(d.actor),
          uiButton({ label: "详情", action: "ops99-activity", variant: "ghost", attrs: `data-id="${e(entry.id || "")}"` })];
      })) + renderWorkspacePager(page, "activity", { classic: false })
    : empty("没有匹配的操作记录", "试试其他筛选。");
  const detail = selected ? drawer(describeActivity(selected).label, `
    ${props([
      ["操作者", e(describeActivity(selected).actor)],
      ["动作", `<code>${e(selected.action || "—")}</code>`],
      ["时间", e(time(selected.at))],
      ["级别", e(describeActivity(selected).level.label)],
      ["关联任务", selected.taskId
        ? `${e(selected.taskId)} ${uiButton({ label: "查看任务", action: "open-task", variant: "ghost", attrs: `data-id="${e(selected.taskId)}"` })}` : "—"],
      ["关联规则", e(selected.ruleId || "—")],
    ])}
    <p>${e(selected.message || "未提供消息")}</p>
    <div class="o99-actions">${uiButton({ label: "完整详情", action: "activity-detail", attrs: `data-id="${e(selected.id)}"` })}</div>`,
    "ops99-activity-close") : "";
  const selectOptions = (values, current, label) => `<option value="all">${label}</option>${values.map(value =>
    `<option value="${e(value)}" ${current === value ? "selected" : ""}>${e(value)}</option>`).join("")}`;
  const today = s.snapshot ? opsActivityRows(s.snapshot, { days: 1 }, "all", "all").length : null;
  return `<div class="o99-page o99-activity">
    ${tabs([["audit", "审计日志"]], "audit", "ops99-audit-tab")}
    ${kpis([
      ["今日事件", today === null ? "未采集" : String(today), "当前快照 · 北京时间"],
      ["筛选结果", String(rows.length), "类型 / 操作者 / 关键词"],
      ["操作者", String(facets.actors.length), "人 / Agent"],
      ["审计保留期", "未提供", "服务端未声明"],
    ])}
    <div class="o99-tools o99-audit-tools">
      ${uiSearch({ id: "activity-search", value: filters.query, label: "搜索操作记录", placeholder: "搜索事件…" })}
      ${Object.entries(ACTIVITY_FILTER_FIELDS).map(([key, field]) => uiSelect({ id: `activity-${key}`, value: filters[key], options: field.options, label: field.label })).join("")}
      ${uiButton({ label: "重置筛选", action: "activity-reset", variant: "ghost" })}
      ${uiButton({ label: "导出 CSV", action: "ops99-export-csv", disabled: !rows.length, icon: "Download", variant: "ghost" })}
      ${uiButton({ label: "导出 JSON", action: "ops99-export-json", disabled: !rows.length, variant: "ghost" })}
    </div>
    <form id="ops99-activity-filters" class="o99-tools">
      <label>操作者<select class="ui-select-input" name="actor">${selectOptions(facets.actors, o.actor, "全部人 / Agent")}</select></label>
      <label>动作<select class="ui-select-input" name="actionKind">${selectOptions(facets.actions, o.actionKind, "全部动作")}</select></label>
      <button type="submit" class="ui-button btn">应用</button>
      ${uiButton({ label: "清除操作者 / 动作", action: "ops99-activity-reset", variant: "ghost" })}
    </form>
    <section aria-label="审计流">${body}</section>
    ${detail}
    ${more("完整操作记录 · 范围与导出", activityScopeSummary(activitySources(s.snapshot)) +
      '<p class="ui-section-note">导出包含所有筛选结果，超出当前页的记录也会导出。CSV 为本次可见快照；服务端未提供签名审计导出。</p>')}
    ${mobileBar([["导出 CSV", "ops99-export-csv"], ["刷新", "refresh"], ["指标", "navigate", 'data-view="metrics"']])}
  </div>`;
}
