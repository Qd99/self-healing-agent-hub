import { projectTasks } from "./task-model.js";
import { reportedTaskCost } from "./workspace97-model.js";
import { head, note, options, props, uiSelect } from "./workbench-view-kit.js";

const tokenFields = [["合计", "total"], ["输入", "input"], ["输出", "output"], ["缓存", "cached"]];
const measured = value => Number.isSafeInteger(value) && value >= 0;
const dayMs = 86_400_000;
const timestamp = value => typeof value === "string" ? Date.parse(value) : NaN;
const iso = ms => new Date(ms).toISOString().replace("T", " ").replace(/\.\d{3}Z$/, " UTC");

function reported(values, average = false) {
  if (!values.length) return "未采集";
  const sum = values.reduce((total, value) => total + value, 0);
  const value = average ? `${Number((sum / values.length).toFixed(2))} ms` : sum;
  return `${value}（${values.length} 条上报）`;
}

function workerEvents({ observation }) {
  if (observation?.source != null && observation.source !== "worker-observation") return [];
  return Array.isArray(observation?.events) ? observation.events : [];
}

function latencyPair(sorted) {
  if (!sorted.length) return "未采集";
  const rank = percent => sorted[Math.ceil(sorted.length * percent / 100) - 1];
  return `${rank(50)} ms / ${rank(95)} ms`;
}

export function renderWorkerUsage(snapshot, selected = "all") {
  const tasks = projectTasks(snapshot);
  const end = timestamp(snapshot.generatedAt);
  const days = Number.isFinite(end) ? selected : "all";
  const start = days === "all" ? -Infinity : end - Number(days) * dayMs;
  const rows = tasks.flatMap(workerEvents).filter(event => {
    if (!event || !["model", "model-usage"].includes(event.stage)) return false;
    const at = timestamp(event.observedAt);
    return Number.isFinite(at) && at >= start && (!Number.isFinite(end) || at <= end);
  });
  const calls = rows.filter(event => event.stage === "model");
  const terminals = calls.filter(event => event.state === "returned" || event.state === "error");
  const errors = terminals.filter(event => event.state === "error").length;
  // Match normalizeObservation's inclusive one-day limit for durationMs.
  const durations = terminals.map(event => event.durationMs)
    .filter(ms => measured(ms) && ms <= dayMs).sort((a, b) => a - b);
  const usage = rows.filter(event => event.stage === "model-usage" && event.state === "observed" &&
    tokenFields.some(([, key]) => measured(event.usage?.[key])));
  const [totalTokens, ...tokenDetails] = tokenFields.map(([label, key]) =>
    [label + " Token", reported(usage.map(event => event.usage[key]).filter(measured))]);

  const times = rows.map(event => Date.parse(event.observedAt));
  const window = days === "all" ? "当前快照全部可见观测" : `${iso(start)} 至 ${iso(end)}`;
  const observed = times.length ? `${iso(Math.min(...times))} 至 ${iso(Math.max(...times))}` : "未采集";
  const select = Number.isFinite(end) ? uiSelect({ id: "worker-usage-range", label: "Worker 样本范围",
    options: options([["all", "当前快照全部"], ["1", "最近 24 小时"], ["7", "最近 7 天"]]), value: days }) : "";
  const starts = calls.filter(event => event.state === "start").length;
  const errorRate = terminals.length ? `${Number((errors * 100 / terminals.length).toFixed(2))}%` : "未采集";
  return '<section class="wm-worker" aria-label="Worker 模型观测">' + head("Worker 模型观测", select) +
    note(`当前项目任务快照 · 部分采集 · ${window}。观测时间 ${observed}。`) +
    '<div class="wm-worker-stats">' +
    props([["调用开始事件", starts || "未采集"], ["全部终态事件", terminals.length]]) +
    props([totalTokens, ["用量样本", usage.length]]) +
    props([["延迟 P50 / P95", latencyPair(durations)], ["有效耗时 / 全部终态", `${durations.length}/${terminals.length}`]]) +
    props([["终态错误率", errorRate], ["错误事件", errors]]) +
    props([["供应商账单", "未采集"], ["Worker 调用费用", "未采集"]]) +
    '</div><div class="wm-worker-details"><section class="ui-card wb-reading">' +
    head("模型延迟") +
    props([["平均模型延迟", reported(durations, true)], ["耗时样本", durations.length]]) +
    note("终态含模型返回和错误事件。平均值和分位数只计有效耗时，含 0 ms。按耗时升序排列，取有效样本数乘以 50% 或 95% 后向上取整的位次。") +
    '</section><section class="ui-card wb-reading">' +
    head("Token 与任务费用") +
    props([...tokenDetails, ["快照任务费用", reportedTaskCost(tasks)]]) +
    note("Token 按字段累计。任务费用按当前项目全部可见任务的上报值汇总，沿用原单位，不随样本范围变化，不代表供应商账单。") +
    "</section></div></section>";
}
