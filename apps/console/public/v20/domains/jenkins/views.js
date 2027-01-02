import { e } from "../../shared/view.js";
import { can } from "../../shared/can.js";
import { jenkinsPageModel } from "./model.js";

export function renderJenkinsPage(snapshot, resources, ui = {}) {
  const model = jenkinsPageModel(snapshot, resources);
  const writable = can(snapshot, "importCi") && model.configured;
  let builds;
  if (resources.builds?.state === "error")
    builds = `<div class="muse-banner is-error" role="alert">${e(resources.builds.error)} <button class="muse-btn" data-action="refresh">重试</button></div>`;
  else if (!model.configured || resources.builds?.state === "unconfigured")
    builds = `<div class="muse-empty"><strong>未接入数据源（含配置入口）</strong><p>尚未配置 Jenkins 来源。</p></div>`;
  else if (!model.builds.length)
    builds = `<div class="muse-empty"><strong>已接入但当前窗口 0 数据（零基线）</strong><p>Jenkins 已配置，当前没有构建记录。</p></div>`;
  else
    builds = model.builds
      .map((row) => {
        const stages = (row.stages ?? [])
          .map((stage) => `<li>${e(stage.name)} · ${e(stage.status)}</li>`)
          .join("");
        return `<details class="p3-card"><summary>#${e(row.number)} · ${e(row.result || (row.building ? "构建中" : "未提供结果"))}</summary>
          <ul>${stages || "<li>尚未采集阶段</li>"}</ul>
          ${row.log ? `<pre class="p3-log">${e(row.log)}</pre>` : ""}
        </details>`;
      })
      .join("");
  const detail = resources.detail?.value;
  return `<section class="p3-page">
    <header class="p2-head"><div><h1>Jenkins</h1><p class="p3-lede">构建观测与失败构建导入。日志与阶段名一律转义。</p></div></header>
    <div class="p3-kpis">
      <div class="p3-kpi"><span>来源</span><b>${model.configured ? "已配置" : "未配置"}</b><small>${e(model.source?.jobName || "无 Job")}</small></div>
      <div class="p3-kpi"><span>构建</span><b>${e(model.builds.length)}</b><small>当前窗口</small></div>
      <div class="p3-kpi"><span>已导入</span><b>${e(model.imported.length)}</b><small>失败构建任务</small></div>
      <div class="p3-kpi"><span>导入权限</span><b>${writable ? "可写" : "只读"}</b><small>importCi</small></div>
    </div>
    <section class="p3-panel"><h2>最近构建</h2>${builds}</section>
    <section class="p3-panel">
      <h2>导入失败构建</h2>
      <form id="v20-jenkins-import" class="p3-form">
        <input type="hidden" name="sourceId" value="${e(model.source?.sourceId || "")}">
        <label>失败构建号<input name="buildNumber" value="${e(ui.buildNumber || "")}" ${writable ? "" : "disabled"}></label>
        <button class="muse-btn primary" type="submit" ${writable ? "" : "disabled"}>导入失败构建</button>
      </form>
      <p class="p3-note">同一动作复用 requestId；进行中的双击会被锁定。</p>
    </section>
    ${
      detail
        ? `<section class="p3-panel"><h2>构建详情</h2><pre class="p3-log">${e(detail.log || detail.summary || JSON.stringify({ number: detail.number, result: detail.result }))}</pre></section>`
        : ""
    }
  </section>`;
}
