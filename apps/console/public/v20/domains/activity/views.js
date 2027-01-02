import { e, formatTime } from "../../shared/view.js";
import { activityMuseModel } from "./model.js";

export function renderActivityPage(snapshot, ui = {}, sse = {}) {
  const model = activityMuseModel(snapshot, ui);
  const live = sse.status === "connected" ? "SSE 实时" : "已断开 / 等待重连";
  const rows = model.items.length
    ? `<div class="p3-table-wrap"><table class="p3-table"><thead><tr><th>时间</th><th>动作</th><th>操作人</th><th>摘要</th></tr></thead><tbody>${model.items
        .map(
          (row) =>
            `<tr><td>${e(formatTime(row.at))}</td><td>${e(row.action)}</td><td>${e(row.actor)}</td><td>${e(row.message)}</td></tr>`,
        )
        .join("")}</tbody></table></div>
      <div class="p3-cards">${model.items
        .map((row) => `<article class="p3-card"><b>${e(row.action)}</b><p>${e(row.message)}</p></article>`)
        .join("")}</div>`
    : `<div class="muse-empty"><strong>${snapshot?.activity ? "已接入但当前窗口 0 数据（零基线）" : "未接入数据源（含配置入口）"}</strong><p>当前快照没有可展示的审计记录。</p></div>`;
  return `<section class="p3-page">
    <header class="p2-head"><div><h1>活动</h1><p class="p3-lede">实时活动流与审计时间线。默认每页 15 条，可导出当前筛选的全部匹配结果。</p></div>
      <span class="p3-note">${e(live)}</span></header>
    <form id="v20-activity-filter" class="p3-toolbar">
      <input id="v20-activity-query" name="query" value="${e(ui.query || "")}" placeholder="搜索动作、摘要或操作人">
      <label>每页
        <select name="pageSize" data-action="activity-size">
          ${[10, 15, 20, 50].map((size) => `<option value="${size}" ${model.pageSize === size ? "selected" : ""}>${size}</option>`).join("")}
        </select>
      </label>
      <button class="muse-btn" type="submit">筛选</button>
      <button class="muse-btn" type="button" data-action="activity-export" data-format="csv">导出 CSV</button>
      <button class="muse-btn" type="button" data-action="activity-export" data-format="json">导出 JSON</button>
    </form>
    <section class="p3-panel"><h2>审计时间线</h2>${rows}
      <nav class="p3-pager"><span>第 ${e(model.page)} / ${e(model.pages)} 页 · 匹配 ${e(model.total)} 条</span>
        <button class="muse-btn" data-action="activity-page" data-page="${model.page - 1}" ${model.page <= 1 ? "disabled" : ""}>上一页</button>
        <button class="muse-btn" data-action="activity-page" data-page="${model.page + 1}" ${model.page >= model.pages ? "disabled" : ""}>下一页</button>
      </nav>
    </section>
    ${ui.exportText ? `<pre class="p3-log" data-activity-export>${e(ui.exportText)}</pre>` : ""}
  </section>`;
}
