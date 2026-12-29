// Minimalist workspace views (HUB-UI-07-A / #97): decision line first,
// secondary detail in drawers/<details>. Reuses existing controllers/actions.
import { escapeHtml as e, formatDuration } from "./model.js";
import { icon } from "./icons.js";
import { getApprovalFlow } from "./approvals.js";
import { DEFAULT_TASK_FILTERS, getTaskFilterOptions, getTaskList, planBulkAction, taskListSource } from "./task-model.js";
import { renderTaskPage } from "./task-views.js";
import { renderStudioDashboard } from "./dashboard.js";
import { renderRequirements } from "./workbench-requirements.js";
import { initialWorkbench, workbenchScope } from "./workbench-model.js";
import {
  approvalHistory, blockedList, blockedReason, decisionSummary, displayStatus,
  overviewStats, pendingApprovals, priorityLabel, priorityQueue, recentActivity, requirementTree,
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

function decisionLine(s) {
  const d = decisionSummary(s.snapshot, workspaceSummary(s));
  const cell = (label, value, view, alert) =>
    `<button type="button" class="ws97-decision ${alert ? "is-alert" : ""}" data-action="navigate" data-view="${view}">
      <span>${e(label)}</span><strong>${e(value)}</strong></button>`;
  return `<section class="ws97-decisions" aria-label="决策行">
    ${cell("待审批", d.pending, "approvals", d.pending > 0)}
    ${cell("阻塞", d.blocked, "tasks", d.blocked > 0)}
    ${cell(d.onlineKnown ? "Agent 在线" : "引擎可用", d.online, "agents", false)}
    ${cell("预算告警", "未采集", "agents", false)}
    ${cell("六环完整度", `${d.completeness}%`, "overview", false)}
  </section>`;
}

function ringsAndCost(s) {
  const d = decisionSummary(s.snapshot, workspaceSummary(s));
  const rings = d.rings.map((r) => `<div class="ws97-ring"><span>${e(r.name)}</span>
    <span class="ws97-bar" role="img" aria-label="${e(r.name)} ${r.score}%"><i style="width:${r.score}%"></i></span>
    <b>${r.score}%</b></div>`).join("");
  const cost = `Agent 累计 ${d.cost.agentCost} · Run ${d.cost.runCost} · 任务 ${d.cost.taskCost}`;
  return `<section class="ws97-card" aria-label="六环完整度与成本预算">
    <h2>六环完整度</h2>${rings}
    <p class="ws97-hint">按快照信号估算（需求/开发/测试/上线/修复/监控各 3 项证据），非服务端评估。</p>
    <h2>成本预算</h2><p class="ws97-cost">${e(cost)}</p>
    <p class="ws97-hint">${d.cost.blockedRuns === null ? "Run 状态未读取" : `Run 阻塞 ${d.cost.blockedRuns} · 待审批 ${d.cost.waitingRuns}`}</p>
    <p class="ws97-hint">预算告警未采集。预算上限在 Agents 页按 Agent 配置。</p>
  </section>`;
}

export function overviewReports(s, st = overviewStats(s.snapshot, workspaceSummary(s), s.reportTime ?? Date.now(), s.days)) {
  const period = st.days.length;
  const maxDay = Math.max(1, ...st.days.map((d) => d.total));
  const bars = st.days.map((d) => `<div class="ws97-day" title="${e(d.key)} 共 ${d.total} · 完成 ${d.completed} · 失败 ${d.failed}${d.successRate == null ? "" : ` · 成功率 ${d.successRate}%`}">
      <span class="ws97-day-bars"><i class="is-ok" style="height:${Math.round((d.completed / maxDay) * 100)}%"></i><i class="is-bad" style="height:${Math.round((d.failed / maxDay) * 100)}%"></i><i class="is-rest" style="height:${Math.round(((d.total - d.completed - d.failed) / maxDay) * 100)}%"></i></span>
      <b>${d.total}</b><small>${e(d.label)}</small>
      <small>${d.successRate == null ? "—" : `${d.successRate}%`}</small></div>`).join("");
  const dist = (rows, total, emptyText) => rows.length
    ? rows.map((r) => `<div class="ws97-ring"><span>${e(r.label)}</span>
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
  return `<section class="ws97-report" aria-label="项目数字报表">
    <p class="ws97-hint">${e(st.days[0].key)} 至 ${e(st.days.at(-1).key)} · 北京时间 · 当前项目可见任务</p>
    <dl class="ws97-report-totals">${[["创建任务", st.total], ["已完成", st.week.completed], ["失败", st.week.failed],
      ["成功率", st.weekSuccessRate == null ? "—" : `${st.weekSuccessRate}%`]].map(([label, value]) =>
        `<div><dt>${label}</dt><dd>${value}</dd></div>`).join("")}</dl><div class="ws97-grid">
    <section class="ws97-card" aria-label="周期任务趋势"><h2>近 ${period} 天任务量 / 成功率</h2>
      <div class="ws97-days">${bars}</div>
      <p class="ws97-hint">近 ${period} 天共 ${st.week.total} 项 · 完成 ${st.week.completed} · 失败 ${st.week.failed} · 成功率 ${st.weekSuccessRate == null ? "—" : `${st.weekSuccessRate}%`}（完成 ÷ 已完成与失败任务；当前项目快照，按北京时间创建日期）</p></section>
    <section class="ws97-card" aria-label="状态与失败分布"><h2>状态分布</h2>
      ${dist(statusRows, st.total, "暂无任务")}
      <h3>失败分布（共 ${st.failureTotal}）</h3>
      ${dist(st.failures, st.failureTotal, "无失败")}</section>
  </div>
  <section class="ws97-card" aria-label="成本排行"><h2>成本排行</h2>${costs}
    <p class="ws97-hint">当前周期 ${st.costCount}/${st.total} 项任务上报费用，显示前六项；沿用来源单位。</p></section></section>`;
}

export function renderOverview97(s) {
  if (!s.snapshot) return empty("尚未连接管理服务", "连接后显示决策行与阻塞清单");
  const stats = overviewStats(s.snapshot, workspaceSummary(s), Date.now(), s.days);
  const blocked = blockedList(s.snapshot);
  const queue = priorityQueue(s.snapshot);
  const activity = recentActivity(s.snapshot, 10);
  const row = (item, extra) => `<div class="ws97-row">${taskBtn(item,
    `<span class="ws97-row-title">${e(item.title)}</span><small>${e(item.task.id)} · ${e(priorityLabel(item.task.priority))}优先级 · ${e(statusLabel97(displayStatus(item)))}</small>`)}
    <span class="ws97-row-side">${extra}</span></div>`;
  return `<div class="ws97-page">
    ${decisionLine(s)}
    <div class="ws97-grid">
      <section class="ws97-card" aria-label="阻塞清单"><h2>阻塞清单</h2>
        ${blocked.length ? blocked.slice(0, 6).map((t) => row(t, e(blockedReason(t)))).join("")
          : empty("无阻塞", "失败或待核对任务会出现在这里")}
        ${blocked.length > 6 ? navBtn(`查看全部 ${blocked.length} 项`, "tasks") : ""}</section>
      <section class="ws97-card" aria-label="优先级队列"><h2>优先级队列</h2>
        ${queue.length ? queue.map((t) => row(t, time(t.task.metadata?.createdAt))).join("")
          : empty("队列为空", "待审批/运行/排队任务按优先级排在这里")}</section>
    </div>
    <div><button class="btn" type="button" data-action="ws97-report-screen" id="report-open">进入大屏</button></div>
    ${overviewReports(s, stats)}
    ${stats.costRanking.length ? `<section class="ws97-card" aria-label="Agent 累计成本"><h2>Agent 累计成本</h2>
      ${stats.costRanking.map(row => `<p>${e(row.label)} · ${e(row.cost)}</p>`).join("")}
      <p class="ws97-hint">Agent 自报累计值，不按所选任务周期拆分。</p></section>` : ""}
    ${ringsAndCost(s)}
    <section class="ws97-card" aria-label="最近活动"><h2>最近活动</h2>
      ${activity.length ? activity.map((a) => `<div class="ws97-row"><span class="ws97-row-main is-static">
        <span class="ws97-row-title">${e(a.message || a.action || "活动")}</span>
        <small>${e(a.actor || "")}</small></span><span class="ws97-row-side">${time(a.at)}</span></div>`).join("")
        : empty("暂无活动记录")}
      ${navBtn("全部操作记录", "activity")}</section>
    ${taskDrawer(s)}
    ${mobileBar([["待审批", "navigate", 'data-view="approvals"'],
      ["任务", "navigate", 'data-view="tasks"'], ["发起巡检", "new-task"]])}
    <details class="ws97-details"><summary>完整概览（趋势/状态/类型/引擎，旧视图）</summary>
      ${renderStudioDashboard(s)}</details>
  </div>`;
}

function evidenceChain(item) {
  const checks = [
    ...(item.evidence?.checksPass || item.result?.evidence?.checksPass || []).map((c) => [c, true]),
    ...(item.evidence?.checksFail || item.result?.evidence?.checksFail || []).map((c) => [c, false]),
  ];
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
    ${checks.length ? checks.map(([c, ok]) => `<p class="ws97-check ${ok ? "is-ok" : "is-bad"}">${icon(ok ? "Check" : "X", 13)}<code>${e(c)}</code></p>`).join("")
      : `<p class="ws97-hint">暂无检查证据</p>`}
    <h3>关联 PR / Issue</h3><p>${links || '<span class="ws97-hint">未关联</span>'}</p>
    <h3>成本</h3><p>${item.result?.cost != null || item.cost != null
      ? e(String(item.result?.cost ?? item.cost)) : '<span class="ws97-hint">快照未提供单任务成本</span>'}</p>`;
}

export function taskDrawer(s) {
  const id = currentWorkspace(s, "workspace97")?.drawerTaskId;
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
  return `<aside class="ws97-drawer" aria-label="任务详情抽屉">
    <div class="ws97-drawer-head"><b>${e(item.title)}</b>
      <button type="button" class="ui-icon-button icon-button" data-action="ws97-task-close" aria-label="返回"><span class="ws97-drawer-back">‹ 返回</span>${icon("X", 16)}</button></div>
    <p class="ws97-hint">${e(id)} · ${e(statusLabel97(status))} · ${e(priorityLabel(item.task.priority))}优先级 ·
      ${e(item.task.payload?.branch || "")} · ${time(item.task.metadata?.createdAt)}</p>
    <h3>修复过程</h3>
    ${item.trace?.length ? item.trace.map((t) => `<div class="ws97-step"><span>${e(statusLabel97(t.status))}</span>
      <div><p>${e(t.title)}</p>${t.detail ? `<small>${e(t.detail)}</small>` : ""}</div>
      <small>${t.durationMs != null ? formatDuration(t.durationMs) : ""}</small></div>`).join("")
      : empty("还没有执行步骤")}
    ${evidenceChain(item)}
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
  const tasks = taskListSource(s);
  const filters = { ...DEFAULT_TASK_FILTERS, ...s.taskFilters };
  const list = getTaskList(tasks, { filters, sort: s.taskSort || "priority-desc",
    page: s.taskPage || 1, pageSize: s.taskPageSize || 10 });
  const options = getTaskFilterOptions(tasks);
  const selected = new Set((s.selectedTaskIds || []).filter((id) =>
    tasks.some((t) => t.task.id === id)));
  const sel = (key, label, values) => `<label class="ws97-filter">${label}
    <select id="task-filter-${key}" name="task-filter-${key}">
      <option value="all">全部</option>
      ${values.map((v) => `<option value="${e(v)}" ${filters[key] === v ? "selected" : ""}>${e(v)}</option>`).join("")}
    </select></label>`;
  const tabs = [["all", "全部"], ["review", "待审批"], ["running", "运行中"],
    ["pending", "队列中"], ["failed", "失败"], ["completed", "已完成"]];
  const cancelPlan = planBulkAction(s.snapshot, { type: "cancel", ids: [...selected] });
  const retryPlan = planBulkAction(s.snapshot, { type: "retry", ids: [...selected] });
  return `<div class="ws97-page tl-workspace">
    <div class="ws97-toolbar" role="group" aria-label="按状态筛选">
      ${tabs.map(([v, label]) => `<button type="button" class="ws97-chip ${filters.status === v ? "is-on" : ""}"
        data-action="task-status-tab" data-status="${v}" aria-pressed="${filters.status === v}">${label} ${list.counts[v] || 0}</button>`).join("")}
    </div>
    <div class="ws97-toolbar">
      <label class="ws97-search">${icon("Search", 15)}
        <input type="search" id="task-search" name="task-search" placeholder="搜索任务、ID、分支…"
          aria-label="搜索任务" value="${e(filters.query || "")}" autocomplete="off"></label>
      ${sel("priority", "优先级", options.priorities)}
      ${sel("engine", "引擎", options.engines)}
      ${sel("type", "类型", options.types)}
      <label class="ws97-filter">排序<select id="task-sort" name="task-sort">
        ${[["priority-desc", "优先级"], ["created-desc", "最新"], ["created-asc", "最早"], ["duration-desc", "耗时"]]
          .map(([v, l]) => `<option value="${v}" ${(s.taskSort || "priority-desc") === v ? "selected" : ""}>${l}</option>`).join("")}
      </select></label>
      <button type="button" class="btn" data-action="task-filter-reset">重置</button>
      <button type="button" class="btn" data-action="task-export" ${list.total ? "" : "disabled"}>导出 CSV</button>
      ${layoutToggle}
    </div>
    ${selected.size ? `<div class="ws97-selection" aria-label="批量操作">
      <span>已选 ${selected.size} 项</span>
      <button type="button" class="btn" data-action="bulk-open" data-type="cancel" ${cancelPlan.canExecute && !s.pendingAction ? "" : "disabled"}>批量取消（${cancelPlan.eligible.length}）</button>
      <button type="button" class="btn" data-action="bulk-open" data-type="retry" ${retryPlan.canExecute && !s.pendingAction ? "" : "disabled"}>批量重试（${retryPlan.eligible.length}）</button>
      <button type="button" class="btn" data-action="task-export-selected">导出选中</button>
      <button type="button" class="btn" data-action="task-clear-selection">清空</button></div>` : ""}
    ${s.bulkResult ? `<p class="ws97-hint" role="status">批量结果：已处理 ${(s.bulkResult.report || s.bulkResult).applied?.length || 0} 项，
      跳过 ${(s.bulkResult.report || s.bulkResult).skipped?.length || 0} 项
      <button type="button" class="ws97-link" data-action="bulk-result-dismiss">关闭</button></p>` : ""}
    <div class="ws97-layout ${currentWorkspace(s, "workspace97")?.drawerTaskId ? "has-drawer" : ""}">
    <section class="ws97-card" aria-label="任务列表">
      ${list.items.length ? list.items.map((item) => {
        const id = item.task.id;
        return `<div class="ws97-row">
          <input type="checkbox" data-action="task-select" data-id="${e(id)}"
            aria-label="选择任务 ${e(id)}" ${selected.has(id) ? "checked" : ""}>
          ${taskBtn(item, `<span class="ws97-row-title">${e(item.title)}</span>
            <small>${e(id)} · ${e(priorityLabel(item.task.priority))} · ${e(item.engineId || "未分配")} · ${time(item.task.metadata?.createdAt)}</small>`)}
          <span class="ws97-status is-${e(displayStatus(item))}">${e(statusLabel97(displayStatus(item)))}</span>
        </div>`;
      }).join("") : empty(tasks.length ? "没有符合条件的任务" : "还没有任务记录",
        tasks.length ? "试试更宽的筛选" : "发起巡检后任务会出现在这里")}
      <div class="ws97-pager"><span>${list.start}–${list.end} / ${list.total}</span>
        <button type="button" class="btn" data-action="task-page" data-page="${list.page - 1}" ${list.page <= 1 ? "disabled" : ""}>上一页</button>
        <button type="button" class="btn" data-action="task-page" data-page="${list.page + 1}" ${list.page >= list.pageCount ? "disabled" : ""}>下一页</button>
      </div>
    </section>
    ${taskDrawer(s)}
    </div>
    ${actions}
  </div>`;
}

function approvalEntry(s) {
  const pending = pendingApprovals(s.snapshot);
  const history = approvalHistory(s.snapshot);
  const ws = currentWorkspace(s, "workspace97");
  const chosen = pending.find((t) => t.task.id === ws?.approvalTaskId) || pending[0];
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
        <textarea name="comment" maxlength="500" rows="2" ${canDecide ? "" : "disabled"}>${e(ws && s.approvalComment || "")}</textarea></label>
      ${ws && s.approvalError ? `<p class="ws97-error" role="alert">${e(s.approvalError)}</p>` : ""}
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
  const tree = requirementTree(items, w.detail?.item);
  const ws = currentWorkspace(s, "workspace97") || {};
  const convertItem = items.find((i) => i.number === ws.convertNumber);
  return `<div class="ws97-page">
    ${renderRequirements(s, w)}
    <details class="rw-task-approval-entry"${ws.taskApprovalOpen ? " open" : ""}><summary>任务审批入口</summary>${approvalEntry(s)}</details>
    <section class="ws97-card" aria-label="需求拆解">
      <div class="ws97-card-head"><h2>需求（按优先级）</h2>
        <button type="button" class="btn" data-action="ws97-requirement-new">${ws.newOpen ? "收起" : "新建需求"}</button></div>
      ${s.mode === "demo" ? empty("演示模式不读取 GitHub 需求", "切到真实服务后查看")
        : w.error && !w.data ? empty("需求读取失败", w.error)
        : w.loading && !w.data ? empty("正在读取需求…")
        : tree.length ? tree.map(({ item, priority, subtasks }) => `<div class="ws97-req">
            <div class="ws97-row">
              <button type="button" class="ws97-row-main" data-action="wb-select" data-id="${e(item.number)}">
                <span class="ws97-row-title">#${e(item.number)} ${e(item.title)}</span>
                <small>${e(item.state || "")} · ${(item.labels || []).map(e).join(" · ") || "无标签"}</small></button>
              <span class="ws97-status">${e(priority.label)}</span>
              <button type="button" class="btn" data-action="ws97-requirement-convert" data-id="${e(item.number)}"
                ${s.snapshot.capabilities?.trigger && !s.pendingAction ? "" : "disabled"}>转任务</button>
            </div>
            ${subtasks.length ? `<ul class="ws97-tree">${subtasks.map((t) =>
              `<li style="margin-left:${t.depth * 18}px">${t.done ? "☑" : "☐"} ${e(t.title)}</li>`).join("")}</ul>`
              : Number(w.selected) === item.number
                ? `<p class="ws97-hint">正文无 checklist 子任务；拆解后在正文用 - [ ] 列出即可成树。</p>` : ""}
          </div>`).join("")
        : empty("本页暂无需求", "完整工作区可翻页/切换 open-closed")}
      ${convertItem ? `<form id="ws97-convert-form" class="ws97-convert" data-number="${e(convertItem.number)}">
        <p>确认把需求 #${e(convertItem.number)}「${e(convertItem.title)}」转成 Hub 任务？</p>
        <label>优先级<select name="priority">
          ${["low", "medium", "high", "urgent"].map((p) =>
            `<option value="${p}" ${ws.convertPriority === p ? "selected" : ""}>${priorityLabel(p)}</option>`).join("")}
        </select></label>
        <div class="ws97-row-actions">
          <button type="button" class="btn" data-action="ws97-requirement-convert-cancel">取消</button>
          <button type="submit" class="btn btn-primary" ${s.pendingAction ? "disabled" : ""}>确认转任务</button>
        </div></form>` : ""}
      ${ws.newOpen ? `<form id="ws97-new-form" class="ws97-convert">
        <p class="ws97-hint">新建需求先落为 Hub 任务（GitHub Issue 需在完整工作区编辑/发布，控制台无直接建 Issue 接口）。</p>
        <label>标题<input name="title" required maxlength="160" autocomplete="off"></label>
        <label>优先级<select name="priority">
          ${["low", "medium", "high", "urgent"].map((p) => `<option value="${p}">${priorityLabel(p)}</option>`).join("")}
        </select></label>
        <button type="submit" class="btn btn-primary" ${s.snapshot.capabilities?.trigger && !s.pendingAction ? "" : "disabled"}>创建</button>
      </form>` : ""}
    </section>
    ${mobileBar([["新建需求", "ws97-requirement-new"],
      ["任务", "navigate", 'data-view="tasks"'], ["概览", "navigate", 'data-view="overview"']])}
  </div>`;
}
