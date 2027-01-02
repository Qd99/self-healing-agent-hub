import { e, formatTime } from "../../shared/view.js";
import { projectScope } from "../../shared/project-scope.js";

// Count identifiable tasks bound to this project, not same-repository history.
// Duplicate IDs within this scope do not yield an unambiguous task.
function boundCount(snapshot) {
  const scope = projectScope(snapshot?.project);
  if (!scope || !Array.isArray(snapshot?.tasks)) return null;
  const ids = new Set(), duplicates = new Set();
  for (const row of snapshot.tasks) {
    const id = row?.task?.id;
    if (row?.deliveryBinding?.projectScope !== scope || typeof id !== "string" || !id.trim()) continue;
    if (ids.has(id)) duplicates.add(id);
    ids.add(id);
  }
  return ids.size - duplicates.size;
}

function utc(value) {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z$/.test(value)) return null;
  const ms = Date.parse(value);
  if (!Number.isFinite(ms)) return null;
  const iso = new Date(ms).toISOString();
  return iso === value.replace(/(:\d\d)Z$/, "$1.000Z") ? iso : null;
}

const showTime = (value) => value
  ? `<time datetime="${e(value)}">${e(formatTime(value))} 北京时间</time>`
  : "未提供";
const states = {
  loading: "正在读取", unconfigured: "未配置", forbidden: "无权读取",
  missing: "入口未接入", error: "读取失败",
};

export function renderOverviewSources(snapshot, autoloop, { fresh, legacy = false }) {
  const count = fresh ? boundCount(snapshot) : null;
  const hubAt = fresh ? utc(snapshot?.generatedAt) : null;
  const ready = !legacy && fresh && autoloop?.state === "ready" && autoloop.value?.source === "autoloop";
  const observed = ready ? utc(autoloop.value.observedAt) : null;
  // The existing connector uses the epoch as its missing upstream clock.
  const autoAt = observed === "1970-01-01T00:00:00.000Z" ? null : observed;
  const autoState = legacy ? "此入口未读取" : !fresh ? "会话未确认" : ready ? "已读取连接器快照"
    : Object.hasOwn(states, autoloop?.state) ? states[autoloop.state] : "未取得可核读数";
  const scopeNote = legacy ? "原工作台统计按同仓历史及所选时间范围。" : "原工作台总量来自管理快照，趋势按任务创建时间分桶。";
  const gap = hubAt && autoAt ? ` 两个观测时刻相差 ${Math.abs(Date.parse(hubAt) - Date.parse(autoAt)) / 1000} 秒。` : "";
  return `<section data-overview-sources aria-label="来源与观测口径" class="${legacy ? "ui-card" : "v-plane"}"><dl class="v-properties">
    <div data-overview-source="hub"><dt>Hub 管理快照</dt><dd>已绑定任务：${count === null ? "未核实" : count + " 项"} · 生成时间：${showTime(hubAt)}</dd></div>
    <div data-overview-source="autoloop"><dt>Autoloop 连接器</dt><dd>${autoState} · 观测时间：${showTime(autoAt)}</dd></div>
    </dl><p class="v-note">${scopeNote} 连接器数据另列，不合计两源。${gap}</p></section>`;
}

import { snapshotAnalytics, periodDays } from "../../shared/can.js";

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

export function overviewState(snapshot, ui = {}, metrics = null) {
  return {
    model: overviewPageModel(snapshot, { days: periodDays(ui.days), now: ui.now }),
    metrics:
      metrics && metrics.state === "ready"
        ? metrics
        : { state: metrics?.state || "unconfigured", value: null },
  };
}

function kpi(label, value, hint, href) {
  return `<a class="p2-kpi" href="${e(href)}"><span>${e(label)}</span><b>${e(value)}</b><small>${e(hint)}</small></a>`;
}

function bars(daily) {
  const max = Math.max(1, ...daily.map((day) => day.total));
  return `<div class="p2-bars" role="img" aria-label="周期任务趋势">${daily
    .map((day) => {
      const height = Math.round((day.total / max) * 72);
      return `<a class="p2-bar" href="#tasks?day=${encodeURIComponent(day.key)}" title="${e(day.key)} · ${day.total} 项"><i style="height:${height}px"></i><span>${e(day.label)}</span></a>`;
    })
    .join("")}</div>`;
}

export function renderOverviewPage(state, { error } = {}) {
  if (error)
    return `<div class="muse-banner is-error" role="alert">${e(error)} <button class="muse-btn" data-action="refresh">重试</button></div>`;
  const { model, metrics } = state;
  const days = model.analytics.days;
  const periods = [1, 7, 30]
    .map(
      (value) =>
        `<button class="fchip ${days === value ? "sel" : ""}" data-action="overview-period" data-days="${value}">${value === 1 ? "今日" : `近 ${value} 天`}</button>`,
    )
    .join("");
  const stageTotal = Object.values(model.stages).reduce((sum, n) => sum + n, 0);
  const stagePct = stageTotal
    ? Math.round((model.stages.done * 100) / stageTotal)
    : 0;
  const failures = model.analytics.failures.length
    ? model.analytics.failures
        .map(
          (row) =>
            `<a class="p2-fail" href="#tasks?scope=attention"><span>${e(row.reason)}</span><b>${e(row.count)}</b></a>`,
        )
        .join("")
    : `<div class="muse-empty"><strong>失败分布为零基线</strong><p>当前周期没有失败任务，不绘制演示分布。</p></div>`;
  const pending = model.attention.length
    ? model.attention
        .map(
          (row) =>
            `<a class="p2-pending" href="#tasks?task=${encodeURIComponent(row.id)}"><b>${e(row.title)}</b><small>${e(row.message || row.status)}</small></a>`,
        )
        .join("")
    : `<div class="muse-empty"><strong>暂无待处理事项</strong><p>没有失败、待审批或待核对任务。</p></div>`;
  const trendEmpty = model.analytics.total === 0;
  return `<section class="p2-overview">
    <header class="p2-head"><div><h1>概览</h1><p>只展示当前管理快照中的真实统计。零数据保持零基线。</p></div>
      <div class="p2-periods">${periods}</div></header>
    <div class="p2-kpis">
      ${kpi("待审批", model.counts.pendingApprovals, "下钻审批中心", "#approvals")}
      ${kpi("阻塞", model.counts.blocked, "待核对或被上游阻断", "#tasks?scope=attention")}
      ${kpi("运行中", model.counts.running, "当前执行中的任务", "#tasks?scope=running")}
      ${kpi("阶段完成", `${stagePct}%`, `已结束阶段 ${model.stages.done} / ${stageTotal || 0}`, "#tasks?scope=ended")}
    </div>
    ${
      model.empty
        ? `<div class="muse-empty"><strong>当前没有任务记录</strong><p>统计、趋势和失败分布均按真实空快照展示为零，不会填入演示数字。</p><a class="muse-btn" href="#tasks">去任务页创建</a></div>`
        : ""
    }
    <div class="p2-grid">
      <section class="p2-panel"><h2>趋势</h2>
        ${
          trendEmpty
            ? `<div class="muse-empty"><strong>近 ${days} 天没有新建任务</strong><p>趋势按任务创建时间分桶；没有记录就不绘制曲线。</p></div>`
            : bars(model.analytics.daily)
        }
        <p class="p2-note">周期内 ${model.analytics.total} 项 · 完成 ${model.analytics.completed} · 失败 ${model.analytics.failed}</p>
      </section>
      <section class="p2-panel"><h2>失败分布</h2>${failures}</section>
      <aside class="p2-panel"><h2>待处理</h2>${pending}</aside>
    </div>
    <p class="p2-note">工作台指标 ${metrics.state === "ready" ? "已读取" : "未配置或暂不可用"} · 在线引擎 ${model.enginesOnline}/${model.enginesTotal || 0}</p>
  </section>`;
}
