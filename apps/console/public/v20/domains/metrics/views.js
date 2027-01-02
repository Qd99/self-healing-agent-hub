import { e } from "../../shared/view.js";
import { can } from "../../shared/can.js";
import { metricsPageModel } from "./model.js";

export function renderMetricsPage(snapshot, resources, ui = {}) {
  const model = metricsPageModel(snapshot, resources);
  const writable = can(snapshot, "updateMonitoring");
  const m = model.monitoring;
  const connected = resources.metrics?.state === "ready" || ui.check?.status === "ready";
  const monitorValue = !model.configured ? "未配置" : connected ? "已连通" : "已配置";
  const monitorHint = !model.configured ? "尚未配置" : connected ? "连接检查已通过" : "待校验 / 尚未连通";
  const series =
    resources.metrics?.state === "error"
      ? `<div class="muse-banner is-error" role="alert">${e(resources.metrics.error)} <button class="muse-btn" data-action="refresh">重试</button></div>`
      : resources.metrics?.state === "unconfigured" || !model.configured
        ? `<div class="muse-empty"><strong>未接入数据源（含配置入口）</strong><p>${model.configured ? "监控已配置，连接尚未校验或尚未连通。" : "Grafana / Prometheus 尚未配置。"}请使用顶栏监控配置。</p></div>`
        : !model.series?.points?.length
          ? `<div class="muse-empty"><strong>已接入但当前窗口 0 数据（零基线）</strong><p>连接已响应，当前窗口没有采样点，不绘制假曲线。</p></div><div class="p3-zero">零基线</div>`
          : `<p class="p3-note">已读取 ${e(model.series.points.length)} 个采样点 · ${e(model.series.metric)} · ${e(model.series.unit || "")}</p>`;
  const ai =
    resources.ai?.state === "error"
      ? `<div class="muse-banner is-error">${e(resources.ai.error)} <button class="muse-btn" data-action="refresh">重试</button></div>`
      : model.aiEmpty
        ? `<div class="muse-empty"><strong>暂无模型调用遥测</strong><p>调用量为 0，成本保持 $0.00 零基线。</p></div><div class="p3-zero">$0.00 · 0 次调用</div>`
        : `<p>成本 $${e(Number(model.ai.costTotal).toFixed(2))} · ${e(model.ai.runCount)} 次调用 · Token ${e(model.ai.tokenTotal)}</p>`;
  return `<section class="p3-page">
    <header class="p2-head"><div><h1>指标</h1><p class="p3-lede">可观测指标、AI 用量与监控配置。默认 live 模式不展示原型数字。</p></div>
      <div class="p3-acts"><button class="muse-btn" data-action="metrics-config-toggle">监控配置</button></div></header>
    ${ui.conflict ? `<div class="muse-banner is-error p3-conflict" role="alert">${e(ui.conflict)} <button class="muse-btn" data-action="refresh">一键刷新</button></div>` : ""}
    <div class="p3-kpis">
      <div class="p3-kpi"><span>监控</span><b>${e(monitorValue)}</b><small>${e(monitorHint)}</small></div>
      <div class="p3-kpi"><span>AI 成本</span><b>${model.aiEmpty ? "$0.00" : `$${e(Number(model.ai.costTotal).toFixed(2))}`}</b><small>${model.aiEmpty ? "暂无模型调用遥测" : "真实用量"}</small></div>
      <div class="p3-kpi"><span>配置版本</span><b>${e(model.revision)}</b><small>expectedConfigRevision</small></div>
      <div class="p3-kpi"><span>面板目录</span><b>${e(resources.panels?.value?.items?.length ?? 0)}</b><small>Grafana</small></div>
    </div>
    <section class="p3-panel"><h2>Prometheus 指标</h2>${series}</section>
    <section class="p3-panel"><h2>AI 指标</h2>${ai}</section>
    <section class="p3-panel" id="metrics-monitor-config" ${ui.monitorOpen ? "" : "hidden"}>
      <h2>监控配置</h2>
      <p class="p3-note">保存走 PUT /monitoring，并携带 expectedConfigRevision。冲突时不会静默覆盖。</p>
      <form id="v20-monitoring-form" class="p3-form">
        <input type="hidden" name="configRevision" value="${e(ui.draftRevision ?? model.revision)}">
        <label>Grafana 根地址<input name="baseUrl" value="${e(ui.draft?.baseUrl ?? m?.grafana?.baseUrl ?? "")}" ${writable ? "" : "disabled"}></label>
        <label>Dashboard UID<input name="dashboardUid" value="${e(ui.draft?.dashboardUid ?? m?.grafana?.dashboardUid ?? "")}" ${writable ? "" : "disabled"}></label>
        <label>Dashboard Slug<input name="dashboardSlug" value="${e(ui.draft?.dashboardSlug ?? m?.grafana?.dashboardSlug ?? "")}" ${writable ? "" : "disabled"}></label>
        <label>组织 ID<input name="orgId" value="${e(ui.draft?.orgId ?? m?.grafana?.orgId ?? "")}" ${writable ? "" : "disabled"}></label>
        <label>命名空间变量<input name="namespaceVariable" value="${e(ui.draft?.namespaceVariable ?? m?.grafana?.namespaceVariable ?? "namespace")}" ${writable ? "" : "disabled"}></label>
        <label>数据源变量<input name="datasourceVariable" value="${e(ui.draft?.datasourceVariable ?? m?.grafana?.datasourceVariable ?? "datasource")}" ${writable ? "" : "disabled"}></label>
        <label>Prometheus UID<input name="datasourceUid" value="${e(ui.draft?.datasourceUid ?? m?.datasource?.uid ?? "")}" ${writable ? "" : "disabled"}></label>
        <label>Prometheus 名称<input name="datasourceName" value="${e(ui.draft?.datasourceName ?? m?.datasource?.name ?? "")}" ${writable ? "" : "disabled"}></label>
        <label>命名空间<input name="namespaces" value="${e(ui.draft?.namespaces ?? m?.namespaces?.join(", ") ?? "")}" ${writable ? "" : "disabled"}></label>
        <div class="p3-acts">
          <button class="muse-btn primary" type="submit" ${writable ? "" : "disabled"}>保存监控配置</button>
          <button class="muse-btn" type="button" data-action="monitoring-check" ${writable ? "" : "disabled"}>检查已保存的连接</button>
        </div>
      </form>
      ${ui.check ? `<p class="p3-note">${e(ui.check.status)} · ${e(ui.check.message || "")}</p>` : ""}
    </section>
  </section>`;
}
