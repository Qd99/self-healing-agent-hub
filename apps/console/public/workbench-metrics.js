import {
  e,
  uiSelect,
  button,
  note,
  empty,
  head,
  props,
  table,
  search,
  pager,
  status,
  options,
  time,
  section,
  uiStatus,
} from "./workbench-view-kit.js";
import { uiMetric } from "./ui.js";
import { localPage, matchingText, metricPlot } from "./workbench-model.js";

const containers = {
  cpu: ["容器 CPU", "各容器最近 5 分钟的 CPU 使用速率之和，单位为核。"],
  memory: ["容器内存", "容器工作集内存合计，1 MiB = 1,048,576 字节。"],
  restarts: [
    "容器重启累计",
    "当前容器的累计重启次数之和。容器更替可能使总数下降，不能当作区间增量。",
  ],
};

const service = {
  p95Ms: ["P95 请求耗时", "ms", "每次取样统计最近最多 1,000 次请求的 P95。"],
  rssBytes: ["Hub RSS", "bytes", "Hub 进程的常驻内存。"],
  requests: ["累计请求", "count", "本进程累计处理的管理接口请求数。"],
  serverErrors: ["累计服务端错误", "count", "本进程累计返回的 HTTP 5xx 次数。"],
  cpuMs: ["CPU 累计耗时", "ms", "Hub 进程累计消耗的 CPU 时间，单位为毫秒。"],
};
const units = { cores: "核", bytes: "MiB", count: "次", ms: "ms" };
const decimal = new Intl.NumberFormat("zh-CN", { maximumSignificantDigits: 6 });
const integer = new Intl.NumberFormat("zh-CN");

function fmt(value, unit) {
  if (!Number.isFinite(value)) return "—";
  const n = unit === "bytes" ? value / 1048576 : value;
  return (
    (Number.isInteger(n) ? integer : decimal).format(n) + " " + units[unit]
  );
}

function select(id, label, value, choices) {
  return uiSelect({
    id,
    label,
    value,
    options: options(choices),
    showLabel: true,
    disabled: !choices.length,
  });
}

const choices = (metrics) =>
  Object.entries(metrics).map(([id, [name]]) => [id, name]);
const tools = (html) => '<div class="wb-tools">' + html + "</div>";

function chart(plot, start, end, unit, selected, label) {
  const lines = plot.segments
    .map((segment) => {
      if (segment.length === 1) {
        const [[x, y]] = segment;
        return `<circle cx="${x}" cy="${y}" r="3" fill="var(--blue)"/>`;
      }
      return `<polyline points="${segment.map((pair) => pair.join(",")).join(" ")}" fill="none" stroke="var(--blue)" stroke-width="2" vector-effect="non-scaling-stroke"/>`;
    })
    .join("");
  const x = ((selected[0] - start) / (end - start)) * 700;
  const mark = plot.segments.flat().find(([px]) => px === x);
  const marker = mark
    ? `<circle cx="${x}" cy="${mark[1]}" r="4" fill="var(--blue)" stroke="var(--surface)" stroke-width="1.5"/>`
    : "";
  const grid = [10, 90, 170]
    .map(
      (y) => `<line x1="0" y1="${y}" x2="700" y2="${y}" stroke="var(--line)"/>`,
    )
    .join("");
  return `<figure class="wm-plot">
    <figcaption><strong>${e(label)} · 采样趋势</strong><span>北京时间</span></figcaption>
    <div class="wm-graph">
      <div class="wm-scale"><span>${plot.max === plot.min ? "" : fmt(plot.max, unit)}</span><span>${fmt(plot.min, unit)}</span></div>
      <svg class="wb-metric-chart" role="img" aria-label="${e(label)}实际采样趋势" viewBox="-5 0 710 180" preserveAspectRatio="none">
        ${grid}${lines}<line x1="${x}" x2="${x}" y1="5" y2="175" stroke="var(--muted)" stroke-dasharray="4 4"/>${marker}
      </svg>
      <div class="wm-axis"><span>${time(start)}</span><span>${time(end)}</span></div>
    </div>
  </figure>`;
}

function trend({ points, start, end, unit, label, index, step }) {
  const valid = points.filter(([, value]) => Number.isFinite(value));
  const latest = valid.at(-1);
  if (!latest)
    return empty(
      "暂无有效采样",
      "此范围内没有可用数值，无法计算峰值或绘制趋势。",
    );
  const selected = points[index] ?? latest;
  const peak = valid.reduce((best, point) =>
    point[1] >= best[1] ? point : best,
  );
  const missing = points.length - valid.length;
  const summary = [
    ["最新有效值", latest],
    ["峰值", peak],
  ]
    .map(([title, [at, value]]) =>
      uiMetric({ label: title, value: fmt(value, unit), detail: time(at) }),
    )
    .join("");
  const tail =
    latest !== points.at(-1)
      ? " · 末点缺失"
      : latest[0] < end
        ? " · 区间末尾无采样"
        : "";
  const stats = uiMetric({
    label: "有效采样",
    value: valid.length + " / " + points.length,
    detail: "返回点中缺失 " + missing + " 个" + tail,
  });

  // Prometheus can omit a step entirely. Break the line without adding a sample to the selector.
  const path = [];
  for (const point of points) {
    if (step && point[0] - path.at(-1)?.[0] > step) path.push([point[0], null]);
    path.push(point);
  }
  const plot = metricPlot(path, start, end);
  const graphic = plot
    ? chart(plot, start, end, unit, selected, label)
    : note("仅有一个采样时间，无法比较趋势。");
  const value = Number.isFinite(selected[1]) ? fmt(selected[1], unit) : "缺失";
  return `<div class="wm-stats">${summary}${stats}</div>${graphic}
    <div class="wm-selection">所选采样 · ${time(selected[0])}（北京时间） · <strong>${value}</strong>
      <span>最小值 ${fmt(plot?.min ?? latest[1], unit)}</span></div>`;
}

function containerPanel(w, namespace, message) {
  const [label, description] = containers[w.metric];
  const controls = tools(
    namespace +
      select("wb-metric", "指标", w.metric, choices(containers)) +
      select("wb-range", "时间范围", w.range, [
        ["15m", "15 分钟"],
        ["1h", "1 小时"],
        ["6h", "6 小时"],
      ]),
  );
  const d = w.data;
  let content = message;
  if (!message) {
    // The connector uses at most 240 intervals, with a minimum step of 15 seconds.
    const step = Math.max(15, Math.ceil((d.end - d.start) / 240000)) * 1000;
    const index =
      w.sampleIndex ??
      d.points.findLastIndex(([, value]) => Number.isFinite(value));
    content =
      (d.partial ? note("上游报告查询警告，结果可能不完整。") : "") +
      trend({ ...d, label, index, step }) +
      (index >= 0
        ? tools(
            select(
              "wb-sample",
              "选择采样点",
              String(index),
              d.points.map(([at, value], i) => [
                String(i),
                time(at) +
                  " · " +
                  (value === null ? "缺失" : fmt(value, d.unit)),
              ]),
            ),
          )
        : "") +
      (d.query
        ? `<details class="wb-section"><summary>查询表达式</summary><code>${e(d.query)}</code></details>`
        : "");
  }
  return (
    head("Grafana / Prometheus 指标", d ? note(d.namespace) : "") +
    controls +
    note(description) +
    content +
    button("监控接入配置", "navigate", 'data-view="monitoring"')
  );
}

function activeAlerts(w, namespace, message) {
  const header =
    head("Prometheus 当前活动告警") +
    tools(
      namespace +
        search(w) +
        select("wb-alert-status", "告警状态", w.status, [
          ["all", "全部"],
          ["firing", "触发"],
          ["pending", "等待"],
          ["unknown", "未知"],
        ]),
    );
  if (message) return header + message;
  const data = w.data;
  const rows = data.items.filter(
    (x) =>
      (w.status === "all" || x.state === w.status) && matchingText(x, w.query),
  );
  const page = localPage(rows, w.page, 15);
  const scope = note(
    data.namespace +
      " · 仅显示当前命名空间的活动告警。告警消失不代表已恢复。" +
      (data.truncated ? " 仅返回前 200 条。" : "") +
      (data.excluded ? " 已排除其他命名空间或无命名空间的记录。" : ""),
  );
  if (!page.total)
    return (
      header +
      scope +
      empty(
        data.items.length ? "没有匹配的活动告警" : "当前命名空间暂无活动告警",
      )
    );
  return (
    header +
    scope +
    table(
      ["名称", "级别", "状态", "开始时间（北京时间）", "摘要"],
      page.items.map((x) => [
        e(x.name),
        e(x.severity),
        status(x.state),
        time(x.activeAt),
        e(x.summary),
      ]),
    ) +
    pager(page.page, page.page < page.pageCount, "wb-page", page.total)
  );
}

function history(rows) {
  return table(
    ["告警规则", "状态变化", "记录时间（北京时间）"],
    rows.map((x) => [
      e(x.key),
      x.state === "resolved"
        ? uiStatus({ label: "已恢复", tone: "success" })
        : status(x.state === "firing" ? "firing" : "unknown"),
      time(x.at),
    ]),
  );
}

function sampleDetails(row) {
  const { hub, workers, jenkins, queue } = row;
  const details = props([
    ["P95 请求耗时", fmt(hub?.p95Ms, "ms")],
    ["平均耗时", fmt(hub?.meanMs, "ms")],
    ["Hub RSS", fmt(hub?.rssBytes, "bytes")],
    ["CPU 累计耗时", fmt(hub?.cpuMs, "ms")],
    ["累计请求", fmt(hub?.requests, "count")],
    ["累计服务端错误", fmt(hub?.serverErrors, "count")],
    ["排队 / 运行", (queue?.pending ?? "—") + " / " + (queue?.running ?? "—")],
    ["最久排队", fmt(queue?.oldestMs, "ms")],
    ["Jenkins 最后构建", jenkins?.lastBuild?.number],
    [
      "Jenkins 排队",
      jenkins?.inQueue == null ? "未知" : jenkins.inQueue ? "是" : "否",
    ],
  ]);
  const resources =
    Array.isArray(workers) && workers.length
      ? table(
          ["Worker", "RSS", "CPU 累计耗时", "观测时间（北京时间）"],
          workers.map((x) => [
            e(x.agent),
            fmt(x.rssBytes, "bytes"),
            fmt(x.cpuMs, "ms"),
            time(x.at),
          ]),
        )
      : note("本次没有 Worker 采样。");
  return section("采样详情 · " + time(row.at), details + resources);
}

function samples(w, rows, metric) {
  const [label, unit, description] = service[metric];
  const ordered = rows
    .slice()
    .sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
  const points = ordered.map((x) => [Date.parse(x.at), x.hub?.[metric]]);
  const index = ordered.findIndex((x) => x.at === w.advancedSample);
  const selected = ordered[index] ?? ordered.at(-1);
  const graph = trend({
    points,
    start: points[0][0],
    end: points.at(-1)[0],
    label,
    unit,
    index: index < 0 ? points.length - 1 : index,
  });
  return (
    note("仅统计当前页匹配的项目采样，时间为北京时间。" + description) +
    graph +
    table(
      ["采样时间（北京时间）", label, "排队 / 运行", "Worker 采样", "Jenkins"],
      rows.map((x) => [
        button(
          time(x.at),
          "adv-sample",
          `data-id="${e(x.at)}" aria-pressed="${x === selected}"`,
        ),
        fmt(x.hub?.[metric], unit),
        e((x.queue?.pending ?? "—") + " / " + (x.queue?.running ?? "—")),
        Array.isArray(x.workers) ? x.workers.length : "—",
        e(
          (x.jenkins?.state ?? "未知") +
            " · " +
            (x.jenkins?.lastCompleted?.result ?? "—"),
        ),
      ]),
    ) +
    sampleDetails(selected)
  );
}

function projectPanel(w, message) {
  const alerts = w.tab === "advanced-alerts";
  const metric = w.advancedMetric || "p95Ms";
  const title = alerts ? "告警状态历史" : "服务级性能采样";
  const header =
    head(title) +
    (alerts
      ? note(
          "仅记录项目规则的状态变化。上游不可用时不推断恢复，和 Prometheus 活动告警分开统计。",
        )
      : "");
  if (message) return header + message;
  const { items, page, pageCount, total } = w.data;
  const rows = items.filter((x) => matchingText(x, w.query));
  const content = !rows.length
    ? empty(
        items.length
          ? "当前页没有匹配记录"
          : alerts
            ? "当前页暂无告警历史"
            : "当前页暂无服务采样",
      )
    : alerts
      ? history(rows)
      : samples(w, rows, metric);
  return (
    header +
    tools(
      (alerts
        ? ""
        : select("adv-metric", "Hub 指标", metric, choices(service))) +
        search(w),
    ) +
    content +
    pager(page, page < pageCount, "wb-page", total)
  );
}

function readMessage(s, w) {
  if (s.mode === "demo") return empty("开发模式未读取监控数据");
  if (w.loading && !w.data) return empty("正在读取监控数据");
  if (w.error) return empty("监控读取失败", "请核对数据源和读取权限后刷新。");
  if (w.tab.startsWith("advanced-") && w.advancedProfiles?.enabled === false)
    return empty("高级能力未启用");
  if (!w.data) return empty("等待读取监控数据");
  return "";
}

export function renderMetrics(s, w) {
  const message = readMessage(s, w);
  let content;
  if (w.tab === "advanced-samples" || w.tab === "advanced-alerts") {
    content = projectPanel(w, message);
  } else {
    const names = s.snapshot?.monitoring?.namespaces || [];
    const namespace = select(
      "wb-namespace",
      "命名空间",
      w.namespace || names[0],
      names.map((name) => [name, name]),
    );
    content =
      w.tab === "alerts"
        ? activeAlerts(w, namespace, message)
        : containerPanel(w, namespace, message);
  }
  return '<div class="wm-panel">' + content + "</div>";
}
