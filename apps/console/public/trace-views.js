import { escapeHtml as e, formatDuration } from "./model.js";
import { icon } from "./icons.js";
import { durationMs as taskDurationMs, getTaskDisplayStatus } from "./task-model.js";
import { uiButton, uiEmpty, uiSearch, uiSelect, uiStatus } from "./ui.js";
import { metricPlot, observationSpans, stageLabels } from "./workbench-model.js";

const tabs = [
  ["waterfall", "瀑布"],
  ["events", "执行事件"],
  ["raw", "原始数据"],
];
const runLimit = 20;
const eventLimit = 100;
const timeOfDay = new Intl.DateTimeFormat("zh-CN", {
  timeZone: "Asia/Shanghai", hour: "2-digit", minute: "2-digit", hour12: false,
});
const states = {
  completed: { label: "已完成", tone: "success" },
  failed: { label: "失败", tone: "error" },
  running: { label: "运行中", tone: "info" },
  pending: { label: "等待中", tone: "neutral" },
  review: { label: "待审批", tone: "warning" },
  cancelled: { label: "已取消", tone: "neutral" },
  skipped: { label: "已跳过", tone: "neutral" },
  start: { label: "开始", tone: "info" },
  returned: { label: "已返回", tone: "neutral" },
  observed: { label: "已观测", tone: "neutral" },
  success: { label: "成功", tone: "success" },
  error: { label: "异常", tone: "error" },
  warning: { label: "警告", tone: "warning" },
};
const statusOf = (state) =>
  Object.hasOwn(states, state) ? states[state] : { label: "未知", tone: "neutral" };
const spanName = (span) =>
  Object.hasOwn(stageLabels, span.stage) ? stageLabels[span.stage] : span.stage || "未命名阶段";
const durationLabel = (ms) => (ms == null ? "未采集" : formatDuration(ms));
const formatSpanTime = (ms) => (ms < 1000 || ms % 1000 === 0 ? formatDuration(ms) : `${ms / 1000}s`);
const jsonBlock = (value, id, label, open = false) =>
  `<details class="trace-json"${open ? " open" : ""}><summary>${e(label)}</summary><pre id="${e(id)}" data-trace-scroll tabindex="0"><code>${e(JSON.stringify(value, null, 2))}</code></pre></details>`;
const ANOMALY = new Set(["error", "warning", "failed"]);
const formatMs = (v) => `${v.toLocaleString("zh-CN")} ms`;
const formatMib = (v) => `${Math.round(v / 1048576)} MiB`;
/**
 * Attempt-scoped resource curve. Only real worker-resource samples of the
 * selected attempt are drawn; a metric with no finite sample is omitted
 * rather than drawn as zero, and a lone sample renders as a point.
 */
function renderResourceChart(title, samples, format) {
  if (!samples.length) return "";
  // A lone sample has no time span to scale, so it renders as a single point.
  const single = samples.length === 1;
  const plot = single ? null : metricPlot(samples, samples[0][0], samples.at(-1)[0], 240, 48);
  if (!single && !plot) return "";
  const coords = single ? [[120, 24]] : plot.segments.flat();
  const marks = single
    ? `<circle class="trace-resource-dot" cx="120" cy="24" r="3"/>`
    : plot.segments
        .map((seg) =>
          seg.length === 1
            ? `<circle class="trace-resource-dot" cx="${seg[0][0].toFixed(1)}" cy="${seg[0][1].toFixed(1)}" r="3"/>`
            : `<polyline class="trace-resource-line" points="${seg.map(([x, y]) => `${x.toFixed(1)},${y.toFixed(1)}`).join(" ")}"/>`,
        )
        .join("");
  const points = samples
    .map((sample, index) => {
      const [x, y] = coords[index] ?? [];
      if (x == null) return "";
      return `<circle class="trace-resource-point" cx="${x.toFixed(1)}" cy="${y.toFixed(1)}" r="8"><title>${e(`${formatDuration(sample[0])} · ${format(sample[1])}`)}</title></circle>`;
    })
    .join("");
  const rows = samples
    .map(([t, v]) => `<tr><td>${e(formatDuration(t))}</td><td class="mono">${e(format(v))}</td></tr>`)
    .join("");
  return `<figure class="trace-resource-chart"><figcaption><span>${e(title)}</span><span>${samples.length} 个采样点</span></figcaption><svg viewBox="0 0 240 48" role="img" aria-label="${e(`${title}，${samples.length} 个采样点`)}"><line class="trace-resource-axis" x1="0" y1="45" x2="240" y2="45"/>${marks}${points}</svg><details class="trace-resource-table"><summary>采样表</summary><table><tbody>${rows}</tbody></table></details></figure>`;
}

const runStatusKey = (item) => {
  const s = getTaskDisplayStatus(item);
  if (s === "review") return "review";
  if (s === "running") return "running";
  if (s === "failed") return "failed";
  if (s === "completed") return "completed";
  return "other";
};
const runMatches = (item, query, status) => {
  const matchesQuery = !query || [item.title, item.task.id, item.task.payload?.repo, item.task.payload?.branch]
    .map((v) => String(v ?? "")).join(" ").toLowerCase().includes(query.toLowerCase());
  return matchesQuery && (status === "all" || runStatusKey(item) === status);
};

function renderRun(item, selected) {
  const { id, metadata } = item.task;
  const timestamp = Date.parse(metadata?.createdAt);
  const time = Number.isFinite(timestamp)
    ? `<time datetime="${e(metadata.createdAt)}" title="北京时间">${timeOfDay.format(timestamp)}</time>`
    : "<span>时间未提供</span>";
  return `<button type="button" class="trace-run" id="trace-run-${e(id)}" data-action="trace-select" data-id="${e(id)}" aria-pressed="${selected}">
    <strong class="trace-run-title" title="${e(item.title)}">${e(item.title)}</strong>
    <span class="trace-run-meta"><code title="${e(id)}">${e(id.slice(0, 8))}</code>${uiStatus(statusOf(getTaskDisplayStatus(item)))}</span>
    <span class="trace-run-meta">${time}<span>${durationLabel(taskDurationMs(item))}</span></span>
  </button>`;
}

function renderTicks(total) {
  const fractions = total > 0 ? [0, 0.25, 0.5, 0.75, 1] : [0];
  return `<span class="trace-ticks">${fractions
    .map((f) => `<span style="--trace-start: ${f * 100}%">${formatDuration(total * f)}</span>`)
    .join("")}</span>`;
}

function renderSpan(span, total, taskId, selected) {
  const label = spanName(span);
  const { label: status } = statusOf(span.state);
  const position = total > 0 ? (span.start / total) * 100 : 0;
  const width = total > 0 ? (span.duration / total) * 100 : 0;
  const duration = span.durationSource === "reported"
    ? formatSpanTime(span.reportedDurationMs)
    : span.durationSource === "gap"
      ? formatSpanTime(span.gapMs)
      : "未采集";
  const kind = span.durationSource === "reported" ? "自报" : span.durationSource === "gap" ? "间隔" : "—";
  return `<button type="button" class="trace-span trace-tone-${statusOf(span.state).tone}" id="trace-span-${e(taskId)}-${e(span.id)}" data-action="trace-span" data-id="${e(span.id)}" aria-pressed="${selected}" title="${e(`${label} · ${status} · 偏移 ${formatSpanTime(span.start)} · ${kind} ${duration}`)}">
    <span class="trace-span-name"><i class="trace-status-dot" aria-hidden="true"></i><span>${e(label)}</span><small>${status}</small></span>
    <span class="trace-track" aria-hidden="true"><span class="trace-mark${span.durationSource === "none" ? " trace-mark-point" : ""}" style="--trace-start: ${position}%; --trace-width: ${Math.max(0, width)}%"></span></span>
    <span class="trace-elapsed"><b>${duration}</b><small>${kind}</small></span>
  </button>`;
}

function renderWaterfall(spans, total, taskId, selected, state) {
  if (!spans.length) return uiEmpty({ title: "该任务没有采集到阶段观测" });
  const query = state.traceSpanQuery ?? "";
  const onlyAnomaly = state.traceOnlyAnomaly === true;
  const visible = spans.filter((span) => {
      const haystack = `${spanName(span)} ${span.stage} ${span.state} ${span.workerId ?? ""} ${span.attempt ?? ""}`.toLowerCase();
    return (!query || haystack.includes(query.toLowerCase())) && (!onlyAnomaly || ANOMALY.has(span.state));
  });
  const groups = [];
  for (const span of visible) {
    const key = span.attempt ?? "";
    let group = groups.find((g) => g.key === key);
    if (!group) groups.push((group = { key, workerId: span.workerId, spans: [] }));
    group.spans.push(span);
  }
  return `<div class="trace-waterfall" data-trace-scroll tabindex="0" aria-label="阶段观测时间轴" role="group">
    <div class="trace-axis"><span>Span / 阶段（按 attempt 分组）</span>${renderTicks(total)}<span class="trace-elapsed">时长 / 口径</span></div>
    ${groups.map((group) => {
      const collapsed = state.traceCollapsed?.[group.key] === true;
      return `<div class="trace-group">
        <button type="button" class="trace-group-head" data-action="trace-group" data-id="${e(group.key)}" aria-expanded="${!collapsed}">
          ${icon(collapsed ? "ChevronRight" : "ChevronDown", 13)}
          <strong>${group.key ? `attempt ${e(group.key.slice(0, 8))}` : "默认 attempt"}</strong>
          <small>${e(group.workerId || "worker 未知")} · ${group.spans.length} 条</small>
        </button>
        ${collapsed ? "" : group.spans.map((span) => renderSpan(span, total, taskId, selected === span)).join("")}
      </div>`;
    }).join("") || uiEmpty({ title: "没有匹配的 Span" })}
  </div>`;
}

function renderInspector(span, taskId, spans = []) {
  const name = e(spanName(span));
  const attempt = span.attempt ?? null;
  const sameAttempt = spans.filter((other) => (other.attempt ?? null) === attempt);
  const usageCalls = sameAttempt.filter(
    (other) => other.usage && typeof other.usage === "object",
  );
  const usageKeys = ["input", "output", "cached", "total"].filter((key) =>
    usageCalls.some((other) => other.usage[key] != null),
  );
  const usage = usageCalls.length
    ? Object.fromEntries(
        usageKeys.map((key) => [
          key,
          usageCalls.reduce(
            (sum, other) =>
              sum + (Number.isFinite(other.usage[key]) ? other.usage[key] : 0),
            0,
          ),
        ]),
      )
    : null;
  const resourceSamples = sameAttempt.filter(
    (other) => other.stage === "worker-resource" && other.resource && typeof other.resource === "object",
  );
  const series = (key) =>
    resourceSamples
      .map((other) => [other.start, other.resource[key]])
      .filter(([t, v]) => Number.isFinite(t) && Number.isFinite(v))
      .sort((a, b) => a[0] - b[0]);
  const rss = series("rssBytes");
  const cpu = series("cpuMs");
  const fields = [
    ["状态", uiStatus(statusOf(span.state))],
    ["Worker", span.workerId ? e(span.workerId) : "未提供"],
    ["Attempt", span.attempt ? e(span.attempt) : "未提供"],
    ["Sequence", span.sequence == null ? "未提供" : String(span.sequence)],
    ["观测时刻", e(new Date(span.at).toLocaleString("zh-CN", { timeZone: "Asia/Shanghai", hour12: false }))],
    ["起始偏移", formatSpanTime(span.start)],
    ["自报耗时", span.reportedDurationMs == null ? "未采集" : formatSpanTime(span.reportedDurationMs)],
    ["观测间隔", span.gapMs == null ? "未采集" : formatSpanTime(span.gapMs)],
  ];
  return `<aside class="trace-inspector" aria-labelledby="trace-inspector-heading">
    <header><div><h2 id="trace-inspector-heading">${name}</h2><small>${e(span.stage)}</small></div>
      <button type="button" class="ui-icon-button icon-button" data-action="trace-span" data-id="${e(span.id)}" aria-label="关闭 Span 详情">${icon("X", 15)}</button></header>
    <div class="trace-inspect-body">
      <dl class="trace-props">${fields.map(([k, v]) => `<div><dt>${k}</dt><dd>${v}</dd></div>`).join("")}</dl>
      ${usage ? `<section><h3>模型用量（本次尝试 ${usageCalls.length} 次调用累计）</h3><dl class="trace-props">${[
        ["输入", usage.input], ["输出", usage.output], ["缓存", usage.cached], ["合计", usage.total],
      ].filter(([, v]) => v != null).map(([k, v]) => `<div><dt>${k} Token</dt><dd class="mono">${e(String(v))}</dd></div>`).join("")}</dl></section>` : ""}
      ${rss.length || cpu.length ? `<section><h3>Worker 资源（本次尝试）</h3>${renderResourceChart("RSS 内存", rss, formatMib)}${renderResourceChart("CPU 累计时间", cpu, formatMs)}</section>` : ""}
      ${jsonBlock(span.event, `trace-inspector-json-${taskId}-${span.id}`, "原始事件 JSON")}
    </div>
  </aside>`;
}

function renderEvents(trace = []) {
  if (!trace.length) return uiEmpty({ title: "暂无执行事件" });
  return `<table class="ui-table trace-events" aria-label="执行事件">
    <thead><tr><th scope="col">步骤</th><th scope="col">状态</th><th scope="col">耗时</th></tr></thead>
    <tbody>${trace.map((step) => `<tr><td>${e(step.title)}</td><td>${uiStatus(statusOf(step.status))}</td><td class="mono">${durationLabel(step.durationMs)}</td></tr>`).join("")}</tbody>
  </table>`;
}

function durableObservation(trace, taskId) {
  if (trace?.durable !== true || !Array.isArray(trace.items)) return null;
  const events = trace.items
    .filter((event) => event?.source === "worker" && event.task === taskId)
    .map(({ agent, attempt, sequence, phase, stage, state, observedAt, durationMs, usage, resource }) =>
      ({ workerId: agent, attempt, sequence, phase, stage, state, observedAt, durationMs, usage, resource }));
  return { events, completeness: "partial", durable: true, hasMore: trace.hasMore === true };
}

function renderRaw(item, mode, observation) {
  const events = observation?.events ?? [];
  const source = observation?.durable ? "来自持久 Trace" : mode === "demo" ? "来自演示快照" : "来自服务端快照";
  const raw = { id: item.task.id, status: item.status ?? null, observation: { events: events.slice(0, eventLimit) } };
  return `<div class="trace-raw"><p>${source} · ${events.length > eventLimit ? `显示前 ${eventLimit} / ${events.length} 条观测事件` : `${events.length} 条观测事件`}</p>${jsonBlock(raw, `trace-raw-json-${item.task.id}`, "任务快照 JSON", true)}</div>`;
}

export function renderTracePage(state) {
  const tasks = state.snapshot?.tasks ?? [];
  const selected = tasks.find(({ task }) => task.id === state.traceSelected);
  const item = selected ?? tasks[0];
  const runs = tasks.slice(0, runLimit);
  if (selected && !runs.includes(selected)) runs[runLimit - 1] = selected;
  const query = state.traceQuery ?? "";
  const status = ["all", "running", "failed", "completed", "review", "other"].includes(state.traceStatus) ? state.traceStatus : "all";
  const filteredRuns = runs.filter((run) => runMatches(run, query, status));
  const rail = `<aside class="trace-rail" aria-labelledby="trace-runs-heading">
    <header><h2 id="trace-runs-heading">运行记录</h2><span>${filteredRuns.length} / ${runs.length}</span></header>
    <div class="trace-rail-tools">${uiSearch({ id: "trace-run-search", value: query, label: "搜索运行", placeholder: "搜索运行" })}${uiSelect({ id: "trace-run-status", label: "运行状态", value: status, options: [
      { value: "all", label: "全部" }, { value: "running", label: "运行中" }, { value: "failed", label: "失败" },
      { value: "completed", label: "完成" }, { value: "review", label: "待审批" }, { value: "other", label: "其他" },
    ] })}</div>
    <div id="trace-runs" data-trace-scroll>${filteredRuns.map((run) => renderRun(run, run === item)).join("") || uiEmpty({ title: "没有匹配的运行记录" })}</div>
  </aside>`;
  if (!item)
    return `<section class="trace-page" aria-labelledby="trace-title">
      <header class="trace-header"><h1 id="trace-title">全链路</h1></header>
      <div class="trace-layout">${rail}${uiEmpty({ title: "暂无运行记录" })}</div>
    </section>`;

  const tab = tabs.some(([id]) => id === state.traceTab) ? state.traceTab : "waterfall";
  const workbench = state.workbench;
  const history = workbench?.tab === "trace" && workbench.traceTaskId === item.task.id ? workbench : null;
  const observation = item.observation?.events?.length
    ? item.observation
    : durableObservation(history?.data, item.task.id) ?? item.observation;
  const { spans, total, groups } = observationSpans({ observation });
  const selectedSpan = tab === "waterfall" ? spans.find(({ id }) => id === state.traceSpan) : null;
  const commit = item.task.payload?.context?.commitSha;
  const sha = typeof commit === "string" && commit ? commit.slice(0, 12) : "未提供";
  const dropped = observation?.dropped ?? 0;
  const coverage = observation?.completeness ?? "partial";
  const spanCount = spans.length;
  let body;
  if (tab === "events") body = renderEvents(item.trace);
  else if (!spans.length && history?.loading) body = uiEmpty({ title: "正在读取持久观测" });
  else if (!spans.length && history?.error) body = uiEmpty({ title: "无法读取持久观测", description: history.error, action: uiButton({ label: "重新读取", action: "refresh" }) });
  else if (tab === "raw") body = renderRaw(item, state.mode, observation);
  else body = renderWaterfall(spans, total, item.task.id, selectedSpan, state);

  return `<section class="trace-page" aria-labelledby="trace-title">
    <header class="trace-header">
      <div class="trace-heading"><button type="button" class="ui-icon-button icon-button" data-action="navigate" data-view="tasks" aria-label="返回任务列表">${icon("ArrowLeft", 15)}</button>
        <div><h1 id="trace-title">${e(item.title)}</h1><code class="trace-task-id">${e(item.task.id)}</code></div>
        <button type="button" class="ui-button" data-action="copy-trace-id" data-id="${e(item.task.id)}">${icon("Copy", 13)}复制 ID</button></div>
      <div class="trace-summary">
        ${uiStatus(statusOf(getTaskDisplayStatus(item)))}
        <span>任务耗时 <b class="mono">${durationLabel(taskDurationMs(item))}</b></span>
        <span>观测区间 <b class="mono">${spans.length ? formatSpanTime(total) : "未采集"}</b></span>
        <span>Span <b>${spanCount}</b></span>
        <span>事件 <b>${observation?.events?.length ?? 0}</b>${dropped ? ` <em class="trace-dropped">已丢弃 ${dropped}</em>` : ""}</span>
        <span>采集 <b>${observation?.durable && spans.length ? "持久记录 · " : ""}${coverage === "partial" ? "部分采集" : "已采集"}</b></span>
        ${observation?.hasMore ? "<span>当前显示首批持久事件</span>" : ""}
        <span>基线提交 <b class="mono">${e(sha)}</b></span>
      </div>
    </header>
    <div class="trace-layout${selectedSpan ? " trace-layout-inspecting" : ""}">
      ${rail}
      <div class="trace-main">
        <div class="trace-tabs" role="group" aria-label="全链路视图">${tabs.map(([id, label]) => `<button type="button" class="ui-tab" id="trace-tab-${id}" data-action="trace-tab" data-tab="${id}" aria-pressed="${tab === id}">${label}</button>`).join("")}</div>
        ${tab === "waterfall" && spans.length ? `<div class="trace-toolbar">${uiSearch({ id: "trace-span-search", value: state.traceSpanQuery ?? "", label: "搜索 Span", placeholder: "搜索 Span / 阶段 / 状态" })}<button type="button" class="ui-button ${state.traceOnlyAnomaly ? "is-active" : ""}" data-action="trace-anomaly" aria-pressed="${state.traceOnlyAnomaly === true}">${icon("TriangleAlert", 13)}仅异常</button>${uiButton({ label: "重置", action: "trace-reset", variant: "ghost" })}<span class="trace-window">${groups.length} 个 attempt · ${spans.length} 条观测</span></div>` : ""}
        <div class="trace-body">${body}</div>
        ${tab === "waterfall" && spans.length ? `<footer class="trace-foot"><span>条宽为 Worker 自报耗时；缺失时用同 attempt 内相邻观测间隔，并标注「间隔」。</span><span>时间为 Hub 接收时刻，非因果顺序 · 完整性 ${coverage}</span></footer>` : ""}
      </div>
      ${selectedSpan ? renderInspector(selectedSpan, item.task.id, spans) : ""}
    </div>
  </section>`;
}
