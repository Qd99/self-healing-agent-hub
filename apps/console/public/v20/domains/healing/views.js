import { e } from "../../shared/view.js";
import { writeAllowed } from "../../shared/can.js";
import { healingPageModel } from "./model.js";

export function renderHealingPage(snapshot, resources, ui = {}) {
  const model = healingPageModel(resources);
  const writable = writeAllowed(snapshot);
  const disabled = writable ? "" : "disabled";
  let body;
  if (resources.alerts?.state === "error")
    body = `<div class="muse-banner is-error" role="alert">${e(resources.alerts.error)} <button class="muse-btn" data-action="refresh">重试</button></div>`;
  else if (!model.configured)
    body = `<div class="muse-empty"><strong>未接入数据源（含配置入口）</strong><p>${e(model.connection)}。当前 0 条告警。</p><a href="#metrics">前往监控配置</a></div>`;
  else if (!model.items.length)
    body = `<div class="muse-empty"><strong>已接入但当前窗口 0 数据（零基线）</strong><p>告警源已连通，当前没有活跃告警。</p></div>`;
  else
    body = `<div class="p3-table-wrap"><table class="p3-table"><thead><tr><th>告警</th><th>来源</th><th>状态</th><th>操作</th></tr></thead><tbody>${model.items
      .map(
        (row) => `<tr>
          <td>${e(row.title)}<div class="p3-note p3-hash">${e(row.summary || row.id)}</div></td>
          <td>${e(row.source)}</td>
          <td>${e(row.status)}</td>
          <td class="p3-acts">
            <button class="muse-btn" data-action="alert-ack" data-id="${e(row.id)}" ${disabled}>确认</button>
            <button class="muse-btn" data-action="alert-resolve" data-id="${e(row.id)}" ${disabled}>解除</button>
            <button class="muse-btn" data-action="alert-silence-ask" data-id="${e(row.id)}" ${disabled}>静默</button>
            <button class="muse-btn" data-action="alert-escalate-ask" data-id="${e(row.id)}" ${disabled}>升级</button>
          </td></tr>`,
      )
      .join("")}</tbody></table></div>
      <div class="p3-cards">${model.items
        .map((row) => `<article class="p3-card"><b>${e(row.title)}</b><p>${e(row.status)}</p></article>`)
        .join("")}</div>`;

  const findings = model.findings.length
    ? model.findings
        .map(
          (row) =>
            `<article class="p3-card"><b>${e(row.title || row.summary || row.id)}</b>
              <button class="muse-btn" data-action="finding-repair" data-id="${e(row.id)}" ${disabled || !snapshot.capabilities?.importCi ? "disabled" : ""}>一键修复</button></article>`,
        )
        .join("")
    : `<div class="muse-empty"><strong>${resources.findings?.state === "unconfigured" ? "未接入数据源（含配置入口）" : "已接入但当前窗口 0 数据（零基线）"}</strong></div>`;

  return `<section class="p3-page">
    <header class="p2-head"><div><h1>自愈</h1><p class="p3-lede">告警确认、静默、升级与 Findings 修复。只读快照会禁用全部写操作。</p></div></header>
    <div class="p3-kpis">
      <div class="p3-kpi"><span>连接</span><b>${e(model.configured ? "已接入" : "未接入")}</b><small>${e(model.connection)}</small></div>
      <div class="p3-kpi"><span>活跃告警</span><b>${e(model.items.length)}</b><small>真实条数</small></div>
      <div class="p3-kpi"><span>Findings</span><b>${e(model.findings.length)}</b><small>监控发现</small></div>
      <div class="p3-kpi"><span>写权限</span><b>${writable ? "可写" : "只读"}</b><small>capabilities</small></div>
    </div>
    <section class="p3-panel"><h2>告警运营台</h2>${body}</section>
    <section class="p3-panel"><h2>Findings</h2>${findings}</section>
    ${
      ui.confirm
        ? `<div class="muse-overlay" data-action="alert-confirm-cancel"><div class="muse-modal" role="dialog" aria-label="确认告警操作">
            <h2>${ui.confirm.kind === "silence" ? "确认静默该告警？" : "确认升级该告警？"}</h2>
            <p>${ui.confirm.kind === "silence" ? "静默后该告警不再重复通知，直到取消静默。" : "升级会提升处置优先级并留下审计记录。"}</p>
            <div class="acts"><button class="muse-btn" data-action="alert-confirm-cancel">取消</button>
            <button class="muse-btn primary" data-action="alert-confirm-ok">确认</button></div>
          </div></div>`
        : ""
    }
  </section>`;
}
