import { projectTasks } from "./task-model.js";
import { reportedTaskCost } from "./workspace97-model.js";
import { head, note, options, props, uiSelect } from "./workbench-view-kit.js";

const tokenFields = [["输入", "input"], ["输出", "output"], ["缓存", "cached"], ["合计", "total"]];
const measured = value => Number.isSafeInteger(value) && value >= 0;
const iso = ms => new Date(ms).toISOString().replace("T", " ").replace(/\.\d{3}Z$/, " UTC");

function reported(values, average = false) {
  if (!values.length) return "未采集";
  const sum = values.reduce((total, value) => total + value, 0);
  const value = average ? `${Number((sum / values.length).toFixed(2))} ms` : sum;
  return `${value}（${values.length} 条上报）`;
}

export function renderWorkerUsage(snapshot, selected = "all") {
  const tasks = projectTasks(snapshot);
  const end = Date.parse(snapshot.generatedAt);
  const days = Number.isFinite(end) ? selected : "all";
  const start = days === "all" ? -Infinity : end - Number(days) * 86400000;
  const rows = tasks.flatMap(task => task.observation?.events || []).filter(event => {
    if (!event || !["model", "model-usage"].includes(event.stage)) return false;
    const at = Date.parse(event.observedAt);
    return Number.isFinite(at) && at >= start && (days === "all" || at <= end);
  });
  const calls = rows.filter(event => event.stage === "model");
  const durations = calls.filter(event => ["returned", "error"].includes(event.state))
    .map(event => event.durationMs).filter(measured);
  const usage = rows.filter(event => event.stage === "model-usage" && event.state === "observed" &&
    tokenFields.some(([, key]) => measured(event.usage?.[key])));

  const times = rows.map(event => Date.parse(event.observedAt));
  const window = days === "all" ? "当前快照全部可见观测" : `${iso(start)} 至 ${iso(end)}`;
  const observed = times.length ? `${iso(Math.min(...times))} 至 ${iso(Math.max(...times))}` : "未采集";
  const select = Number.isFinite(end) ? uiSelect({ id: "worker-usage-range", label: "Worker 样本范围",
    options: options([["all", "当前快照全部"], ["1", "最近 24 小时"], ["7", "最近 7 天"]]), value: days }) : "";
  const starts = calls.filter(event => event.state === "start").length;
  return '<section class="ui-card wb-reading" aria-label="Worker 模型观测">' + head("Worker 模型观测", select) +
    note(`当前项目任务快照 · 部分采集 · ${window}。观测时间 ${observed}。`) +
    props([["调用开始事件", starts || "未采集"], ["用量样本", usage.length], ["耗时样本", durations.length],
      ...tokenFields.map(([label, key]) => [label + " Token", reported(usage.map(event => event.usage[key]).filter(measured))]),
      ["平均模型延迟", reported(durations, true)], ["Worker 调用费用", "未采集"]]) +
    note("Token 按字段累计。平均延迟取 Worker 上报的模型返回及错误耗时。调用观测未提供计费字段。") +
    props([["快照任务费用", reportedTaskCost(tasks)]]) +
    note("费用来源为当前项目全部可见任务的上报值，单位沿用原值，独立于 Worker 样本时间窗。") + "</section>";
}
