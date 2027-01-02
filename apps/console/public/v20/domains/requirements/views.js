import { e } from "../../shared/view.js";
import { can } from "../../shared/can.js";
import { planProgress, requirementsModel } from "./model.js";

function block(title, resource, render, empty) {
  if (!resource || resource.state === "loading")
    return `<section class="p3-panel"><h2>${e(title)}</h2><p class="p3-note">正在读取…</p></section>`;
  if (resource.state === "unconfigured")
    return `<section class="p3-panel"><h2>${e(title)}</h2><div class="muse-empty"><strong>未接入数据源（含配置入口）</strong><p>${e(resource.error || "当前环境尚未配置该来源。")}</p></div></section>`;
  if (resource.state === "error")
    return `<section class="p3-panel"><h2>${e(title)}</h2><div class="muse-banner is-error" role="alert">${e(resource.error)} <button class="muse-btn" data-action="refresh">重试</button></div></section>`;
  return `<section class="p3-panel"><h2>${e(title)}</h2>${render(resource.value) || empty}</section>`;
}

export function renderRequirementsPage(snapshot, resources, ui = {}) {
  const model = requirementsModel({
    inbox: resources.inbox?.value,
    plans: resources.plans?.value,
    issues: resources.issues?.value,
    zentao: resources.zentao?.value,
    draft: resources.draft?.value,
  });
  const writable = can(snapshot, "approve");
  return `<section class="p3-page">
    <header class="p2-head"><div><h1>需求</h1><p class="p3-lede">需求收件箱、计划树、GitHub Issue 草稿与禅道只读对照。空数据保持真实空态。</p></div></header>
    <div class="p3-kpis">
      <div class="p3-kpi"><span>收件箱</span><b>${e(model.inbox.length)}</b><small>待评审需求</small></div>
      <div class="p3-kpi"><span>计划</span><b>${e(model.plans.length)}</b><small>/superagent/plans</small></div>
      <div class="p3-kpi"><span>Issues</span><b>${e(model.issues.length)}</b><small>当前页开放条目</small></div>
      <div class="p3-kpi"><span>禅道</span><b>${e(model.zentao.length)}</b><small>只读</small></div>
    </div>
    ${
      model.empty && resources.inbox?.state === "ready" && resources.plans?.state === "ready"
        ? `<div class="muse-empty"><strong>当前没有需求记录</strong><p>没有收件箱条目，也没有计划树。不会填入示例需求。</p></div>`
        : ""
    }
    ${block("需求收件箱", resources.inbox, (data) =>
      data.items?.length
        ? `<div class="p3-table-wrap"><table class="p3-table"><thead><tr><th>编号</th><th>标题</th><th>状态</th></tr></thead><tbody>${data.items
            .map((row) => `<tr><td>#${e(row.number)}</td><td>${e(row.title)}</td><td>${e(row.requirementStatus || row.state)}</td></tr>`)
            .join("")}</tbody></table></div>`
        : `<div class="muse-empty"><strong>收件箱为空</strong><p>没有待评审需求。</p></div>`,
    )}
    ${block("计划树", resources.plans, (data) =>
      data.plans?.length
        ? data.plans
            .map((plan) => {
              const progress = planProgress(plan);
              return `<article class="p3-card"><b>${e(plan.goal)}</b><p class="p3-note">${e(progress.done)}/${e(progress.total)} 节点 · ${e(plan.status)}</p><ul>${(plan.nodes ?? [])
                .map((node) => `<li>${e(node.title || node.key)} · ${e(node.status)}</li>`)
                .join("")}</ul></article>`;
            })
            .join("")
        : `<div class="muse-empty"><strong>暂无计划树</strong><p>没有已保存的 SuperAgent 计划，不展示示例拆解。</p></div>`,
    )}
    ${block("GitHub Issues", resources.issues, (data) =>
      data.items?.length
        ? `<div class="p3-table-wrap"><table class="p3-table"><thead><tr><th>编号</th><th>标题</th><th>状态</th></tr></thead><tbody>${data.items
            .map((row) => `<tr><td><button class="p2-link" data-action="req-issue" data-number="${e(row.number)}">#${e(row.number)}</button></td><td>${e(row.title)}</td><td>${e(row.state)}</td></tr>`)
            .join("")}</tbody></table></div>`
        : `<div class="muse-empty"><strong>当前页没有 Issue</strong></div>`,
    )}
    ${block("禅道需求（只读）", resources.zentao, (data) => {
      const rows = data.items ?? data.stories ?? [];
      return rows.length
        ? `<ul>${rows.map((row) => `<li>${e(row.title || row.name || row.id)}</li>`).join("")}</ul>`
        : `<div class="muse-empty"><strong>已接入但当前窗口 0 数据（零基线）</strong><p>禅道当前没有可展示需求。</p></div>`;
    })}
    <section class="p3-panel">
      <h2>Issue 草稿</h2>
      ${
        ui.issueNumber
          ? `<p>当前 Issue #${e(ui.issueNumber)}</p>
             <form id="v20-issue-draft" class="p3-form">
               <input type="hidden" name="number" value="${e(ui.issueNumber)}">
               <input type="hidden" name="expectedVersion" value="${e(resources.draft?.value?.version ?? resources.draft?.value?.expectedVersion ?? 0)}">
               <input type="hidden" name="baseHash" value="${e(resources.draft?.value?.baseHash || resources.draft?.value?.contractHash || "")}">
               <input type="hidden" name="baseUpdatedAt" value="${e(resources.draft?.value?.baseUpdatedAt || resources.draft?.value?.updatedAt || "")}">
               <label>标题<input name="title" value="${e(resources.draft?.value?.title || "")}" ${writable ? "" : "disabled"}></label>
               <label>正文<textarea name="body" rows="5" ${writable ? "" : "disabled"}>${e(resources.draft?.value?.body || "")}</textarea></label>
               <button class="muse-btn primary" type="submit" ${writable ? "" : "disabled"}>保存草稿</button>
             </form>
             <p class="p3-note">发布状态：${e(resources.draft?.value?.publication?.status || resources.draft?.value?.status || "尚未保存草稿")}</p>`
          : `<p class="p3-note">选择一条 Issue 后可读取或保存草稿。</p>`
      }
    </section>
  </section>`;
}
