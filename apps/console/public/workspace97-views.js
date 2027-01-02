// Minimalist workspace views (HUB-UI-07-A / #97): decision line first,
// secondary detail in drawers/<details>. Reuses existing controllers/actions.
import { escapeHtml as e, formatDuration } from "./model.js";
import { renderTaskEvidence } from "./task-feedback.js";
import { renderChanges, renderHistory } from "./approval-views.js";
import { icon } from "./icons.js";
import { getApprovalFlow } from "./approvals.js";
import { renderTaskLayouts, renderTaskPage } from "./task-views.js";
import { taskTypes } from "./v20/api/contract.generated.js";
import { renderStudioDashboard, reportTrend } from "./dashboard.js";
import { renderRequirements } from "./workbench-requirements.js";
import { renderPool } from "./requirement-pool.js";
import { initialWorkbench, workbenchScope } from "./workbench-model.js";
import {
  approvalHistory, blockedReason, displayStatus,
  overviewStats, pendingApprovals, priorityLabel,
  statusLabel97, currentWorkspace, workspaceSummary,
} from "./workspace97-model.js";

const time = (v) => {
  const d = new Date(v);
  return Number.isNaN(+d) ? "—" : new Intl.DateTimeFormat("zh-CN", {
    timeZone: "Asia/Shanghai", month: "2-digit", day: "2-digit",
    hour: "2-digit", minute: "2-digit", hour12: false }).format(d);
};
const empty = (title, hint = "") =>
  `<div class="ws97-empty"><p>${e(title)}</p>${hint ? `<small>${e(hint)}</small>` : ""}</div>`;
const navBtn = (label, view, attrs = "") =>
  `<button type="button" class="ws97-link" data-action="navigate" data-view="${view}" ${attrs}>${e(label)}</button>`;
const mobileBar = (items) => `<nav class="ws97-mobilebar" aria-label="主操作">
  ${items.map(([label, action, attrs = ""]) =>
    `<button type="button" data-action="${action}" ${attrs}>${label}</button>`).join("")}</nav>`;
const taskBtn = (item, label) =>
  `<button type="button" class="ws97-row-main" data-action="ws97-task-open" data-id="${e(item.task.id)}">${label}</button>`;

const taskCostCoverage = today => today.reported
  ? `已上报 ${today.reported}/${today.total} 项`
  : today.total ? "暂无费用上报" : "今日暂无新任务";

function decisionLine({ decision: d, today }) {
  const cell = (label, value, view, alert, hint = "") =>
    `<button type="button" class="ws97-decision ${alert ? "is-alert" : ""}" ${hint ? `title="${e(hint)}"` : ""} data-action="navigate" data-view="${view}">
      <span>${e(label)}</span><strong>${e(value)}</strong></button>`;
  return `<section class="ws97-decisions" aria-label="决策行">
    ${cell("待审批", d.pending, "approvals", d.pending > 0)}
    ${cell("阻塞", d.blocked, "tasks", d.blocked > 0)}
    ${cell(d.onlineKnown ? "Agent 在线" : "引擎可用", d.online, "agents")}
    ${cell("预算告警", "未采集", "agents")}
    ${cell("六环完整度", `${d.completeness}%`, "overview")}
    ${cell("今日新任务费用", today.amount, "metrics", false, `${taskCostCoverage(today)} · 沿用来源单位`)}
  </section>`;
}

function ringPanel(d, screen = false) {
  return `<section class="ws97-card ws97-rings" aria-label="六环完整度">
    <h2>六环完整度 · ${d.completeness}%
      ${screen ? "" : '<button class="ws97-link" type="button" data-action="ws97-report-screen" id="report-open">进入大屏</button>'}</h2>
    ${d.rings.map(r => `<div class="ws97-ring"><span>${e(r.name)}</span>
      <span class="ws97-bar" role="img" aria-label="${e(r.name)} ${r.score}%"><i style="width:${r.score}%"></i></span>
      <b title="${r.present}/${r.total} 项证据">${r.score}%</b></div>`).join("")}
    <p class="ws97-hint">按快照信号估算，每环 3 项证据，非服务端评估。 ${navBtn("雷达详情 →", "radar")}</p></section>`;
}

function attentionPanel({ approvals, blockers }, screen = false) {
  const items = (list, approval) => list.map(item => {
    const action = approval ? "select-approval" : screen ? "open-task" : "ws97-task-open";
    const label = approval ? "待审批" : blockedReason(item);
    return `<button type="button" data-action="${action}" data-id="${e(item.task.id)}" class="ws97-focus-item" title="${e(item.title)} · ${e(label)}">
      <span>${e(item.title || item.task.id)}</span><small>${e(label)}</small></button>`;
  }).join("");
  return `<section class="ws97-card ws97-attention" aria-label="待审批与阻塞">
    <h2>待审批 / 阻塞 ${navBtn("去群聊 →", "rooms")}</h2>
    ${items(approvals.slice(0, 2), true) || empty("暂无待审批任务")}
    ${approvals.length > 2 ? navBtn(`全部 ${approvals.length} 项待审批 →`, "approvals") : ""}
    <h3>阻塞清单</h3>
    ${items(blockers.slice(0, 2), false) || empty("无阻塞", "失败或待核对任务会出现在这里")}
    ${blockers.length > 2 ? `<details><summary>更多阻塞（${blockers.length - 2}）</summary>
      ${items(blockers.slice(2, 6), false)}${blockers.length > 6 ? navBtn(`查看全部 ${blockers.length} 项`, "tasks") : ""}</details>` : ""}
  </section>`;
}

function activityPanel(activity) {
  return `<section class="ws97-card ws97-activity" aria-label="最近活动">
    <h2>最近活动 ${navBtn("全部操作记录 →", "activity")}</h2>
    ${activity.length ? activity.map(a => `<div class="ws97-row"><span class="ws97-row-main is-static">
      <span class="ws97-row-title">${e(a.message || a.action || "活动")}</span>
      <small>${e(a.actor || "")}</small></span><span class="ws97-row-side">${time(a.at)}</span></div>`).join("")
      : empty("暂无活动记录")}</section>`;
}

function budgetPanel({ decision: { cost }, costRanking, today }) {
  return `<section class="ws97-card ws97-budget" aria-label="成本预算">
    <h2>成本预算 ${navBtn("指标页 →", "metrics")}</h2>
    <p>今日新任务费用 ${e(today.amount)} · ${taskCostCoverage(today)}</p>
    <p>Agent 累计 ${e(cost.agentCost)} · Run ${e(cost.runCost)} · 任务 ${e(cost.taskCost)}</p>
    <p class="ws97-hint">${cost.blockedRuns === null ? "Run 状态未读取" : `Run 阻塞 ${cost.blockedRuns} · 待审批 ${cost.waitingRuns}`}</p>
    <p class="ws97-hint">预算告警、按模型计费未采集。预算上限在 Agents 页按 Agent 配置。</p>
    <h3>Agent 累计成本</h3>
    ${costRanking.length ? costRanking.map(row => `<div class="ws97-ring"><span title="${e(row.label)}">${e(row.label)}</span>
      <span class="ws97-bar"><i style="width:${costRanking[0].cost ? row.cost / costRanking[0].cost * 100 : 0}%"></i></span><b>${e(row.cost)}</b></div>`).join("")
      : empty("未采集")}
    <p class="ws97-hint">Agent 账面累计值，不按所选任务周期拆分。各项费用沿用来源单位。</p>
  </section>`;
}

function workerPanel(w) {
  const errorRate = w.terminals ? `${Number((w.errors * 100 / w.terminals).toFixed(2))}%` : "未采集";
  return `<section class="ws97-card ws97-worker" aria-label="AI 指标速览">
    <h2>AI 指标速览 ${navBtn("AI 指标 →", "ai-metrics")}</h2>
    <dl>${[["调用开始事件", w.starts || "未采集"], ["合计 Token", w.reports ? `${w.tokens}（${w.reports} 条上报）` : "未采集"],
      ["P95 延迟", w.valid ? `${w.p95} ms` : "未采集"], ["终态错误率", errorRate]]
      .map(([name, value]) => `<div><dt>${name}</dt><dd>${value}</dd></div>`).join("")}</dl>
    <p class="ws97-hint">周期内创建任务的 Worker 观测 · 有效耗时 / 全部终态 ${w.valid}/${w.terminals}。仅计模型返回和错误，P95 取升序第 ⌈95% × 有效数⌉ 项。</p></section>`;
}

// The pause controller retains the snapshot but drops the separate collaboration summary.
const displayedAgents = new WeakMap();

export function overviewReports(s, st = overviewStats(s.snapshot, workspaceSummary(s), s.reportTime ?? Date.now(), s.days)) {
  const { decision: d, today, week } = st;

  const dist = (rows, total, emptyText) => rows.length
    ? rows.map((r) => `<div class="ws97-ring"><span title="${e(r.label)}">${e(r.label)}</span>
        <span class="ws97-bar" role="img" aria-label="${e(r.label)} ${r.count}"><i style="width:${total ? Math.round((r.count / total) * 100) : 0}%"></i></span>
        <b>${r.count}</b></div>`).join("")
    : empty(emptyText);
  const maxCost = Math.max(0, ...st.periodCosts.map((r) => r.cost));
  const costs = st.periodCosts.length
    ? st.periodCosts.map((r) => `<div class="ws97-ring"><span title="${e(r.label)}">${e(r.label)}</span>
        <span class="ws97-bar" role="img" aria-label="${e(r.label)} ${r.cost}"><i style="width:${maxCost ? Math.round((r.cost / maxCost) * 100) : 0}%"></i></span>
        <b>${e(r.cost)}</b></div>`).join("")
    : empty("当前周期未采集任务费用");
  const statusRows = Object.entries(st.statusCounts)
    .map(([label, count]) => ({ label: statusLabel97(label), count }))
    .sort((a, b) => b.count - a.count);
  const report = `<section class="ws97-report" aria-label="项目数字报表">
    <p class="ws97-hint ws97-range">${e(st.days[0].key)} 至 ${e(st.days.at(-1).key)} · 北京时间 · 当前项目可见任务，按创建日期统计</p>
    ${reportTrend(st)}
    <section class="ws97-card ws97-failures" aria-label="失败分布">
      <h2>失败分布（共 ${st.failureTotal}） ${navBtn("测试 →", "tests")}</h2>
      ${dist(st.failures, st.failureTotal, "无失败")}
      <p class="ws97-hint">按错误码或任务类型分组，展示前六项。</p>
      ${week.failed ? '<button type="button" class="ws97-link" data-action="dashboard-filter" data-dimension="status" data-value="failed">查看失败任务 →</button>' : ""}
    </section>
    <section class="ws97-card ws97-costs" aria-label="成本排行"><h2>成本排行 ${navBtn("指标页 →", "metrics")}</h2>${costs}
      <p class="ws97-hint">当前周期 ${st.costCount}/${st.total} 项任务上报费用，显示前六项；沿用来源单位。</p></section>
    <section class="ws97-card ws97-statuses" aria-label="状态分布"><h2>状态分布 ${navBtn("任务 →", "tasks")}</h2>
      ${dist(statusRows, st.total, "暂无任务")}
      <p class="ws97-hint">待审批单列 · 平均任务耗时 ${e(formatDuration(week.averageDurationMs))}</p></section>
    ${workerPanel(st.worker)}
  </section>`;
  const paused = s.reportTime != null;
  if (!s.reportScreen && !paused) return report;
  if (!paused) displayedAgents.set(s.snapshot, d.onlineKnown ? d.online : null);
  const agents = displayedAgents.get(s.snapshot);
  const refresh = paused ? "已暂停" : s.mode === "live" ? "自动刷新 · 15 秒轮询" : "演示快照";
  const metrics = [
    ["待审批", d.pending, "待审批任务数"],
    ["阻塞", d.blocked, "失败或待核对"],
    agents == null ? ["引擎可用", d.online, "空闲或运行中"] : ["Agent 在线", agents, "协作摘要"],
    ["今日新任务费用", today.amount, taskCostCoverage(today)],
    ["任务成功率", st.weekSuccessRate == null ? "—" : `${st.weekSuccessRate}%`, `完成 ${week.completed} · 失败 ${week.failed}`],
    ["六环完整度", `${d.completeness}%`, "快照信号估算"],
  ];
  return `<div class="ws97-live">
    <span>${refresh} · 快照 ${time(s.snapshot.generatedAt)} 北京时间</span>
    ${paused ? "" : `<button type="button" class="ws97-link" data-action="refresh" ${s.refreshing || s.loading ? "disabled" : ""}>${s.refreshing ? "刷新中…" : "立即刷新"}</button>`}
    </div>
    <dl class="ws97-report-totals">${metrics.map(([label, value, hint]) =>
      `<div><dt>${label}</dt><dd>${e(value)}</dd><dd>${e(hint)}</dd></div>`).join("")}</dl>
    <div class="ws97-wall">${report}${ringPanel(d, true)}${attentionPanel(d, true)}${activityPanel(st.activity)}</div>`;
}

export function renderOverview97(state) {
  if (!state.snapshot) return empty("尚未连接管理服务", "连接后显示决策行与阻塞清单");
  const s = overviewStats(state.snapshot, workspaceSummary(state), Date.now(), state.days);
  return `<div class="ws97-page ws97-overview">
    ${decisionLine(s)}
    <div class="ws97-grid">
      ${ringPanel(s.decision)}
      ${attentionPanel(s.decision)}
    </div>
    ${taskDrawer(state)}
    ${overviewReports(state, s)}
    <div class="ws97-grid">
      <section class="ws97-card" aria-label="优先级队列"><h2>优先级队列 ${navBtn("任务 →", "tasks")}</h2>
        ${s.queue.length ? s.queue.map(item => `<div class="ws97-row">${taskBtn(item,
          `<span class="ws97-row-title">${e(item.title)}</span><small>${e(item.task.id)} · ${e(priorityLabel(item.task.priority))}优先级 · ${e(statusLabel97(displayStatus(item)))}</small>`)}
          <span class="ws97-row-side">${time(item.task.metadata?.createdAt)}</span></div>`).join("")
          : empty("队列为空", "待审批/运行/排队任务按优先级排在这里")}</section>
      ${budgetPanel(s)}
    </div>
    ${activityPanel(s.activity)}
    ${mobileBar([["待审批", "navigate", 'data-view="approvals"'],
      ["任务", "navigate", 'data-view="tasks"'], ["发起巡检", "new-task",
        state.snapshot.capabilities?.trigger && !state.pendingAction && !state.authRequired ? "" : "disabled"]])}
    <details class="ws97-details"><summary>完整概览（趋势/状态/类型/引擎，旧视图）</summary>
      ${renderStudioDashboard(state)}</details>
  </div>`;
}

function evidenceChain(item) {
  const changes = item.result?.changes || {};
  const repo = item.task.payload?.repo || "";
  const link = (label, path, ok) => ok && repo
    ? `<a href="https://github.com/${e(repo)}/${path}" target="_blank" rel="noopener noreferrer">${label}</a>` : "";
  const links = [
    link(`PR #${changes.pr}`, `pull/${changes.pr}`, Number.isSafeInteger(changes.pr)),
    link(`Issue #${changes.issue}`, `issues/${changes.issue}`, Number.isSafeInteger(changes.issue)),
    link("Commit", `commit/${changes.commit}`, typeof changes.commit === "string"),
  ].filter(Boolean).join(" · ");
  return `<h3>证据链</h3>
    ${renderTaskEvidence(item)}
    <h3>关联 PR / Issue</h3><p>${links || '<span class="ws97-hint">未关联</span>'}</p>
    <h3>成本</h3><p>${item.result?.cost != null || item.cost != null
      ? e(String(item.result?.cost ?? item.cost)) : '<span class="ws97-hint">快照未提供单任务成本</span>'}</p>`;
}

export function taskDrawer(s) {
  const ws = currentWorkspace(s, "workspace97");
  const id = ws?.drawerTaskId;
  const item = s.snapshot?.tasks?.find((t) => t.task.id === id);
  if (!item) return "";
  const status = displayStatus(item);
  const can = (k) => s.snapshot.capabilities?.[k] && !s.pendingAction && !s.authRequired;
  const actions = status === "review"
    ? `<button type="button" class="btn btn-primary" data-action="select-approval" data-id="${e(id)}">打开审批</button>`
    : ["pending", "running"].includes(status)
      ? `<button type="button" class="btn" data-action="task-action" data-command="cancel" data-id="${e(id)}" ${can("cancel") ? "" : "disabled"}>取消任务</button>`
      : ["failed", "cancelled"].includes(status)
        ? `<button type="button" class="btn btn-primary" data-action="task-action" data-command="retry" data-id="${e(id)}" ${can("retry") ? "" : "disabled"}>重新尝试</button>`
        : "";
  const tab = ["detail", "history", "changes", "files"].includes(ws?.drawerTab) ? ws.drawerTab : "detail";
  const files = [...new Set([...(item.diff || []).map(file => file.path),
    ...(item.result?.changes?.files || [])].filter(path => typeof path === "string"))];
  const content = tab === "changes" ? renderChanges(item)
    : tab === "history" ? renderHistory(getApprovalFlow(item))
    : tab === "files" ? `<h3>记录的文件</h3><p class="ws97-hint">仅展示候选变更与任务回执中的文件，尚未接入仓库文件浏览。</p>
      ${files.length ? `<ul class="ws97-files">${files.map(path => `<li><code>${e(path)}</code></li>`).join("")}</ul>` : empty("尚未上报文件")}`
    : `    <h3>修复过程</h3>
    ${item.trace?.length ? item.trace.map((t) => `<div class="ws97-step"><span>${e(statusLabel97(t.status))}</span>
      <div><p>${e(t.title)}</p>${t.detail ? `<small>${e(t.detail)}</small>` : ""}</div>
      <small>${t.durationMs != null ? formatDuration(t.durationMs) : ""}</small></div>`).join("")
      : empty("还没有执行步骤")}
    ${evidenceChain(item)}
`;
  return `<aside class="ws97-drawer" aria-label="任务详情抽屉">
    <div class="ws97-drawer-head"><b>${e(item.title)}</b>
      <button type="button" class="ui-icon-button icon-button" data-action="ws97-task-close" aria-label="返回"><span class="ws97-drawer-back">‹ 返回</span>${icon("X", 16)}</button></div>
    <p class="ws97-hint">${e(id)} · ${e(statusLabel97(status))} · ${e(priorityLabel(item.task.priority))}优先级 ·
      ${e(item.task.payload?.branch || "")} · ${time(item.task.metadata?.createdAt)}</p>
    <div class="ws97-inspector-tabs" role="tablist" aria-label="任务检查器">
      ${[["detail", "详情"], ["history", "历史"], ["changes", "变更"], ["files", "文件"]].map(([value, label]) =>
        `<button type="button" role="tab" data-action="ws97-task-tab" data-id="${e(id)}" data-tab="${value}" aria-selected="${tab === value}">${label}</button>`).join("")}
    </div>
    <div class="ws97-inspector-content" role="tabpanel" aria-label="${{ detail: "详情", history: "历史", changes: "变更", files: "文件" }[tab]}">${content}</div>
    <div class="ws97-row-actions">${actions}
      <button type="button" class="btn" data-action="open-task" data-id="${e(id)}">完整详情（diff/日志）</button></div>
  </aside>`;
}

export function renderTasks97(s) {
  if (!s.snapshot) return empty("尚未连接管理服务");
  const layoutToggle = `<button type="button" class="btn" data-action="task-layout-toggle">${s.taskFullList ? "返回简洁任务列表" : "完整任务列表"}</button>`;
  const actions = mobileBar([["发起巡检", "new-task"], ["待审批", "navigate", 'data-view="approvals"'],
    ["概览", "navigate", 'data-view="overview"']]);
  if (s.taskFullList)
    return `<div class="ws97-page"><div class="ws97-toolbar">${layoutToggle}</div>${renderTaskPage(s)}${actions}</div>`;
  return `<div class="ws97-page tl-workspace tp-workspace">
    ${renderTaskLayouts(s, layoutToggle, taskDrawer(s))}
    ${actions}
  </div>`;
}

function approvalEntry(s) {
  const pending = pendingApprovals(s.snapshot);
  const history = approvalHistory(s.snapshot);
  const ws = currentWorkspace(s, "workspace97");
  const chosen = pending.find((t) => t.task.id === ws?.approvalTaskId) || pending[0];
  const ownsDraft = ws && s.approvalTaskId === chosen?.task.id;
  const flow = chosen ? getApprovalFlow(chosen) : null;
  const canDecide = chosen && s.snapshot.capabilities?.approve && !s.pendingAction && !s.authRequired;
  return `<section class="ws97-card" aria-label="审批入口"><h2>审批入口</h2>
    ${pending.length ? pending.map((t) => `<div class="ws97-row">
      <button type="button" class="ws97-row-main" data-action="ws97-approval-select" data-id="${e(t.task.id)}">
        <span class="ws97-row-title">${e(t.title)}</span>
        <small>${e(t.task.id)} · ${e(getApprovalFlow(t).currentGate?.title || "待审批")}</small></button>
      <button type="button" class="btn" data-action="select-approval" data-id="${e(t.task.id)}">完整审批流</button>
    </div>`).join("") : empty("无待批项")}
    ${chosen && flow ? `<form id="approval-decision-form" class="ws97-approval-form"
        data-task-id="${e(chosen.task.id)}" data-node-id="${e(flow.currentNodeId)}" data-round="${e(flow.round)}">
      <input type="hidden" name="round" value="${e(flow.round)}">
      <label>审批意见（通过可选，拒绝必填）
        <textarea name="comment" maxlength="500" rows="2" ${canDecide ? "" : "disabled"}>${e(ownsDraft && s.approvalComment || "")}</textarea></label>
      ${ownsDraft && s.approvalError ? `<p class="ws97-error" role="alert">${e(s.approvalError)}</p>` : ""}
      <div class="ws97-row-actions">
        <button type="submit" name="decision" value="reject-gate" class="btn" ${canDecide ? "" : "disabled"}>拒绝</button>
        <button type="submit" name="decision" value="approve-gate" class="btn btn-primary" ${canDecide ? "" : "disabled"}>批准</button>
      </div></form>` : ""}
    <h3>审批历史</h3>
    ${history.length ? history.map((h) => `<div class="ws97-row"><span class="ws97-row-main is-static">
      <span class="ws97-row-title">${e(h.title)}</span>
      <small>${e(h.decision || "")} · ${e(h.actor || "")}${h.comment ? ` · ${e(h.comment)}` : ""}</small></span>
      <span class="ws97-row-side">${time(h.at)}</span></div>`).join("") : empty("暂无审批历史")}
  </section>`;
}

export function renderRequirements97(s) {
  if (!s.snapshot) return empty("尚未连接管理服务");
  const current = s.workbench?.view === "requirements" && s.workbench.scope === workbenchScope(s);
  const w = current ? s.workbench : initialWorkbench("requirements");
  const items = w.tab === "github-prs" ? [] : (w.data?.items || []);
  const ws = currentWorkspace(s, "workspace97") || {};
  const convertItem = items.find((i) => i.number === ws.convertNumber && i.title === ws.convertTitle);
  const taskTypeField = (type) => `<label>任务类型<select name="type" required>
    <option value="" disabled${type ? "" : " selected"}>请选择任务类型</option>
    ${Object.entries(taskTypes).map(([value, label]) =>
      `<option value="${e(value)}"${type === value ? " selected" : ""}>${e(label)}</option>`).join("")}
  </select></label>`;
  const createButton = `<span class="ws97-create-actions">
    <button type="button" class="btn btn-primary" disabled title="未提供直接创建 GitHub Issue 的接口">新建需求</button>
    <button type="button" class="btn" data-action="ws97-requirement-new">${ws.newOpen ? "收起" : "新建 Hub 任务"}</button></span>`;
  const convertForm = convertItem ? `<form id="ws97-convert-form" class="ws97-convert" data-number="${e(convertItem.number)}">
        <p>确认把需求 #${e(convertItem.number)}「${e(convertItem.title)}」转成 Hub 任务？</p>
        ${taskTypeField(ws.convertType)}
        <label>优先级<select name="priority">
          ${["low", "medium", "high", "urgent"].map((p) =>
            `<option value="${p}" ${ws.convertPriority === p ? "selected" : ""}>${priorityLabel(p)}</option>`).join("")}
        </select></label>
        <div class="ws97-row-actions">
          <button type="button" class="btn" data-action="ws97-requirement-convert-cancel">取消</button>
          <button type="submit" class="btn btn-primary" ${s.snapshot.capabilities?.trigger && !s.pendingAction ? "" : "disabled"}>确认转任务</button>
        </div></form>` : "";
  const readerOpen = ws.readerOpen || w.mobileDetail || w.issueEditing || w.githubSyncOpen || w.decisionDraft || w.reviewDraft?.note;
  return `<div class="ws97-page ws97-requirements">
    <section class="${w.tab === "github-issues" ? "req-pool" : "ws97-card"}" aria-label="需求拆解">
      ${w.tab === "github-issues" ? renderPool(s, w, createButton, convertItem, convertForm) : createButton}
      ${ws.newOpen ? `<form id="ws97-new-form" class="ws97-convert">
        <p class="ws97-hint">创建 Hub 任务，不创建 GitHub Issue。已有需求正文可在阅读区保存草稿并确认发布；未提供直接创建 GitHub Issue 的接口。</p>
        <label>标题<input name="title" required maxlength="160" autocomplete="off"></label>
        ${taskTypeField()}
        <label>优先级<select name="priority">
          ${["low", "medium", "high", "urgent"].map((p) => `<option value="${p}">${priorityLabel(p)}</option>`).join("")}
        </select></label>
        <button type="submit" class="btn btn-primary" ${s.snapshot.capabilities?.trigger && !s.pendingAction ? "" : "disabled"}>创建 Hub 任务</button>
      </form>` : ""}
    </section>
    <div class="ws97-source-controls"><button type="button" class="ws97-link" data-action="ws97-requirement-reader" aria-expanded="${Boolean(readerOpen)}" aria-controls="ws97-github-reader">${readerOpen ? "收起正文工作区" : "GitHub 正文 / 草稿 / 评审与同步"}</button></div>
    <section id="ws97-github-reader"${readerOpen ? "" : " hidden"}>${renderRequirements(s, w)}</section>
    <details class="rw-task-approval-entry"${ws.taskApprovalOpen ? " open" : ""}><summary>任务审批入口</summary>${approvalEntry(s)}</details>
    ${mobileBar([["新建 Hub 任务", "ws97-requirement-new"],
      ["任务", "navigate", 'data-view="tasks"'], ["概览", "navigate", 'data-view="overview"']])}
  </div>`;
}
