import { e } from "../../shared/view.js";

function kpi(label, value, hint, href) {
  return `<a class="p2-kpi" href="${e(href)}"><span>${e(label)}</span><b>${e(value)}</b><small>${e(hint)}</small></a>`;
}

function bars(daily) {
  const max = Math.max(1, ...daily.map((day) => day.total));
  return `<div class="p2-bars" role="img" aria-label="周期任务趋势">${daily
    .map((day) => {
      const height = Math.round((day.total / max) * 72);
      return `<a class="p2-bar" href="#tasks" title="${e(day.key)} · ${day.total} 项"><i style="height:${height}px"></i><span>${e(day.label)}</span></a>`;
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
