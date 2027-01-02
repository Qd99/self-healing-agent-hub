import { e } from "../../shared/view.js";
import { can } from "../../shared/can.js";
import { topologyEmpty } from "./model.js";

function graph(topology) {
  const nodes = topology.nodes || [];
  const edges = topology.edges || [];
  const width = 640;
  const height = 280;
  const placed = nodes.map((node, index) => {
    const angle = (Math.PI * 2 * index) / Math.max(nodes.length, 1);
    return {
      ...node,
      x: width / 2 + Math.cos(angle) * 180,
      y: height / 2 + Math.sin(angle) * 90,
    };
  });
  const byId = new Map(placed.map((node) => [node.id, node]));
  const lines = edges
    .map((edge) => {
      const from = byId.get(edge.from);
      const to = byId.get(edge.to);
      if (!from || !to) return "";
      return `<line x1="${from.x}" y1="${from.y}" x2="${to.x}" y2="${to.y}" stroke="currentColor" />`;
    })
    .join("");
  const dots = placed
    .map((node) => `<g><circle cx="${node.x}" cy="${node.y}" r="16" /><text x="${node.x}" y="${node.y + 32}" text-anchor="middle">${e(node.label)}</text></g>`)
    .join("");
  return `<div class="p4-topo"><svg viewBox="0 0 ${width} ${height}" role="img" aria-label="服务依赖图">${lines}${dots}</svg></div>`;
}

export function renderRadarPageMuse(snapshot, resources = {}) {
  const writable = can(snapshot, null);
  const items = resources.records?.state === "ready" ? resources.records.value?.items ?? [] : [];
  const topology = resources.topology;
  const radarEmpty =
    resources.records?.state === "error"
      ? `<div class="muse-banner is-error" role="alert">${e(resources.records.error)} <button class="muse-btn" data-action="refresh">重试</button></div>`
      : !items.length
        ? `<div class="muse-empty"><strong>没有雷达记录</strong><p>不填充演示候选。</p></div>`
        : `<div class="p3-table-wrap"><table class="p3-table"><thead><tr><th>记录</th><th>决策</th></tr></thead><tbody>${items
            .map((row) => `<tr><td>${e(row.key)}</td><td>${e(row.payload?.decision || "未提供")}</td></tr>`)
            .join("")}</tbody></table></div>`;
  const dep =
    topology?.state === "error"
      ? `<div class="muse-banner is-error">${e(topology.error)} <button class="muse-btn" data-action="refresh">重试</button></div>`
      : topologyEmpty(topology)
        ? `<div class="muse-empty" data-topo-empty><strong>数据源未上报服务调用关系</strong><p>没有真实 OTLP / Prometheus 边时不绘制演示拓扑。</p></div>`
        : graph(topology);
  return `<section class="p3-page p4-page" data-page="radar">
    <header class="p2-head"><div><h1>技术雷达</h1><p class="p3-lede">风险雷达登记与服务依赖图。仅渲染真实数据。</p></div></header>
    <section class="p3-panel"><h2>雷达记录</h2>${radarEmpty}
      <form id="v20-radar-register" class="p3-form">
        <label>来源 URL<input name="sourceUrl" ${writable ? "" : "disabled"}></label>
        <label>决策理由<textarea name="reason" ${writable ? "" : "disabled"}></textarea></label>
        <button class="muse-btn primary" type="submit" ${writable ? "" : "disabled"}>登记雷达项</button>
      </form>
    </section>
    <section class="p3-panel"><h2>服务依赖图</h2>${dep}</section>
  </section>`;
}
