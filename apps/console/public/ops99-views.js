// Ops group views (HUB-UI-07-C / #99), in the existing Hub workbench
// style: 13-14px, light-grey ground, white rounded cards, KPI dividers,
// small icons, selected = pale blue-grey. Legacy views stay reachable in
// the展开 below so no existing function is dropped.
import { escapeHtml as e } from "./model.js";
import { icon } from "./icons.js";
import { uiButton, uiEmpty, uiStatus } from "./ui.js";
import { renderWorkbenchPage } from "./workbench-views.js";
import { workbenchScope } from "./workbench-model.js";
import { table } from "./workbench-view-kit.js";
import { renderActivityPage, renderRulesPage } from "./administration-views.js";
import {
  describeActivity, describeRuleConditions, describeRuleProcessor,
  canUpdateRules, DEFAULT_ACTIVITY_FILTERS,
} from "./administration-model.js";
import { agentStatusLabel } from "./collab-model.js";
import { findingEvents } from "./monitoring-findings.js";
import { currentWorkspace } from "./workspace97-model.js";
import {
  FINDING_FILTERS, RANGE_DAYS, activityFacets, agentRanking, budgetState,
  costSeries, initialOps99State, money, opsActivityRows, repairReplay,
  runsInRange, visibleFindings,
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

function superNote(s, o) {
  if (s.mode === "demo") return empty("演示模式不读取 SuperAgent 用量", "切到真实服务后显示成本与预算。");
  if (o.superState === "loading" && !o.agents.length) return empty("正在读取…");
  if (o.superState === "error") return empty("读取失败", o.superError);
  return "";
}

/* ---------------- Metrics ---------------- */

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
    <h2>成本与预算</h2>
    ${chips(RANGE_DAYS, o.rangeDays, "ops99-range")}
    <div class="o99-switch" role="group" aria-label="成本与预算视图">
      ${[["chart", "图表"], ["table", "表格"]].map(([value, label]) =>
        `<button type="button" id="ops99-${value}" data-action="ops99-cost-view"
          data-value="${value}" aria-pressed="${o.costView === value}">${label}</button>`).join("")}
    </div>
    ${uiButton({ label: "刷新", action: "refresh", icon: "RefreshCw", loading: s.refreshing })}
    ${uiButton({ label: "Prometheus / Grafana", action: "ops99-monitor", attrs: 'aria-controls="ops99-monitor"' })}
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
    ${costToolbar(s, o)}
    ${asTable ? budgetPanel : `<div class="o99-cost-grid">
      ${card("每日成本趋势", "Activity", note || chart)}
      ${budgetPanel}
    </div>`}
    ${kpis([
      ["范围成本", ready && (!series.runCount || series.reported) ? money(series.total) : "未采集", ready ? `近 ${o.rangeDays} 天 · ${series.reported}/${series.runCount} 条含成本` : "等待用量数据"],
      ["Agent", ready ? String(o.agents.length) : "未采集", ready ? `${o.agents.filter((a) => a.status !== "offline").length} 个在线` : ""],
      ["预算告警", ready && budgetsKnown ? String(alerts.length) : "未采集", ready && alerts.length ? alerts.map(({ agent }) => agent.name).join("、") : ready && budgetsKnown ? "无 ≥80% 预算" : "预算用量未完整读取"],
      ["进行中 Run", ready ? String(inRange.filter((r) => ["queued", "dispatched", "running", "waiting_approval"].includes(r.status)).length) : "未采集", "范围内"],
    ])}
    <section id="ops99-monitor" tabindex="-1" aria-labelledby="ops99-monitor-title">
      <h2 id="ops99-monitor-title">完整性能监控</h2>
      ${renderWorkbenchPage(s)}
    </section>
    ${card("Agent 成本排行", "ListChecks", note || (ranking.length
      ? ranking.map((row, i) => `<div class="o99-rowline o99-rank"><span>${i + 1}. ${e(row.name)}</span>
          <small>${row.reported}/${row.runs} 条含成本</small><strong>${cost(row)}</strong></div>`).join("")
      : empty("暂无排行数据")))}
    ${mobileBar([["刷新", "refresh"], ["自愈", "navigate", 'data-view="healing"'], ["执行器", "navigate", 'data-view="engines"']])}
  </div>`;
}

/* ---------------- Healing ---------------- */

function findingDrawer(s, o, row) {
  const replay = repairReplay(row, s.snapshot?.tasks);
  const online = o.agents.filter((a) => a.status !== "offline");
  const dispatch = row.status !== "firing"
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
            确认派活（走 superagent 派活接口，预算/Key 门禁由服务端校验）</label>
          <div class="o99-actions"><button type="submit" class="ui-button btn primary"
            ${online.length && !o.busy ? "" : "disabled"}>${o.busy === "dispatch" ? "派活中…" : "一键派给 Agent"}</button></div>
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
    : rows.length ? rows.map((row) => `
        <button type="button" class="o99-row ${selected?.id === row.id ? "is-on" : ""}"
          data-action="ops99-finding" data-id="${e(row.id)}">
          <span class="o99-row-name">${e(row.alertName)}<small>${e(row.severity)} · ${e(row.namespace)} · ${e(time(row.startsAt))}</small></span>
          ${uiStatus({ label: row.taskId ? "已关联任务" : row.status === "firing" ? "触发中" : "已恢复",
            tone: row.status === "firing" && !row.taskId ? "warning" : "success" })}
        </button>`).join("")
    : empty(o.findings?.items?.length ? "没有匹配的 finding" : "暂无告警接入记录",
        o.findings && !o.findings.enabled ? "未配置接入签名，无法接收新告警。" : "");
  return `<div class="o99-page">
    ${kpis([
      ["触发中", String(firing), "当前页 findings"],
      ["已恢复", String((o.findings?.items || []).filter((r) => r.status === "resolved").length), "当前页"],
      ["已关联任务", String((o.findings?.items || []).filter((r) => r.taskId).length), "当前页"],
      ["在线 Agent", String(o.agents.filter((a) => a.status !== "offline").length), "可派活"],
    ])}
    ${card("告警 findings", "ShieldCheck", `${chips(FINDING_FILTERS, o.findingFilter, "ops99-finding-filter")}${body}
      <p class="ui-section-note">来源 monitoring/findings（第一页）；转修复走 Jenkins 构建的旧流程保留在指标页旧视图。</p>`)}
    ${selected ? findingDrawer(s, o, selected) : ""}
    ${more("完整自愈（旧视图：关联修复任务 / 需要处理的任务）", legacy(s))}
    ${mobileBar([["刷新", "refresh"], ["指标", "navigate", 'data-view="metrics"'], ["Agents", "navigate", 'data-view="agents"']])}
  </div>`;
}

/* ---------------- Engines ---------------- */

function configDrawer(s, o, agent) {
  const title = `${agent.name} · 模型 / Key`;
  if (o.configState === "loading") return drawer(title, empty("正在读取配置…"), "ops99-config-close");
  if (o.configState === "error") return drawer(title, empty("配置读取失败", o.configError), "ops99-config-close");
  const cfg = o.configByAgent[agent.id] || {};
  const usage = o.usageByAgent[agent.id] || {};
  const b = budgetState(usage, cfg);
  return drawer(title, `
    ${props([
      ["状态", e(agentStatusLabel(agent.status))],
      ["Key", cfg.keyMasked ? e(cfg.keyMasked) : b.keyStatus === "revoked" ? "已撤销" : "未配置"],
      ["今日已用 / 累计", e(`${money(usage.dailySpend ?? 0)} / ${money(usage.costTotal ?? 0)} · ${usage.runCount ?? 0} 个 Run`)],
    ])}
    <form id="ops99-config-form" class="o99-form" data-agent="${e(agent.id)}">
      <label>Provider<input class="ui-input" name="provider" required maxlength="64" value="${e(cfg.provider || "")}"></label>
      <label>模型<input class="ui-input" name="model" required maxlength="128" value="${e(cfg.model || "")}"></label>
      <label>单 Run 预算<input class="ui-input" name="budgetPerRun" type="number" min="0" step="any" value="${e(cfg.budgetPerRun ?? "")}"></label>
      <label>每日预算<input class="ui-input" name="budgetDaily" type="number" min="0" step="any" value="${e(cfg.budgetDaily ?? "")}"></label>
      <label>API Key${cfg.keyMasked ? `（当前 ${e(cfg.keyMasked)}）` : ""}<input class="ui-input" name="apiKey" type="password" autocomplete="off" placeholder="留空不改"></label>
      <div class="o99-actions">
        <button type="submit" class="ui-button btn primary" ${o.busy || s.mode === "demo" ? "disabled" : ""}>保存</button>
        <button type="button" class="ui-button btn" data-action="ops99-key-rotate" data-id="${e(agent.id)}" ${o.busy ? "disabled" : ""}>轮换 Key</button>
        <button type="button" class="ui-button btn" data-action="ops99-key-revoke" data-id="${e(agent.id)}" ${o.busy ? "disabled" : ""}>撤销 Key</button>
      </div>
    </form>`, "ops99-config-close");
}

export function renderEngines99(s, legacy) {
  const o = ops(s);
  const rules = s.snapshot?.rules || [];
  const writable = canUpdateRules(s);
  const configAgent = o.agents.find((a) => a.id === o.configAgent);
  const note = superNote(s, o);
  return `<div class="o99-page">
    ${kpis([
      ["路由规则", String(rules.length), `${rules.filter((r) => r.enabled).length} 条已启用`],
      ["执行引擎", String(s.snapshot?.engines?.length || 0), "快照配置"],
      ["Agent", String(o.agents.length), `${o.agents.filter((a) => a.status !== "offline").length} 个在线`],
      ["规则开关", writable ? "可写" : "只读", writable ? "服务端配置" : "配置只读"],
    ])}
    ${card("路由规则", "Workflow", rules.length ? rules.map((rule) => {
        const processor = describeRuleProcessor(rule);
        return `<div class="o99-rule">
          <div class="o99-rowline"><span><strong>${e(rule.name || rule.id)}</strong>
            <small>${e(describeRuleConditions(rule).join("；"))} → ${e(processor.engine)} · ${e(processor.action)}</small></span>
            ${uiButton({ label: rule.enabled ? "已启用" : "已停用", action: "toggle-rule", variant: "ghost",
              disabled: !writable, attrs: `data-id="${e(rule.id)}" role="switch" aria-checked="${rule.enabled === true}"` })}
            ${uiButton({ label: "详情", action: "rule-detail", variant: "ghost", attrs: `data-id="${e(rule.id)}"` })}
          </div></div>`;
      }).join("") : empty("还没有路由规则"))}
    ${card("每 Agent 模型 / Key / 预算", "Cpu", note || (o.agents.length ? o.agents.map((agent) => {
        const cfg = o.configByAgent[agent.id];
        const b = budgetState(o.usageByAgent[agent.id], cfg);
        return `<button type="button" class="o99-row" data-action="ops99-config-open" data-id="${e(agent.id)}">
          <span class="o99-row-name">${e(agent.name)}<small>${cfg ? `${e(cfg.provider || "")} / ${e(cfg.model || "")} · Key ${e(cfg.keyMasked || b.keyStatus)}` : "未配置模型"} · 今日 ${money(b.dailySpend)}${b.budgetDaily !== null ? ` / ${money(b.budgetDaily)}` : ""}</small></span>
          ${uiStatus({ label: agentStatusLabel(agent.status), tone: agent.status === "offline" ? "neutral" : "success" })}
        </button>`;
      }).join("") : empty("暂无 Agent", "接入 Agent 后配置模型与 Key。")))}
    ${configAgent ? configDrawer(s, o, configAgent) : ""}
    ${more("完整路由规则（旧视图：搜索 / 筛选）", renderRulesPage(s))}
    ${more("完整执行器（旧视图：Worker 观测 / 引擎任务）", legacy(s))}
    ${mobileBar([["刷新", "refresh"], ["Agents", "navigate", 'data-view="agents"'], ["活动", "navigate", 'data-view="activity"']])}
  </div>`;
}

/* ---------------- Activity ---------------- */

export function renderActivity99(s) {
  const o = ops(s);
  const filters = { ...DEFAULT_ACTIVITY_FILTERS, ...s.activityFilters };
  const facets = activityFacets(s.snapshot);
  const rows = s.snapshot ? opsActivityRows(s.snapshot, filters, o.actor, o.actionKind) : [];
  const selected = rows.find((entry) => entry.id === o.activityId);
  const actorChips = [["all", "全部人/Agent"], ...facets.actors.slice(0, 12).map((a) => [a, a])];
  const actionChips = [["all", "全部动作"], ...facets.actions.slice(0, 12).map((a) => [a, a])];
  const body = !s.snapshot ? empty("尚未读取操作记录", "连接管理服务后显示。")
    : rows.length ? rows.slice(0, 50).map((entry) => {
        const d = describeActivity(entry);
        return `<button type="button" class="o99-row ${selected?.id === entry.id ? "is-on" : ""}"
          data-action="ops99-activity" data-id="${e(entry.id || "")}">
          <span class="o99-row-name">${icon(d.icon, 14)} ${e(d.label)}<small>${e(d.actor)} · ${e(time(entry.at))}${entry.taskId ? ` · ${e(entry.taskId)}` : ""}</small></span>
          ${uiStatus({ label: d.level.label, tone: d.level.tone })}
        </button>`;
      }).join("") + (rows.length > 50 ? `<p class="ui-section-note">显示前 50 条，共 ${rows.length} 条；导出包含全部筛选结果。</p>` : "")
    : empty("没有匹配的操作记录", "试试其他筛选。");
  const detail = selected ? drawer(describeActivity(selected).label, `
    ${props([
      ["操作者", e(describeActivity(selected).actor)],
      ["动作", `<code>${e(selected.action || "—")}</code>`],
      ["时间", e(time(selected.at))],
      ["级别", e(describeActivity(selected).level.label)],
      ["关联任务", selected.taskId
        ? `${e(selected.taskId)} ${uiButton({ label: "查看任务", action: "open-task", variant: "ghost", attrs: `data-id="${e(selected.taskId)}"` })}` : "—"],
      ["关联规则", selected.ruleId || "—"],
    ])}
    <p>${e(selected.message || "未提供消息")}</p>
    <div class="o99-actions">${uiButton({ label: "完整详情", action: "activity-detail", attrs: `data-id="${e(selected.id)}"` })}</div>`,
    "ops99-activity-close") : "";
  return `<div class="o99-page">
    ${kpis([
      ["筛选结果", String(rows.length), "当前快照范围"],
      ["操作者", String(facets.actors.length), "人 / Agent"],
      ["动作种类", String(facets.actions.length), "结构化 action"],
      ["导出", "CSV", "全部筛选结果"],
    ])}
    ${card("审计流", "History", `
      ${chips(actorChips, o.actor, "ops99-actor")}
      ${chips(actionChips, o.actionKind, "ops99-action-kind")}
      ${body}
      <div class="o99-actions">
        <button type="button" class="ui-button btn primary" data-action="ops99-export-csv" ${rows.length ? "" : "disabled"}>导出 CSV</button>
        ${uiButton({ label: "导出 JSON（旧）", action: "administration-export", disabled: !rows.length })}
      </div>
      <p class="ui-section-note">范围为当前快照可见记录（同旧视图口径），不是全组织完整审计；类别/级别/时间/搜索筛选在旧视图内，CSV 按当前全部筛选生成。</p>`)}
    ${detail}
    ${more("完整操作记录（旧视图：搜索 / 类别 / 级别 / 时间 / 分页）", renderActivityPage(s))}
    ${mobileBar([["导出 CSV", "ops99-export-csv"], ["刷新", "refresh"], ["指标", "navigate", 'data-view="metrics"']])}
  </div>`;
}
