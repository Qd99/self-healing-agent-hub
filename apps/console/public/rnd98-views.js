// Minimalist R&D views (HUB-UI-07-B / #98). Lists keep name + key status;
// explanations hide in <details>, detail lives in drawers. Legacy views
// stay reachable below so no existing function is dropped.
import { escapeHtml as e, formatDuration } from "./model.js";
import { renderTracePage } from "./trace-views.js";
import { currentTracePipeline } from "./trace-pipelines.js";
import { currentWorkspace } from "./workspace97-model.js";
import { renderWorkbenchPage } from "./workbench-views.js";
import { renderDeliveryPage } from "./delivery-views.js";
import { renderJenkinsWorkspace } from "./jenkins-workspace.js";
import { buildStatus, canImportJenkinsBuild, sameBuild, stageStatus } from "./jenkins-workspace-model.js";
import { deliveryLabels } from "./v20/shared/delivery-model.js";
import {
  TRACE_KINDS, deliveryGate, deliveryRows, failureGroups,
  initialRnd98State, jenkinsFailureGroups, jenkinsSummary, jobResults,
  qualitySummary, resultLabel, slowSpanIds, spanLabel, testSummary,
  traceSpans, visibleSpans,
} from "./rnd98-model.js";

const rnd = (s) => currentWorkspace(s, "rnd98") || initialRnd98State();
const empty = (title) => `<p class="r98-empty">${e(title)}</p>`;
const more = (label, body) =>
  `<details class="r98-more"><summary>${e(label)}</summary>${body}</details>`;
const status = (label, tone = "") =>
  `<span class="r98-status ${tone ? `is-${tone}` : ""}">${e(label)}</span>`;
const mobileBar = (items) => `<nav class="r98-mobilebar" aria-label="主操作">
  ${items.map(([label, action, attrs = ""]) =>
    `<button type="button" data-action="${action}" ${attrs}>${e(label)}</button>`).join("")}</nav>`;
const chips = (items, current, action) => `<div class="r98-chips" role="group">
  ${items.map(([value, label]) =>
    `<button type="button" class="r98-chip ${value === current ? "is-on" : ""}"
      data-action="${action}" data-value="${e(value)}" aria-pressed="${value === current}">${e(label)}</button>`).join("")}</div>`;
const drawer = (title, body, closeAction) => `<aside class="r98-drawer" aria-label="${e(title)}">
  <header><button type="button" class="r98-back" data-action="${closeAction}">‹ 返回</button>
  <h2>${e(title)}</h2></header>${body}</aside>`;
const props = (rows) => `<dl class="r98-props">${rows.map(([k, v]) =>
  `<div><dt>${e(k)}</dt><dd>${v}</dd></div>`).join("")}</dl>`;
const taskStatus = (item) => item.reviewState === "pending" ? "待审批"
  : ({ running: "运行中", failed: "失败", completed: "已完成",
       pending: "队列中", cancelled: "已取消" })[item.status?.status] || "未知";

/* ---------------- Trace ---------------- */

function spanDrawer(span, slow) {
  return drawer(spanLabel(span), `
    ${status(span.state || "未知", span.state === "failed" || span.state === "error" ? "bad" : "")}
    ${slow ? status("慢调用", "slow") : ""}
    ${props([
      ["耗时", span.duration ? e(formatDuration(span.duration)) : "未采集"],
      ["起始偏移", e(formatDuration(span.start))],
      ["口径", span.durationSource === "reported" ? "自报" : span.durationSource === "gap" ? "观测间隔" : "未采集"],
      ["Worker", e(span.workerId || "未提供")],
      ["Attempt", e(span.attempt || "未提供")],
    ])}
    ${span.detail ? `<p>${e(span.detail)}</p>` : ""}
    ${more("原始事件", `<pre class="r98-json">${e(JSON.stringify(span.event, null, 2))}</pre>`)}`,
  "rnd98-span-close");
}

export function renderTrace98(s) {
  if (currentTracePipeline(s))
    return `<div class="r98-page">${renderTracePage(s)}
      ${mobileBar([["刷新", "refresh"], ["Jenkins", "navigate", 'data-view="jenkins"']])}</div>`;
  const r = rnd(s);
  const tasks = s.snapshot?.tasks || [];
  const item = tasks.find((t) => t.task.id === s.traceSelected) || tasks[0];
  const { spans, total, source } = item ? traceSpans(item) : { spans: [], total: 0, source: "steps" };
  const slow = slowSpanIds(spans, total);
  const visible = visibleSpans(spans, total, r.traceKind);
  const selected = spans.find((span) => span.id === r.traceSpanId);
  const quality = qualitySummary(r.quality);
  const qualityBody = s.mode === "demo" ? empty("演示模式不读取质量账本")
    : r.qualityState === "loading" ? empty("正在读取…")
    : r.qualityState === "error" ? empty(`读取失败：${r.qualityError}`)
    : quality.runs ? `<p class="r98-big">${quality.average ?? "—"}<small> 平均分 · ${quality.scored}/${quality.runs} 已评分</small></p>`
    : empty("暂无质量记录");
  return `<div class="r98-page">
    <section class="r98-card"><h2>运行</h2>
      ${tasks.length ? tasks.slice(0, 12).map((t) => `
        <button type="button" class="r98-row ${item === t ? "is-on" : ""}"
          data-action="rnd98-run" data-id="${e(t.task.id)}">
          <span class="r98-row-name">${e(t.title)}</span>${status(taskStatus(t),
            t.status?.status === "failed" ? "bad" : "")}</button>`).join("")
        : empty("暂无运行记录")}
    </section>
    <section class="r98-card"><h2>${item ? e(item.title) : "调用链"}</h2>
      ${chips(TRACE_KINDS, r.traceKind, "rnd98-trace-kind")}
      ${source === "steps" ? empty("该任务没有采集到阶段观测 · 未采集")
      : visible.length ? visible.map((span) => `
        <button type="button" class="r98-span ${slow.has(span.id) ? "is-slow" : ""}"
          data-action="rnd98-span" data-id="${e(span.id)}">
          <span class="r98-span-name">${e(spanLabel(span))}${slow.has(span.id) ? " · 慢" : ""}</span>
          <span class="r98-track"><i style="left:${total ? (span.start / total) * 100 : 0}%;width:${Math.max(1, total ? (span.duration / total) * 100 : 0)}%"></i></span>
          <span class="r98-span-ms">${span.duration ? e(formatDuration(span.duration)) : "—"}</span>
        </button>`).join("") : empty(spans.length ? "没有匹配的 Span" : "该任务没有采集到阶段观测")}
      ${more("口径说明", `<p>${source === "observation"
        ? "条宽为 Worker 自报耗时，缺失时用同 attempt 相邻观测间隔。时间为 Hub 接收时刻，非因果顺序。"
        : "执行步骤不生成瀑布条；有 Worker 观测事件后显示调用链。"}</p>`)}
      ${item ? `<div class="r98-actions"><button type="button" class="r98-btn"
        data-action="open-task" data-id="${e(item.task.id)}">任务详情</button></div>` : ""}
    </section>
    <section class="r98-card"><h2>Trace 质量</h2>${qualityBody}
      ${quality.recent.length ? more("最近记录", quality.recent.map((run) =>
        `<p>${e(run.id || "")} · ${run.score ?? "未评分"}</p>`).join("")) : ""}
    </section>
    ${selected ? spanDrawer(selected, slow.has(selected.id)) : ""}
    ${more("完整全链路（旧视图）", renderTracePage(s))}
    ${mobileBar([["刷新", "refresh"], ["任务", "navigate", 'data-view="tasks"']])}
  </div>`;
}

/* ---------------- Tests ---------------- */

function caseDrawer(row) {
  return drawer(row.id, `
    ${status(resultLabel(row.result), ["fail", "error", "timeout"].includes(row.result) ? "bad" : "")}
    ${props([
      ["来源", e(row.runLabel)], ["轮次", e(row.attempt ?? "—")],
      ["耗时", row.durationMs != null ? e(formatDuration(row.durationMs)) : "未采集"],
      ["断言失败", row.assertion ? "是" : "否"],
    ])}`, "rnd98-case-close");
}

export function renderTests98(s) {
  const r = rnd(s);
  const jobs = (r.jobs?.items || []).filter((j) => ["test", "red-green"].includes(j.kind));
  const job = r.job?.id === r.jobId && !["loading", "error"].includes(r.jobState) ? r.job : null;
  const summary = testSummary(job);
  const groups = failureGroups(job);
  const rows = jobResults(job).filter((row) =>
    r.resultFilter === "all" || row.result === r.resultFilter);
  const selectedCase = jobResults(job).find((row) =>
    `${row.runKey}:${row.id}:${row.attempt}` === r.caseId);
  const jobsBody = s.mode === "demo" ? empty("演示模式不读取独立执行记录")
    : r.jobsState === "loading" ? empty("正在读取…")
    : r.jobsState === "error" ? empty(`读取失败：${r.jobsError}`)
    : jobs.length ? jobs.slice(0, 12).map((j) => `
        <button type="button" class="r98-row ${r.jobId === j.id ? "is-on" : ""}"
          data-action="rnd98-job" data-id="${e(j.id)}">
          <span class="r98-row-name">${e(j.profile)}</span>${status(j.state,
            j.state === "failed" ? "bad" : "")}</button>`).join("")
    : empty("暂无独立测试执行");
  return `<div class="r98-page">
    <section class="r98-card"><h2>测试执行</h2>${jobsBody}</section>
    <section class="r98-card"><h2>结果</h2>
      ${job ? `<p class="r98-big">${summary.passRate ?? "—"}%<small> 通过率 · 失败 ${summary.failed}/${summary.total} · 覆盖率未采集</small></p>
        ${groups.length ? `<h3>失败分组</h3>${groups.map((g) =>
          `<p class="r98-line"><span>${e(g.key)}</span>${status(`${g.count} 个`, "bad")}</p>`).join("")}` : ""}
        ${chips([["all", "全部"], ["pass", "通过"], ["fail", "失败"], ["skip", "跳过"]],
          r.resultFilter, "rnd98-result")}
        ${rows.length ? rows.slice(0, 30).map((row) => `
          <button type="button" class="r98-row" data-action="rnd98-case"
            data-id="${e(`${row.runKey}:${row.id}:${row.attempt}`)}">
            <span class="r98-row-name">${e(row.id)}</span>${status(resultLabel(row.result),
              ["fail", "error", "timeout"].includes(row.result) ? "bad" : "")}</button>`).join("")
          : empty("没有匹配的用例")}
        <form id="rnd98-rerun-form" class="r98-form">
          <label class="r98-check"><input type="checkbox" name="confirm" required>
            确认按原配置重跑（${e(job.profile)}）</label>
          <button type="submit" class="r98-primary" ${s.mode === "demo" || s.pendingAction ? "disabled" : ""}>重跑</button>
        </form>`
      : r.jobState === "error" ? empty(`执行记录 ${r.jobId} 读取失败：${r.jobError}`)
      : empty(r.jobState === "loading" ? "正在读取…" : "选择一条执行查看结果")}
    </section>
    ${selectedCase ? caseDrawer(selectedCase) : ""}
    ${more("完整测试工作区（旧视图）", renderWorkbenchPage(s))}
    ${mobileBar([["刷新", "refresh"], ["交付", "navigate", 'data-view="delivery"']])}
  </div>`;
}

/* ---------------- Delivery ---------------- */

export function renderDelivery98(s) {
  const r = rnd(s);
  const rows = deliveryRows(s.snapshot);
  const confirmRow = rows.find((row) => row.entry.task.id === r.deliveryConfirm);
  return `<div class="r98-page">
    <section class="r98-card"><h2>PR 与 CI</h2>
      ${rows.length ? rows.map((row) => {
        const gate = deliveryGate(row);
        return `<div class="r98-block">
          <p class="r98-line"><span class="r98-row-name">${e(row.entry.title)}</span>
            ${status(deliveryLabels[row.ci.state] || row.ci.state,
              row.ci.state === "failed" ? "bad" : row.ci.state === "passed" ? "ok" : "")}</p>
          <p class="r98-line"><span>${row.target.prNumber ? `PR #${row.target.prNumber}` : "无 PR"}</span>
            ${status(`门禁 ${gate.passed}/${gate.items.length}`)}</p>
          ${more("CI 门禁清单", gate.items.map((item) =>
            `<p class="r98-line"><span>${item.ok ? "✓" : "○"} ${e(item.label)}</span><small>${e(item.note)}</small></p>`).join(""))}
          <div class="r98-actions">
            <button type="button" class="r98-btn" data-action="open-task"
              data-id="${e(row.entry.task.id)}">任务</button>
            <button type="button" class="r98-btn" data-action="select-approval"
              data-id="${e(row.entry.task.id)}">审批</button>
            <button type="button" class="r98-btn" data-action="rnd98-delivery-confirm"
              data-id="${e(row.entry.task.id)}" data-op="promote">晋级</button>
            <button type="button" class="r98-btn" data-action="rnd98-delivery-confirm"
              data-id="${e(row.entry.task.id)}" data-op="rollback">回滚</button>
          </div></div>`;
      }).join("") : empty("暂无 PR 与 CI 记录")}
      ${r.deliveryNote ? `<p role="status">${e(r.deliveryNote)}</p>` : ""}
    </section>
    ${confirmRow ? drawer("二次确认", `
      <p>${e(confirmRow.entry.title)}</p>
      <p>${e(deliveryGate(confirmRow).blockedReason)}</p>
      ${more("待后端接口需求", `<p>需要：可信部署回执读取（版本/制品/环境）、
        POST 晋级与回滚（带审批与幂等键）、执行结果回写。接口接通前此按钮禁用，不做假操作。</p>`)}
      <form class="r98-form">
        <label class="r98-check"><input type="checkbox" disabled>
          我已核对门禁清单（接口未接通，暂不可确认）</label>
        <button type="submit" class="r98-primary" disabled>待后端接口</button>
      </form>`, "rnd98-delivery-cancel") : ""}
    ${more("核验记录（旧视图）", renderDeliveryPage(s))}
    ${mobileBar([["刷新", "refresh"], ["Jenkins", "navigate", 'data-view="jenkins"']])}
  </div>`;
}

/* ---------------- Jenkins ---------------- */

export function renderJenkins98(s) {
  const r = rnd(s);
  const work = s.jenkinsWorkspace;
  const builds = work?.builds?.items || [];
  const summary = jenkinsSummary(builds);
  const groups = jenkinsFailureGroups(builds);
  const selected = builds.find((b) => sameBuild(b, work?.selection)) || builds[0];
  const detail = work?.detail;
  const logText = r.logOpen && ["ready", "partial"].includes(detail?.state)
    ? detail.data?.text : "";
  const buildsBody = s.mode === "demo" ? empty("演示模式不读取 Jenkins")
    : !work || work.builds?.state === "loading" ? empty("正在读取…")
    : work.builds?.state === "unconfigured" ? empty("未配置 Jenkins 来源")
    : builds.length ? builds.slice(0, 15).map((build) => {
        const st = buildStatus(build);
        return `<button type="button" class="r98-row ${selected === build ? "is-on" : ""}"
          data-action="jenkins-select-build"
          data-number="${build.number}" data-timestamp="${build.timestampMs}">
          <span class="r98-row-name">#${build.number}</span>${status(st.label,
            st.tone === "error" ? "bad" : st.tone === "success" ? "ok" : "")}</button>`;
      }).join("")
    : empty("暂无构建记录");
  return `<div class="r98-page">
    <section class="r98-card"><h2>${e(work?.job?.jobName || work?.builds?.jobName || "Jenkins")}</h2>
      <p class="r98-big">${summary.success}/${summary.total}<small> 成功 · 失败 ${summary.failure} · 运行中 ${summary.running}</small></p>
      ${buildsBody}
      ${groups.length ? `<h3>失败分组</h3>${groups.map((g) =>
        `<p class="r98-line"><span>${e(g.key)}</span>${status(`${g.count} 次`, "bad")}</p>`).join("")}` : ""}
    </section>
    ${selected && builds.length ? `<section class="r98-card"><h2>构建 #${selected.number}</h2>
      ${(selected.stages || []).map((stage) => {
        const st = stageStatus(stage);
        return `<p class="r98-line"><span>${e(stage.name)}</span>${status(st.label,
          st.tone === "error" ? "bad" : st.tone === "success" ? "ok" : "")}</p>`;
      }).join("") || empty("该构建没有阶段记录")}
      <div class="r98-actions">
        <button type="button" class="r98-btn" data-action="rnd98-log">
          ${r.logOpen ? "收起日志" : "查看日志"}</button>
        <button type="button" class="r98-btn" data-action="ci-import-open"
          ${canImportJenkinsBuild(s) ? "" : "disabled"}>导入失败构建</button>
        <button type="button" class="r98-btn" data-action="jenkins-open-trace"
          data-job="${e(work?.builds?.jobName || "")}" data-build="${selected.number}">全链路</button>
      </div>
      ${r.logOpen ? (logText
        ? `<pre class="r98-json" tabindex="0">${e(logText)}</pre>`
        : empty(detail?.state === "loading" ? "正在读取日志…" : "日志未采集或无权查看，完整日志见旧视图")) : ""}
    </section>` : ""}
    ${more("触发构建（待后端）", `<p>现有接口只有只读构建/日志与失败构建导入
      （integrations/jenkins/builds），没有触发构建接口。需要：POST 触发构建
      （参数校验、权限、幂等键、队列回执）后在此接通，不做假按钮。</p>`)}
    ${more("完整 Jenkins 工作区（旧视图）", renderJenkinsWorkspace(s))}
    ${mobileBar([["刷新", "refresh"], ["全链路", "navigate", 'data-view="trace"']])}
  </div>`;
}
