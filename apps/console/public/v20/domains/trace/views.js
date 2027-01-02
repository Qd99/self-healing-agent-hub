import { e } from "../../shared/view.js";
import { tracePageModel, waterfallBars } from "./model.js";

export function renderTracePage(snapshot, resources) {
  const model = tracePageModel({
    trace: resources.trace?.value,
    quality: resources.quality?.value,
    tasks: snapshot?.tasks,
  });
  const bars = waterfallBars(model.otlp);
  let waterfall;
  if (resources.trace?.state === "error")
    waterfall = `<div class="muse-banner is-error" role="alert">${e(resources.trace.error)} <button class="muse-btn" data-action="refresh">重试</button></div>`;
  else if (resources.trace?.state === "unconfigured" || resources.trace?.status === 403 || resources.trace?.code === "ADVANCED_DISABLED")
    waterfall = `<div class="muse-empty"><strong>未接入 OTLP/Langfuse（含配置入口）</strong><p>当前没有实时 Span。请在监控或采集侧接入后再查看瀑布图。</p><a href="#metrics">前往监控配置</a></div>`;
  else if (!model.hasOtlp && model.hasHistory)
    waterfall = `<div class="muse-empty"><strong>仅展示历史任务回传 Trace</strong><p>暂无实时 Span，仅展示历史任务回传 Trace（如存在）。</p></div>
      <ul>${model.historical
        .map((row) => `<li>${e(row.title)} · ${(row.trace ?? []).map((item) => e(item.title)).join(" / ")}</li>`)
        .join("")}</ul>`;
  else if (!model.hasOtlp)
    waterfall = `<div class="muse-empty"><strong>已接入但当前窗口 0 数据（零基线）</strong><p>采集接口已响应，当前窗口没有 Span，不绘制演示瀑布。</p></div>`;
  else
    waterfall = `<div class="p3-waterfall">${bars
      .map(
        (row) =>
          `<div class="p3-span"><span class="p3-hash" title="${e(row.stage || row.spanId)}">${e(row.stage || row.spanId)}</span><span class="p3-track"><i class="p3-bar" style="left:${row.left}%;width:${row.width}%" title="${e((row.stage || row.spanId) + " · " + (row.status ?? ""))}"></i></span><span>${e(row.status ?? "")}</span></div>`,
      )
      .join("")}</div>`;

  const quality =
    resources.quality?.state === "error"
      ? `<div class="muse-banner is-error">${e(resources.quality.error)}</div>`
      : resources.quality?.state === "unconfigured" || resources.quality?.status === 403
        ? `<p class="p3-note">未接入 OTLP/Langfuse（含配置入口）。轨迹质量分数据源未接入。</p>`
        : model.quality
          ? `<p>质量分 ${e(model.quality.score ?? model.quality.quality ?? "未评分")} · ${e(model.quality.note || "")}</p>`
          : `<p class="p3-note">当前没有可核对的质量分。</p>`;

  return `<section class="p3-page">
    <header class="p2-head"><div><h1>链路追踪</h1><p class="p3-lede">只绘制服务端返回的真实 Span。没有采集就不画瀑布条。</p></div></header>
    <div class="p3-kpis">
      <div class="p3-kpi"><span>采集事件</span><b>${e(model.items.length)}</b><small>advanced/trace</small></div>
      <div class="p3-kpi"><span>OTLP Span</span><b>${e(model.otlp.length)}</b><small>真实节点</small></div>
      <div class="p3-kpi"><span>历史 Trace</span><b>${e(model.historical.length)}</b><small>任务回传</small></div>
      <div class="p3-kpi"><span>质量分析</span><b>${e(model.quality ? "已读取" : "无")}</b><small>trace-quality</small></div>
    </div>
    <section class="p3-panel"><h2>调用链瀑布图</h2>${waterfall}</section>
    <section class="p3-panel"><h2>质量分析</h2>${quality}</section>
  </section>`;
}
