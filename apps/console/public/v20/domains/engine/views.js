import { e } from "../../shared/view.js";
import { can } from "../../shared/can.js";
import { CONFIG_CONFLICT, SIM_FALLBACK, enginePageModel } from "./model.js";

export function renderEnginePage(snapshot, resources, ui = {}) {
  const model = enginePageModel(snapshot, resources);
  const writable = can(snapshot, "updateRules");
  const disabled = writable ? "" : "disabled";
  const breakers = model.breakers?.items ?? [];
  const breakerNote = model.breakers?.configured
    ? "已接入真实熔断指标"
    : "未接入真实指标，不展示演示熔断状态";
  return `<section class="p3-page">
    <header class="p2-head"><div><h1>引擎</h1><p class="p3-lede">路由规则、只读模拟器、T0–T4 信任阶梯与日预算熔断。保存必须携带 expectedConfigRevision。</p></div></header>
    ${ui.conflict ? `<div class="muse-banner is-error p3-conflict" role="alert">${e(ui.conflict || CONFIG_CONFLICT)} <button class="muse-btn" data-action="refresh">一键刷新</button></div>` : ""}
    <div class="p3-kpis">
      <div class="p3-kpi"><span>路由规则</span><b>${e(model.enabled)} / ${e(model.rules.length)}</b><small>启用 / 全部</small></div>
      <div class="p3-kpi"><span>规则版本</span><b>${e(model.revision)}</b><small>expectedConfigRevision</small></div>
      <div class="p3-kpi"><span>信任阶梯</span><b>${e(model.trust?.enabled ? "已启用" : "未启用")}</b><small>${e(model.trust?.note || "未启用自动放行策略")}</small></div>
      <div class="p3-kpi"><span>熔断</span><b>${e(model.breakers?.configured ? "已接入" : "未接入")}</b><small>${e(breakerNote)}</small></div>
    </div>
    <section class="p3-panel">
      <h2>规则模拟器</h2>
      <form id="v20-rule-sim" class="p3-form">
        <label>任务类型<input name="taskType" value="${e(ui.simType || "lint-error")}"></label>
        <button class="muse-btn primary" type="submit">模拟派活</button>
      </form>
      <p class="p3-note" id="simOut">${e(model.simulation?.message || "选择任务类型后模拟。模拟器只读，不产生写副作用。")}</p>
    </section>
    <section class="p3-panel">
      <h2>路由规则</h2>
      ${
        model.rules.length
          ? `<div class="p3-table-wrap"><table class="p3-table"><thead><tr><th>规则</th><th>匹配</th><th>状态</th><th>操作</th></tr></thead><tbody>${model.rules
              .map(
                (rule) => `<tr><td>${e(rule.name || rule.id)}</td><td class="p3-hash">${e(rule.match?.taskType || "未声明")}</td><td>${rule.enabled ? "启用" : "停用"}</td>
                <td><button class="muse-btn" data-action="rule-toggle" data-id="${e(rule.id)}" data-enabled="${rule.enabled ? "0" : "1"}" ${disabled}>${rule.enabled ? "停用" : "启用"}</button></td></tr>`,
              )
              .join("")}</tbody></table></div>`
          : `<div class="muse-empty"><strong>暂无路由规则</strong><p>模拟时将返回「${e(SIM_FALLBACK)}」。</p></div>`
      }
    </section>
    <section class="p3-panel">
      <h2>T0–T4 信任阶梯</h2>
      <p class="p3-note">${e((model.trust?.note || "未启用自动放行策略").replace(/[。．.]+$/, ""))}。T3/T4 始终人工审批。</p>
      <form id="v20-trust-form" class="p3-form">
        <input type="hidden" name="configRevision" value="${e(model.trust?.configRevision ?? 0)}">
        <label class="p3-check"><input type="checkbox" name="enabled" ${model.trust?.enabled ? "checked" : ""} ${disabled}> <span>启用自动放行（仍 fail-closed）</span></label>
        <button class="muse-btn primary" type="submit" ${disabled}>保存信任阶梯</button>
      </form>
    </section>
    <section class="p3-panel">
      <h2>日预算熔断</h2>
      <p class="p3-note">${e(model.budget?.note || breakerNote)}</p>
      <form id="v20-budget-form" class="p3-form">
        <input type="hidden" name="configRevision" value="${e(model.budget?.configRevision ?? 0)}">
        <label>日预算上限（USD）<input name="dailyLimitUsd" type="number" min="0" step="0.01" value="${e(model.budget?.dailyLimitUsd ?? "")}" ${disabled}></label>
        <button class="muse-btn primary" type="submit" ${disabled}>保存熔断策略</button>
      </form>
      <ul>${(breakers.length ? breakers : [{ name: "日预算熔断", state: "unconfigured", note: breakerNote }])
        .map((row) => `<li>${e(row.name)} · ${e(row.state)} · ${e(row.note || "")}</li>`)
        .join("")}</ul>
    </section>
    <section class="p3-panel">
      <h2>修复策略</h2>
      <p class="p3-note">${resources.repair?.state === "error" ? e(resources.repair.error) : e(model.repair?.status || model.repair?.policy?.status || "已读取当前修复策略或保持空态")}</p>
    </section>
  </section>`;
}
