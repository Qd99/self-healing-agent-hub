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
import { uiButton, uiField, uiMetric } from "./ui.js";
import {
  findingEvents,
  findingGroups,
  repairBlock,
  repairOutcomes,
} from "./monitoring-findings.js";
import { workspaceExecution } from "./workspace-model.js";
import { buildGrafanaUrl } from "./monitoring-model.js";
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
const units = { cores: "核", bytes: "MiB", count: "次", ms: "ms", perSecond: "次/秒", seconds: "秒", ratio: "比值" };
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
  const registered = w.metricTemplates || [];
  const custom = registered.find(q => q.id === w.metric);
  const [label, description] = Object.hasOwn(containers, w.metric) ? containers[w.metric] :
    [custom?.label || w.metric, "服务端按已授权模板和当前命名空间执行查询。"];
  const controls = tools(
    namespace +
      select("wb-metric", "指标", w.metric, [...choices(containers), ...registered.map(q => [q.id, q.label])]) +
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
    controls + button("运行 PromQL", "wb-refresh", "", "default", w.loading) +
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

function findingHistory(row, w) {
  const details = props([
    ["告警指纹", row.fingerprint],
    ["分组哈希", row.groupKeyHash],
    ["首次接收", time(row.firstSeenAt)],
    ["最近接收", time(row.lastSeenAt)],
  ]);
  const events = row.events.length
    ? table(
        ["时间（北京时间）", "事件", "次数"],
        row.events.map(({ at, kind, count }) => [
          time(at),
          findingEvents[kind],
          count,
        ]),
      )
    : note("暂无事件记录");
  const open = w.openFindingHistory?.has(row.id) ? " open" : "";
  return `<details data-finding-history="${e(row.id)}"${open}><summary>投递 ${row.deliveries} 次 · 查看历史</summary>${details}${events}</details>`;
}

function findingTask(s, id) {
  return s.snapshot.tasks?.some(({ task }) => task.id === id)
    ? button("查看任务", "open-task", `data-id="${e(id)}"`, "default")
    : note("当前快照未包含此任务") +
        button("刷新任务快照", "refresh", "", "default", s.refreshing);
}

function findingAction(s, w, row) {
  if (row.taskId) {
    const label = workspaceExecution({
      status: { status: row.taskStatus },
    }).label;
    const build = row.buildNumber ? ` · #${row.buildNumber}` : "";
    return `<div>已关联 · ${e(label)}${build}${note(row.taskId)}</div>${findingTask(s, row.taskId)}`;
  }
  const reason = repairBlock(s, w, row);
  if (row.status === "resolved") return note(reason);
  if (w.findingDraft?.id === row.id && !reason) return "";
  return (
    (reason ? note(reason) : "") +
    button(
      "转修复",
      "wb-finding-repair",
      `data-id="${e(row.id)}" aria-label="将 ${e(row.alertName)} 转修复"`,
      "default",
      Boolean(reason),
    )
  );
}

function findingForm(s, w, row) {
  const draft = w.findingDraft;
  if (draft?.id !== row.id || repairBlock(s, w, row)) return "";
  const source = s.snapshot.integrations.jenkins;
  const field = uiField({
    id: "wb-finding-build",
    name: "buildNumber",
    label: "Jenkins 失败构建号",
    required: true,
    value: draft.buildNumber,
    error: draft.error,
    attrs:
      'inputmode="numeric" pattern="[0-9]+" maxlength="16" autocomplete="off"',
  });
  return `<form class="wb-form wm-repair" id="wb-finding-form" data-id="${e(row.id)}">
    <strong>${e(row.namespace)} / ${e(row.alertName)} · Jenkins ${e(source.jobName || source.sourceId)}</strong>
    ${field}
    <label><input type="checkbox" name="confirm" required> 我已核对该失败构建与本次告警相关，确认发起修复。</label>
    <div class="row">${uiButton({ label: "确认转修复", type: "submit", variant: "primary" })}${button("取消", "wb-finding-cancel")}</div>
  </form>`;
}

function findingPanel(s, w, namespace, message) {
  const feedback = w.findingFeedback;
  const receipt = !feedback
    ? ""
    : feedback.error
      ? `<div class="wb-error" role="alert">${e(feedback.error)}</div>`
      : `<div class="wb-tools" role="status">${uiStatus({ label: repairOutcomes[feedback.outcome], tone: feedback.outcome === "created" ? "success" : "neutral" })}${e(feedback.message)}
      ${
        feedback.taskId &&
        !w.data?.items.some((row) => row.taskId === feedback.taskId)
          ? e(feedback.taskId) + findingTask(s, feedback.taskId)
          : ""
      }</div>`;
  const header = head("Grafana 人工分诊队列", namespace) + receipt;
  if (message) return header + message;
  const { enabled, items, page, total, pageSize } = w.data;
  const info = enabled
    ? "接入签名已配置"
    : "未配置接入签名，无法接收新告警，仍可查看已有记录";
  function renderRow(row) {
    const active = row.status === "firing";
    const badge = uiStatus({
      label: active ? "触发中" : "已恢复",
      tone: active ? "warning" : "success",
    });
    return `<article class="wb-section wm-finding">
      <div class="wm-finding-line">
        <div><strong>${e(row.alertName)}</strong>${note(row.severity + " · " + row.namespace)}${badge}</div>
        <div>开始 ${time(row.startsAt)}${note("结束 " + (row.endsAt ? time(row.endsAt) : active ? "尚未恢复" : "未提供"))}</div>
        <div>分组 <code title="${e(row.groupKeyHash)}">${e(row.groupKeyHash.slice(0, 12))}</code></div>
        <div>${findingAction(s, w, row)}</div>
      </div>${findingHistory(row,w)}${findingForm(s, w, row)}
    </article>`;
  }
  const rows = Array.from(findingGroups(items), (group) => {
    if (group.length === 1) return renderRow(group[0]);
    const hash = group[0].groupKeyHash;
    const open = w.closedFindingGroups?.has(hash) ? "" : " open";
    return `<details class="wm-finding-group" data-finding-group="${e(hash)}"${open}>
      <summary>分组 ${e(hash.slice(0, 12))} · ${group.length} 条告警</summary>
      ${group.map(renderRow).join("")}
    </details>`;
  }).join("");
  return (
    header +
    note(info + "。告警不会自动建单。时间均为北京时间。") +
    (rows || empty("当前页暂无接入告警")) +
    pager(page, page * pageSize < total, "wb-page", total)
  );
}

function dashboardPanel(s, w, namespace, message) {
  const title = head("Grafana 面板");
  if (message) return title + tools(namespace) + message;
  const d = w.data;
  const dashboard = select("wb-dashboard", "已授权仪表盘", d.dashboard.uid,
    d.dashboards.map(uid => [uid, uid === d.dashboard.uid ? d.dashboard.title || uid : uid]));
  const panel = d.panels.find(p => p.id === w.panelId) || d.panels[0];
  const sources = section("已绑定数据源", d.datasources.map(ds =>
    '<div class="wm-source"><strong>' + e(ds.name || ds.uid) + '</strong><span>' + e(ds.type) + (ds.state === "denied" ? " · 上游拒绝读取" : ds.state === "unavailable" ? " · 身份未核实" : "") + '</span></div>').join(""));
  const rows = d.panels.map(p => [String(p.id), p.title || "面板 " + p.id]);
  const controls = tools(namespace + dashboard + select("wb-panel", "面板", String(panel?.id ?? ""), rows));
  if (!panel) return title + controls + empty("仪表盘暂无可显示的面板") + sources;
  const config = s.snapshot.monitoring;
  const href = buildGrafanaUrl({ ...config, grafana: { ...config.grafana,
    dashboardUid: d.dashboard.uid, dashboardSlug: d.dashboard.slug } },
    { namespaces: [d.namespace], from: "now-" + w.range, to: "now" });
  if (!href) return title + controls + empty("仪表盘链接配置无效") + sources;
  const link = new URL(href);
  link.searchParams.set("viewPanel", String(panel.id));
  // Embed only a selected, server-approved panel from a separate origin.
  // The browser supplies its own Grafana session and respects upstream frame policy.
  const allowed = panel.canEmbed && link.origin !== globalThis.location?.origin;
  const opened = allowed && w.embedPanelId === panel.id;
  const iframeUrl = new URL(href);
  iframeUrl.pathname = iframeUrl.pathname.replace(/\/d\/([^/]+\/[^/]+)$/, "/d-solo/$1");
  iframeUrl.searchParams.set("panelId", String(panel.id));
  const actions = tools('<a class="btn" target="_blank" rel="noopener noreferrer" href="' + e(link.href) +
    '">在 Grafana 中打开</a>' + (allowed ? button(opened ? "收起嵌入面板" : "嵌入面板", "wb-panel-embed",
    'data-id="' + panel.id + '"') : ""));
  const frame = opened ? '<iframe class="wm-frame" title="' + e(panel.title || "Grafana 面板") +
    '" sandbox="allow-scripts allow-same-origin" referrerpolicy="no-referrer" src="' + e(iframeUrl.href) + '"></iframe>' : "";
  return title + controls + actions + (allowed
    ? note("嵌入需要当前浏览器的 Grafana 读取权限；若未登录或被框架策略阻止，请在 Grafana 中打开。")
    : note("此面板未获独立来源的嵌入授权。")) + frame +
    (d.truncated ? note("仅列出前 200 个面板。") : "") + sources;
}

function rulePanel(w, namespace, message) {
  const header = head("告警规则") + tools(namespace);
  if (message) return header + message;
  const d = w.data;
  const groups = new Map();
  for (const rule of d.items) {
    if (!groups.has(rule.group)) groups.set(rule.group, []);
    groups.get(rule.group).push(rule);
  }
  const body = [...groups].map(([group, rules]) =>
    section(group || "未命名规则组", rules.map(r => '<article class="wm-rule"><strong>' + e(r.name) +
      '</strong><small>持续 ' + e(Number.isFinite(r.durationSeconds) ? r.durationSeconds + " 秒" : "未知") +
      ' · 求值健康 ' + e(r.health) + '</small><code>' + e(r.expression || "未返回表达式") + '</code></article>').join(""))).join("");
  return header + note("仅显示显式标注当前命名空间的告警规则。触发实例见「实时告警」。") +
    (d.partial || d.truncated ? note("规则目录为部分结果。") : "") + (body || empty("未返回属于当前命名空间的规则"));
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
    content = w.tab === "panels" ? dashboardPanel(s, w, namespace, message)
      : w.tab === "alert-rules" ? rulePanel(w, namespace, message)
      : w.tab === "findings"
        ? findingPanel(s, w, namespace, message)
        : w.tab === "alerts"
          ? activeAlerts(w, namespace, message)
          : containerPanel(w, namespace, message);
  }
  return '<div class="wm-panel">' + content + "</div>";
}
