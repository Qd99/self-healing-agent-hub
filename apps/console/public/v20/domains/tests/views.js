import { e } from "../../shared/view.js";
import { can } from "../../shared/can.js";
import { TESTS_TABS, evalEmpty, testsTab } from "./model.js";

function banner(resource) {
  if (resource?.state === "error")
    return `<div class="muse-banner is-error" role="alert">${e(resource.error)} <button class="muse-btn" data-action="refresh">重试</button></div>`;
  return "";
}

export function renderTestsPage(snapshot, resources = {}, ui = {}) {
  const tab = testsTab(ui.tab);
  const writable = can(snapshot, "trigger") || can(snapshot, null);
  const tabs = TESTS_TABS.map(
    ([id, label]) =>
      `<button class="p3-chip ${tab === id ? "sel" : ""}" data-action="tests-tab" data-tab="${e(id)}">${e(label)}</button>`,
  ).join("");
  const reports = resources.reports;
  const runs =
    reports?.state === "ready"
      ? reports.value?.items ?? []
      : [];
  const runTable = reports?.state === "error" || reports?.state === "unconfigured"
    ? `<div class="muse-empty"><strong>${reports.state === "error" ? "测试记录读取失败" : "测试记录未接入或为空"}</strong><p>${e(reports.error || "没有真实单测运行记录。")}</p></div>`
    : !runs.length
      ? `<div class="muse-empty"><strong>当前没有测试运行记录</strong><p>live 模式不填充演示用例或通过率。</p></div>`
      : `<div class="p3-table-wrap"><table class="p3-table"><thead><tr><th>记录</th><th>版本</th><th>时间</th></tr></thead><tbody>${runs
          .map(
            (row) =>
              `<tr><td>${e(row.key || row.id || "未命名")}</td><td>${e(row.version ?? "—")}</td><td>${e(row.at || "")}</td></tr>`,
          )
          .join("")}</tbody></table></div>
        <div class="p3-cards">${runs
          .map((row) => `<article class="p3-card"><b>${e(row.key || row.id || "未命名")}</b><p>${e(row.at || "")}</p></article>`)
          .join("")}</div>`;

  const evals = resources.evals;
  const evalBlock =
    evals?.state === "error"
      ? banner(evals)
      : evalEmpty(evals)
        ? `<div class="muse-empty" data-eval-empty><strong>尚未执行评测批次</strong><p>没有真实评测运行，不展示通过率或 A/B 对比图。</p>
            <button class="muse-btn primary" data-action="eval-run" ${writable ? "" : "disabled"}>触发评测</button></div>`
        : `<div class="p3-table-wrap"><table class="p3-table"><thead><tr><th>批次</th><th>数据集</th><th>状态</th><th>通过率</th></tr></thead><tbody>${(
            evals.runs || []
          )
            .map(
              (run) =>
                `<tr><td>${e(run.id)}</td><td>${e(run.datasetId)}</td><td>${e(run.status)}</td><td>${
                  run.passRate == null ? "尚无评分" : e(String(run.passRate))
                }</td></tr>`,
            )
            .join("")}</tbody></table></div>
          <button class="muse-btn" data-action="eval-run" ${writable ? "" : "disabled"}>再次触发评测</button>`;

  const gov =
    ui.record === "unattended"
      ? resources.governance?.state === "ready"
        ? `<p class="p3-note">已读取无人值守治理批次 ${e(resources.governance.value?.items?.length ?? 0)} 条。</p>`
        : `<div class="muse-empty"><strong>无人值守治理未接入或读取失败</strong><p>${e(resources.governance?.error || "保留深链 #tests?record=unattended。")}</p></div>`
      : `<p class="p3-note"><a href="#tests?record=unattended">打开无人值守测试深链</a></p>`;

  return `<section class="p3-page p4-page" data-page="tests">
    <header class="p2-head"><div><h1>测试</h1><p class="p3-lede">单测治理、保留策略、禅道复测与 AI 评测集。默认 live 模式不展示原型通过率。</p></div></header>
    <div class="p3-pills">${tabs}</div>
    ${tab === "eval" ? `<section class="p3-panel"><h2>AI 评测集</h2>${evalBlock}</section>` : ""}
    ${tab === "governance" || ui.record === "unattended" ? `<section class="p3-panel"><h2>无人值守治理</h2>${gov}</section>` : ""}
    ${tab === "runs" || tab === "cases" || tab === "coverage" ? `<section class="p3-panel"><h2>${e(TESTS_TABS.find(([id]) => id === tab)?.[1] || "运行列表")}</h2>${runTable}</section>` : ""}
    <section class="p3-panel"><h2>保留策略 / 禅道复测</h2>
      ${
        resources.retention?.state === "ready"
          ? `<p class="p3-note">已读取测试保留策略。</p>`
          : `<div class="muse-empty"><strong>保留策略或禅道复测未接入</strong><p>${e(resources.retention?.error || "未配置时保持诚实空态。")}</p></div>`
      }
    </section>
  </section>`;
}
