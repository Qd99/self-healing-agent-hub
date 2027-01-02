// Minimalist R&D views (HUB-UI-07-B / #98). Lists keep name + key status;
// explanations hide in <details>, detail lives in drawers. Legacy views
// stay reachable below so no existing function is dropped.
import { escapeHtml as e, formatDuration } from "./model.js";
import { renderTracePage } from "./trace-views.js";
import { currentTracePipeline } from "./trace-pipelines.js";
import { currentWorkspace } from "./workspace97-model.js";
import { renderWorkbenchPage } from "./workbench-views.js";
import { renderDeliveryCanvas } from "./v20/domains/delivery/canvas.js";
import { renderDeliveryPage } from "./delivery-views.js";
import { renderJenkinsWorkspace } from "./jenkins-workspace.js";
import { sameBuild } from "./jenkins-workspace-model.js";
import { deliveryLabels } from "./v20/shared/delivery-model.js";
import { renderSmartTests, renderTestCoverage, renderTestRuns, renderTraceList, rndPager, rndStats, rndTabs } from "./prototype-rnd.js";
import { renderTestRetention, renderTraceMerged } from "./rnd-governance-views.js";
import {
  TRACE_KINDS, deliveryGate, deliveryRows, failureGroups,
  initialRnd98State, jenkinsFailureGroups, jenkinsSummary, jobResults,
  qualitySummary, resultLabel, slowSpanIds, spanLabel, testSummary,
  traceSpans, visibleSpans,
} from "./rnd98-model.js";

const rnd = (s) => currentWorkspace(s, "rnd98") || initialRnd98State();
const empty = (title) => `<p class="r98-empty">${e(title)}</p>`;
const more = (label, body, route = "") =>
  `<details class="r98-more" ${route}><summary>${e(label)}</summary>${body}</details>`;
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
  const r = rnd(s);
  if (currentTracePipeline(s))
    return `<div class="r98-page prnd-page">${renderTracePage(s)}
      ${renderTraceMerged(s, r)}
      ${mobileBar([["刷新", "refresh"], ["Jenkins", "navigate", 'data-view="jenkins"']])}</div>`;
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
  return `<div class="r98-page prnd-page">
    ${rndTabs([["list", "Trace 列表"], ["waterfall", "瀑布图"], ["dependency", "服务依赖图"]], r.traceView, "rnd98-trace-view", "链路追踪视图")}
    ${r.traceView === "list" ? renderTraceList(s) : ""}
    ${r.traceView === "dependency" ? `<p class="prnd-boundary">下方只展示已采集到的调用关系，暂不支持按服务汇总。</p>${renderWorkbenchPage(s)}` : ""}
    <div class="prnd-trace-waterfall" ${r.traceView === "waterfall" ? "" : "hidden"}>
    <section class="r98-card"><h2>运行</h2>
      ${tasks.length ? tasks.map((t) => `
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
    </div>
    ${renderTraceMerged(s, r)}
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
  const hasReport = [job?.result?.run, job?.result?.baseline, job?.result?.candidate].some(run => Array.isArray(run?.results));
  const groups = failureGroups(job);
  const rows = jobResults(job).filter((row) =>
    (r.resultFilter === "all" || row.result === r.resultFilter) &&
    (r.testsView !== "cases" || ["fail", "error", "timeout"].includes(row.result)));
  const casePages = Math.max(1, Math.ceil(rows.length / 30));
  const casePage = Math.min(casePages, r.casesPage || 1);
  const selectedCase = jobResults(job).find((row) =>
    `${row.runKey}:${row.id}:${row.attempt}` === r.caseId);
  const jobsBody = s.mode === "demo" ? empty("演示模式不读取独立执行记录")
    : r.jobsState === "loading" ? empty("正在读取…")
    : r.jobsState === "error" ? empty(`读取失败：${r.jobsError}`)
    : r.profiles?.enabled === false ? empty("高级能力未启用")
    : renderTestRuns(jobs, r);
  return `<div class="r98-page prnd-page">
    ${rndTabs([["runs", "运行列表"], ["cases", "失败用例"], ["coverage", "覆盖率 / Flaky"], ["records", "测试工作区"], ["smart", "智能测试台"], ["retention", "生成测试留存"]], r.testsView, "rnd98-tests-view", "测试视图")}
    ${rndStats([["通过率 · 当前报告", summary.passRate == null ? null : `${summary.passRate}%`],
      ["执行 · 当前页", r.jobsState === "ready" ? jobs.length : null], ["用例尝试 · 当前报告", hasReport ? summary.total : null], ["Flaky 用例", null]])}
    ${r.testsView === "coverage" ? renderTestCoverage(job) : ""}
    ${r.testsView === "smart" ? renderSmartTests(s, r, job) : ""}
    <div ${r.testsView === "retention" ? "" : "hidden"}>${renderTestRetention(s, r)}</div>
    <div ${["runs", "cases"].includes(r.testsView) ? "" : "hidden"}>
    <section class="r98-card"><h2>测试执行</h2>${jobsBody}</section>
    <section class="r98-card"><h2>结果</h2>
      ${job ? `${hasReport ? `<p class="r98-big">${summary.passRate == null ? "未采集" : `${summary.passRate}%`}<small> 通过率 · 失败 ${summary.failed}/${summary.total} · 覆盖率未采集</small></p>` : empty("尚无执行报告 · 等待执行结果")}
        ${groups.length ? `<h3>失败分组</h3>${groups.map((g) =>
          `<p class="r98-line"><span>${e(g.key)}</span>${status(`${g.count} 个`, "bad")}</p>`).join("")}` : ""}
        ${chips([["all", "全部"], ["pass", "通过"], ["fail", "失败"], ["error", "异常"], ["timeout", "超时"], ["skip", "跳过"], ["cancelled", "取消"], ["unknown", "未知"]],
          r.resultFilter, "rnd98-result")}
        ${rows.length ? rows.slice((casePage - 1) * 30, casePage * 30).map((row) => `
          <button type="button" class="r98-row" data-action="rnd98-case"
            data-id="${e(`${row.runKey}:${row.id}:${row.attempt}`)}">
            <span class="r98-row-name">${e(row.id)}</span>${status(resultLabel(row.result),
              ["fail", "error", "timeout"].includes(row.result) ? "bad" : "")}</button>`).join("")
          : empty("没有匹配的用例")}
        ${rndPager(casePage, casePages, "rnd98-cases-page")}
        <form id="rnd98-rerun-form" class="r98-form">
          <label class="r98-check"><input type="checkbox" name="confirm" required>
            确认按原配置重跑（${e(job.profile)}${job.kind === "red-green" ? " · 重新固定当前候选" : ""}）</label>
          <button type="submit" class="r98-primary" ${s.mode === "demo" || s.authRequired || s.pendingAction || r.enqueuePending || s.snapshot?.storage?.status === "read-only" ? "disabled" : ""}>重跑</button>
        </form>`
      : r.jobState === "error" ? empty(`执行记录 ${r.jobId} 读取失败：${r.jobError}`)
      : empty(r.jobState === "loading" ? "正在读取…" : "选择一条执行查看结果")}
    </section>
    </div>
    ${selectedCase ? caseDrawer(selectedCase) : ""}
    ${more("完整测试工作区", renderWorkbenchPage(s), `data-route-panel="tests" ${s.consoleRoute?.expanded || r.testsView === "records" ? "open" : ""}`)}
    ${mobileBar([["刷新", "refresh"], ["交付", "navigate", 'data-view="delivery"']])}
  </div>`;
}

/* ---------------- Delivery ---------------- */

export function renderDelivery98(s) {
  const r = rnd(s);
  const rows = deliveryRows(s.snapshot);
  const confirmRow = rows.find((row) => row.entry.task.id === r.deliveryConfirm);
  return `<div class="r98-page prnd-page dc-host">
    ${renderDeliveryCanvas(s.snapshot, rows, s.deliveryCanvas)}
    ${more("发布运营台", `<div class="prnd-release"><p class="prnd-boundary">可查看环境、制品和发布记录，也可准备回滚草稿。暂不支持在此冻结发布、晋级、执行回滚或签结验收。</p>
      <div class="r98-actions">${["冻结发布", "解除冻结", "执行晋级", "执行回滚", "签结业务验收"].map(label =>
        `<button type="button" class="r98-btn" disabled title="暂未开放此操作">${label}</button>`).join("")}</div></div>`)}
    <section class="r98-card"><h2>PR 与 CI</h2>
      ${rows.length ? rows.map((row) => {
        const gate = deliveryGate(row);
        return `<div class="r98-block">
          <p class="r98-line"><span class="r98-row-name">${e(row.entry.title)}</span>
            ${status(deliveryLabels[row.ci.state] || row.ci.state,
              row.ci.state === "failed" ? "bad" : row.ci.state === "passed" ? "ok" : "")}</p>
          <p class="r98-line"><span>${row.target.prNumber ? `PR #${row.target.prNumber}` : "无 PR"}</span>
            ${status(`门禁 ${gate.passed}/${gate.items.length}`)}</p>
          ${more("CI 门禁清单 · 任务快照", gate.items.map((item) =>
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
      ${more("执行权限", `<p>当前交付工作区提供环境观测与回滚草稿。晋级及回滚执行入口已禁用。</p>`)}
      <form class="r98-form">
        <label class="r98-check"><input type="checkbox" disabled>
          执行所需的独立授权尚未取得</label>
        <button type="submit" class="r98-primary" disabled>执行已禁用</button>
      </form>`, "rnd98-delivery-cancel") : ""}
    ${more("核验记录（旧视图）", renderDeliveryPage(s))}
    ${mobileBar([["刷新", "refresh"], ["Jenkins", "navigate", 'data-view="jenkins"']])}
  </div>`;
}

/* ---------------- Jenkins ---------------- */

export function renderJenkins98(s) {
  const work = s.jenkinsWorkspace;
  const feed = work?.builds;
  const builds = feed?.items || [];
  const summary = jenkinsSummary(builds);
  const selected = builds.find((build) => sameBuild(build, work?.selection)) || builds[0];
  const stage = selected?.stages.find((item) => item.id === work?.selection?.stageId) || selected?.stages[0];
  const groups = jenkinsFailureGroups(builds);
  const overview = s.mode !== "demo" && (work?.tab === "overview" || work?.tab === "history") &&
    ["ready", "partial", "stale"].includes(feed?.state) && builds.length > 0;
  return `<div class="r98-page prnd-page" aria-label="完整 Jenkins 工作区">
    ${s.mode === "demo" ? empty("演示模式不读取 Jenkins") : ""}
    ${overview ? `<section class="r98-card jk-overview-summary" aria-label="当前构建窗口">
      <div><h2>${e(feed.jobName || "当前流水线")}</h2>
        <p>${feed.state === "stale" ? "上次读取 · " : ""}最近 ${summary.total} 次构建 · 成功 ${summary.success} · 失败 ${summary.failure} · 运行中 ${summary.running}</p>
        ${groups.length ? `<p>失败分组 · ${groups.map((g) => `${e(g.key)} ${g.count} 次`).join(" · ")}</p>` : ""}
      </div>${stage && work.selection ? `<button type="button" class="r98-btn" data-action="jenkins-stage-log"
        data-number="${selected.number}" data-timestamp="${selected.timestampMs}" data-stage="${e(stage.id)}">构建 #${selected.number} · 查看日志</button>` :
        selected ? `<span>构建 #${selected.number} · 选择阶段后查看日志</span>` : ""}</section>` : ""}
    ${renderJenkinsWorkspace(s)}
    ${mobileBar([["刷新", "refresh"], ["全链路", "navigate", 'data-view="trace"']])}
  </div>`;
}
