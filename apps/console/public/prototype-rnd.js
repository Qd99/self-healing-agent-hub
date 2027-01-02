import { escapeHtml as e, formatDuration } from "./model.js";
import { jobResults, testSummary, traceSpans } from "./rnd98-model.js";

export const rndTabs = (items, value, action, label) => `<nav class="prnd-tabs" aria-label="${e(label)}">${items.map(([key, title]) =>
  `<button type="button" data-action="${action}" data-value="${key}" class="${key === value ? "is-active" : ""}" aria-pressed="${key === value}">${e(title)}</button>`).join("")}</nav>`;
export const rndStats = rows => `<div class="prnd-stats">${rows.map(([label, value]) =>
  `<div><span>${e(label)}</span><b>${e(value ?? "未采集")}</b></div>`).join("")}</div>`;
const date = value => value && Number.isFinite(Date.parse(value))
  ? new Date(value).toLocaleString("zh-CN", { timeZone: "Asia/Shanghai", hour12: false }) : "未采集";
const jobState = value => ({ queued: "等待", running: "运行中", completed: "执行结束",
  failed: "失败", cancelled: "已取消", unknown: "待核对", reconciled: "已核对" })[value] || "未知";
const testKind = kind => kind === "red-green" ? "修复前后对照" : "常规测试";
const table = (head, body, label) => `<div class="prnd-table-scroll" tabindex="0" role="region" aria-label="${e(label)}"><table class="prnd-table"><thead><tr>${head.map(h => `<th>${e(h)}</th>`).join("")}</tr></thead><tbody>${body}</tbody></table></div>`;
export const rndPager = (page, count, action) => count > 1 ? `<nav class="prnd-pager" aria-label="分页">
  <button type="button" class="r98-btn" data-action="${action}" data-value="${page - 1}" ${page <= 1 ? "disabled" : ""}>上一页</button>
  <span>${page} / ${count}</span><button type="button" class="r98-btn" data-action="${action}" data-value="${page + 1}" ${page >= count ? "disabled" : ""}>下一页</button></nav>` : "";

export function renderTraceList(s) {
  const tasks = s.snapshot?.tasks || [];
  if (!tasks.length) return '<p class="r98-empty">暂无运行记录</p>';
  return table(["Trace", "根操作", "Spans", "耗时", "状态"], tasks.map(item => {
    const trace = traceSpans(item);
    const observed = trace.source === "observation";
    return `<tr><td><button type="button" class="prnd-link" data-action="rnd98-run" data-id="${e(item.task.id)}">${e(item.task.id)}</button></td>
      <td>${e(item.title)}</td><td>${observed ? trace.spans.length : "未采集"}</td>
      <td>${observed ? e(formatDuration(trace.total)) : "未采集"}</td><td>${e(item.status?.status || "未知")}</td></tr>`;
  }).join(""), "Trace 列表");
}

export function renderTestRuns(jobs, r) {
  const rows = jobs.filter(job => r.runFilter === "all" || !r.runFilter || job.state === r.runFilter);
  const filters = rndTabs([["all", "全部"], ["completed", "执行结束"], ["failed", "失败"], ["running", "运行中"], ["queued", "等待"]], r.runFilter, "rnd98-run-filter", "当前页运行筛选");
  return filters + (rows.length ? table(["运行", "执行配置", "类型", "创建时间", "状态"], rows.map(job =>
    `<tr class="${r.jobId === job.id ? "is-selected" : ""}"><td><button type="button" class="prnd-link" data-action="rnd98-job" data-id="${e(job.id)}">${e(job.id)}</button></td>
    <td>${e(job.profile)}</td><td>${testKind(job.kind)}</td><td>${e(date(job.createdAt))}</td><td>${e(jobState(job.state))}</td></tr>`).join(""), "测试执行") : '<p class="r98-empty">暂无匹配的独立测试执行</p>') +
    rndPager(r.jobs?.page || r.jobsPage, r.jobs?.pageCount || 1, "rnd98-jobs-page");
}

export function renderTestCoverage(job) {
  const rows = jobResults(job);
  const slow = rows.filter(row => Number.isFinite(row.durationMs)).sort((a, b) => b.durationMs - a.durationMs).slice(0, 10);
  return `<section class="r98-card"><h2>覆盖率 / Flaky</h2>
    ${rndStats([["覆盖率", null], ["历史 Flaky", null], ["已隔离用例", null], ["当前报告尝试", job?.result ? rows.length : null]])}
    <p class="prnd-boundary">暂未采集覆盖率和历史不稳定用例。下方展示当前报告中耗时最长的用例。</p>
    <h3>最慢用例 · 当前报告</h3>${slow.length ? table(["用例", "报告", "轮次", "耗时"], slow.map(row =>
      `<tr><td>${e(row.id)}</td><td>${e(row.runLabel)}</td><td>${e(row.attempt)}</td><td>${e(formatDuration(row.durationMs))}</td></tr>`).join(""), "最慢用例") : '<p class="r98-empty">选择有耗时数据的执行报告</p>'}</section>`;
}

const unavailable = (title, reason, actions) => `<section class="r98-card"><h2>${e(title)}</h2>
  <p class="prnd-boundary">${e(reason)}</p><div class="r98-actions">${actions.map(action =>
    `<button type="button" class="r98-btn" disabled title="${e(reason)}">${e(action)}</button>`).join("")}</div></section>`;

export function renderSmartTests(s, r, job) {
  const profiles = (r.profiles?.profiles || []).filter(p => ["test", "red-green"].includes(p.kind));
  const canEnqueue = s.mode === "live" && !s.authRequired && !s.pendingAction && !r.enqueuePending &&
    s.snapshot?.storage?.status !== "read-only" && r.profiles?.enabled === true;
  const candidates = (s.snapshot?.tasks || []).filter(t => t.proposal?.version === 2 && t.proposal.candidate && t.approvalFlow);
  const groups = testSummary(job);
  return `<div class="prnd-smart" aria-label="智能测试台"><section class="r98-card"><h2>智能测试台</h2>
    <h3>按配置运行测试</h3>${profiles.length ? `<form id="rnd98-enqueue-form" class="prnd-enqueue">
      <label>执行配置<select name="profile" required>${profiles.map(p => `<option value="${e(p.id)}">${e(p.id)} · ${testKind(p.kind)}</option>`).join("")}</select></label>
      ${profiles.some(p => p.kind === "red-green") ? `<label>修复前后对照候选<select name="taskId"><option value="">仅对照测试需要选择候选</option>${candidates.map(t => `<option value="${e(t.task.id)}">${e(t.title)}</option>`).join("")}</select></label>` : ""}
      <label class="r98-check"><input name="confirm" type="checkbox" required>确认按所选配置运行完整测试</label>
      <button type="submit" class="r98-primary" ${canEnqueue ? "" : "disabled"}>加入执行队列</button></form>`
    : `<p class="r98-empty">${r.profiles?.enabled === false ? "高级能力未启用" : r.jobsState === "loading" ? "正在读取执行配置…" : "暂无可用测试配置"}</p>`}
    ${r.enqueueReceipt ? `<p role="status">入队回执 <button type="button" class="prnd-link" data-action="rnd98-job" data-id="${e(r.enqueueReceipt.id)}">${e(r.enqueueReceipt.id)}</button> · 等待执行结果</p>` : ""}
    <div class="r98-actions" aria-label="已有测试能力">${[["advanced-jobs", "执行、取消与核对"], ["test-run", "执行报告"], ["advanced-evidence", "质量门禁"], ["advanced-effects", "禅道回写"]].map(([tab, title]) =>
      `<button type="button" class="r98-btn" data-action="wb-tab" data-tab="${tab}" data-rnd98-open="true">${title}</button>`).join("")}</div>
    </section>
    <details class="prnd-future"><summary>更多测试能力 · 暂未开放</summary>
    ${unavailable("影响分析选测", "暂不支持按改动选测，当前会运行完整测试配置。", ["只跑选中", "动态并行"])}
    <section class="r98-card"><h2>AI 测试 Agent</h2><div class="prnd-agent">${["Planner", "Generator", "Healer"].map(role =>
      `<div><h3>${role}</h3></div>`).join("")}</div>
      <p class="prnd-boundary">暂不支持自动生成测试计划、脚本或修复建议。现有测试仍可按配置执行。</p>
      <div class="r98-actions"><button type="button" class="r98-btn" disabled>生成计划</button><button type="button" class="r98-btn" disabled>生成脚本</button><button type="button" class="r98-btn" disabled>批准修复</button></div></section>
    ${unavailable("Flaky 自动隔离队列", "暂不支持自动识别和隔离不稳定用例，现有测试检查保持不变。", ["一键隔离", "解除隔离"])}
    <section class="r98-card"><h2>失败归因分组</h2><p class="prnd-boundary">可查看当前报告的失败分类，暂不支持自动分析原因或批量派发修复。
    </p>
      ${rndStats([["断言失败", job?.result ? jobResults(job).filter(row => row.assertion && row.result === "fail").length : null],
        ["执行异常", job?.result ? groups.counts.error || 0 : null], ["超时", job?.result ? groups.counts.timeout || 0 : null]])}
      <button type="button" class="r98-btn" disabled>派 Agent 修复本组</button></section>
    <div class="prnd-grid">${unavailable("视觉回归", "暂不支持截图差异对比和更新视觉基线。", ["接受并更新基线", "拒绝（判回归）"])}
      ${unavailable("条件重试策略", "暂不支持在此修改重试次数，当前按所选测试配置执行。", ["保存策略"])}</div></details></div>`;
}
