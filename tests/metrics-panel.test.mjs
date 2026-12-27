import test from "node:test";
import assert from "node:assert/strict";
import { setImmediate as settle } from "node:timers/promises";
import { createApiClient } from "../apps/console/public/api-client.js";
import { createWorkbenchController } from "../apps/console/public/workbench-controller.js";
import { renderMetrics } from "../apps/console/public/workbench-metrics.js";
import { renderWorkbenchPage } from "../apps/console/public/workbench-views.js";
import { createWorkbenchConnectors } from "../apps/healing-hub/src/workbench-connectors.mjs";

const end = Date.parse("2026-12-25T01:00:00Z");
const at = (seconds) => new Date(end - seconds * 1000).toISOString();
const monitoring = {
  namespaces: ["api", "jobs"],
  grafana: { baseUrl: "https://grafana.invalid", dashboardUid: "hub" },
  datasource: { type: "prometheus", uid: "prom" },
};
const series = {
  namespace: "api",
  metric: "cpu",
  unit: "cores",
  range: "1h",
  start: end - 3600000,
  end,
  points: [[end, 1.25]],
};
const plain = (html) => html.replace(/<[^>]*>/g, " ").replace(/\s+/g, " ");
const page = (items) => ({ items, page: 1, pageCount: 1, total: items.length });
const sample = (ago, hub) => ({
  at: at(ago),
  hub,
  queue: { pending: 1, running: 2 },
  jenkins: { state: "unknown" },
  workers: [],
});

function panel(reply) {
  const state = {
    mode: "live",
    view: "metrics",
    snapshot: { project: { id: "a" }, monitoring },
  };
  const calls = [];
  const api = createApiClient({
    async fetch(path, init) {
      const url = new URL(path, "http://localhost");
      const params = Object.fromEntries(url.searchParams);
      const route = url.pathname.replace("/api/healing/", "");
      calls.push({ route, params, method: init.method });
      const result = await reply(route, params, init.signal);
      return result instanceof Response ? result : Response.json(result);
    },
  });
  const controller = createWorkbenchController({ state, api, render() {} });
  const click = (action, data) =>
    controller.handleClick({}, { dataset: { action, ...data } });
  return {
    state,
    calls,
    sync: () => controller.sync(true),
    html: () => renderWorkbenchPage(state),
    panelHtml: () => renderMetrics(state, state.workbench),
    change: (id, value) => controller.handleChange({ target: { id, value } }),
    tab: (tab) => click("wb-tab", { tab }),
    selectSample: (id) => click("adv-sample", { id }),
    refresh: () => click("wb-refresh"),
    next: () => click("wb-page", { page: "2" }),
  };
}

test("connector → chart preserves small CPU, timestamps, warnings and missing tail", async () => {
  const connectors = createWorkbenchConnectors({
    env: {},
    clock: () => end,
    grafanaAllowedOrigins: [monitoring.grafana.baseUrl],
    async grafanaFetch(url) {
      if (String(url).endsWith("/uid/prom"))
        return Response.json(monitoring.datasource);
      const values = ["2.5", "NaN", "0.00012", "NaN"].map((y, i) => [
        end / 1000 - 45 + i * 15,
        y,
      ]);
      return Response.json({
        status: "success",
        warnings: ["partial"],
        data: { resultType: "matrix", result: [{ values }] },
      });
    },
  });
  const p = panel((_, params) =>
    connectors.read("metrics", { monitoring }, new URLSearchParams(params)),
  );
  await p.sync();
  const html = p.html();
  assert.match(plain(html), /最新有效值 0\.00012 核 .*08:59:45/);
  assert.match(plain(html), /峰值 2\.5 核 .*08:59:15/);
  assert.match(plain(html), /缺失.*2/);
  assert.match(html, /不完整/);
  assert.doesNotMatch(html, /<polyline|NaN|Infinity/);
  assert.match(html, /<circle/);
  p.change("wb-sample", "1");
  assert.match(plain(p.html()), /所选采样 .*08:59:30.*缺失/);
});

test("metric, range, namespace and forced refresh use only the selected read scope", async () => {
  let finish;
  const p = panel((route, params) => {
    if (route === "workbench/alerts")
      return { namespace: params.namespace, items: [] };
    if (params.metric === "cpu")
      return new Promise((resolve) => {
        finish = resolve;
      });
    const memory = params.metric === "memory";
    return {
      ...series,
      ...params,
      unit: memory ? "bytes" : "count",
      points: [[end, memory ? 1572864 : 0]],
    };
  });
  const initial = p.sync();
  p.change("wb-metric", "memory");
  await settle();
  assert.match(plain(p.html()), /最新有效值 1\.5 MiB/);
  p.change("wb-range", "6h");
  p.change("wb-namespace", "jobs");
  p.change("wb-metric", "restarts");
  await settle();
  finish(series);
  await initial;
  p.refresh();
  await settle();
  const query = { namespace: "jobs", metric: "restarts", range: "6h" };
  assert.deepEqual(p.calls.at(-1), {
    route: "workbench/metrics",
    params: query,
    method: "GET",
  });
  assert.match(plain(p.html()), /最新有效值 0 次/);
  assert.doesNotMatch(p.html(), /1\.25 核|1\.5 MiB/);
  p.tab("alerts");
  await settle();
  assert.deepEqual(p.calls.at(-1).params, { namespace: "jobs" });
  p.tab("metrics");
  await settle();
  assert.deepEqual(p.calls.at(-1).params, query);
  assert.ok(p.calls.every((call) => call.method === "GET"));
});

test("refresh tracks selected time across sliding windows, never a reused index", async () => {
  let points = [
    [end - 30000, 2],
    [end - 15000, 1],
  ];
  const p = panel(() => ({ ...series, points }));
  await p.sync();
  p.change("wb-sample", "1");
  points = [
    [end - 15000, 1],
    [end, 3],
  ];
  await p.sync();
  assert.match(p.html(), /<option value="0" selected>[^<]*08:59:45/);
  points = [[end, 3]];
  await p.sync();
  assert.match(plain(p.html()), /所选采样 .*09:00:00.*3 核/);
});

test("no data, wrong scope, access denied and upstream failure never reuse old samples", async () => {
  let result = series;
  const p = panel(() => result);
  for (const [payload, expected] of [
    [{ ...series, points: [] }, /暂无有效采样/],
    [{ ...series, points: [[end, null]] }, /暂无有效采样/],
    [{ ...series, namespace: "jobs" }, /读取失败/],
    [{ ...series, range: "15m" }, /读取失败/],
    [{ ...series, unit: "bytes" }, /读取失败/],
    [Response.json({ error: { message: "denied" } }, { status: 403 }), /权限/],
    [
      Response.json({ error: { message: "timeout" } }, { status: 502 }),
      /读取失败/,
    ],
  ]) {
    result = series;
    await p.sync();
    assert.match(p.html(), /1\.25 核/);
    result = payload;
    await p.sync();
    assert.match(p.html(), expected);
    assert.doesNotMatch(p.html(), /1\.25 核|0 核|wb-metric-chart|最新有效值/);
  }
});

test("active alerts distinguish loading, server empty, filter empty and failed refresh", async () => {
  let result = {
    namespace: "api",
    items: [
      { namespace: "api", name: "<alert>", state: "pending", activeAt: at(0) },
    ],
  };
  const p = panel(() => result);
  p.tab("alerts");
  assert.doesNotMatch(p.html(), /暂无|0 条/);
  await settle();
  assert.match(p.html(), /&lt;alert&gt;/);
  p.change("wb-alert-status", "firing");
  assert.match(p.html(), /没有匹配/);
  result = { namespace: "api", items: [] };
  await p.sync();
  assert.match(p.html(), /当前命名空间暂无活动告警/);
  result = Response.json({}, { status: 503 });
  await p.sync();
  assert.match(p.html(), /读取失败/);
  assert.doesNotMatch(p.html(), /暂无|0 条|没有匹配/);
});

test("service samples use page-local Hub values, gaps, units and real detail selection", async () => {
  const samples = [
    sample(0, {
      p95Ms: null,
      rssBytes: 2097152,
      requests: 31,
      serverErrors: 0,
      cpuMs: 3600,
    }),
    sample(30, { p95Ms: 10.25 }),
    sample(60, { p95Ms: 19 }),
  ];
  const p = panel((route) =>
    route === "advanced/profiles" ? { enabled: true } : page(samples),
  );
  p.tab("advanced-samples");
  await settle();
  assert.deepEqual(p.calls.at(-1), {
    route: "advanced/samples",
    params: { page: "1" },
    method: "GET",
  });
  assert.match(plain(p.panelHtml()), /最新有效值 10\.25 ms .*08:59:30/);
  assert.match(plain(p.panelHtml()), /峰值 19 ms .*08:59:00/);
  assert.match(p.panelHtml(), /当前页/);
  p.selectSample(at(60));
  assert.match(plain(p.panelHtml()), /所选采样 .*08:59:00.*19 ms/);
  assert.match(plain(p.panelHtml()), /采样详情 .*08:59:00 P95 请求耗时 19 ms/);
  assert.match(plain(p.panelHtml()), /最新有效值 10\.25 ms/);
  for (const [metric, value] of [
    ["rssBytes", "2 MiB"],
    ["requests", "31 次"],
    ["serverErrors", "0 次"],
    ["cpuMs", "3,600 ms"],
  ]) {
    p.change("adv-metric", metric);
    assert.ok(plain(p.panelHtml()).includes("最新有效值 " + value), metric);
    assert.match(p.panelHtml(), /<circle/);
  }
  assert.equal(p.calls.length, 2);
});

test("project history reports only recorded transitions and clears on profile failure", async () => {
  let profiles = { enabled: true };
  const p = panel((route, params) => {
    if (route === "advanced/profiles") return profiles;
    return {
      ...page(
        params.page === "1"
          ? [
              { key: "queue<x>", state: "resolved", at: at(0) },
              { key: "queue<x>", state: "firing", at: at(60) },
            ]
          : [],
      ),
      page: Number(params.page),
      pageCount: 2,
    };
  });
  p.tab("advanced-alerts");
  await settle();
  assert.equal(p.calls.at(-1).route, "advanced/alerts");
  assert.match(
    plain(p.panelHtml()),
    /queue&lt;x&gt; 已恢复 .*queue&lt;x&gt; 触发/,
  );
  assert.doesNotMatch(p.panelHtml(), /wb-namespace|wb-range/);
  p.next();
  await settle();
  assert.equal(p.calls.at(-1).params.page, "2");
  assert.match(p.panelHtml(), /暂无.*历史/);
  profiles = { enabled: false };
  await p.sync();
  assert.match(p.panelHtml(), /未启用/);
  profiles = Response.json({}, { status: 403 });
  await p.sync();
  assert.match(p.html(), /权限/);
  assert.doesNotMatch(p.panelHtml(), /已恢复|暂无|0 条|未启用/);
});

test("an omitted interval breaks the trend and missing window tail is explicit", async () => {
  const namespace = "n".repeat(63);
  const p = panel(() => ({
    ...series,
    namespace,
    points: [
      [end - 120000, 1],
      [end - 105000, 2],
      [end - 45000, 3],
      [end - 30000, 4],
    ],
  }));
  p.state.snapshot.monitoring = { ...monitoring, namespaces: [namespace] };
  await p.sync();
  const html = p.html();
  assert.equal(html.match(/<polyline /g)?.length, 2);
  assert.ok(
    plain(html.replace(/<select[\s\S]*?<\/select>/g, "")).includes(namespace),
  );
  assert.match(plain(html), /最新有效值 4 核 .*08:59:30/);
  assert.match(plain(html), /区间末尾.*无采样/);
});

test("stale alerts cannot cross into service history and mismatched rows are rejected", async () => {
  let complete;
  const stale = {
    namespace: "api",
    items: [{ namespace: "api", name: "late-alert", state: "firing" }],
  };
  const p = panel((route, params) => {
    if (route === "advanced/profiles") return { enabled: true };
    if (route === "advanced/alerts")
      return page([{ key: "current-rule", state: "resolved", at: at(0) }]);
    if (route === "workbench/metrics") return series;
    if (params.namespace === "api")
      return new Promise((resolve) => {
        complete = resolve;
      });
    return { ...stale, namespace: "jobs" };
  });
  p.tab("alerts");
  p.tab("advanced-alerts");
  await settle();
  complete(stale);
  await settle();
  assert.match(p.panelHtml(), /current-rule/);
  assert.doesNotMatch(p.panelHtml(), /late-alert/);
  p.tab("metrics");
  p.change("wb-namespace", "jobs");
  p.tab("alerts");
  await settle();
  assert.match(p.html(), /读取失败/);
  assert.doesNotMatch(p.html(), /late-alert|current-rule|暂无活动告警/);
});

test("single service sample and unavailable P95 keep detail and real zero separate", async () => {
  const row = sample(0, { p95Ms: null, requests: 0 });
  row.workers.push({ agent: "probe", at: at(8), cpuMs: 0, rssBytes: 1048576 });
  const p = panel((route) =>
    route === "advanced/profiles" ? { enabled: true } : page([row]),
  );
  p.tab("advanced-samples");
  await settle();
  assert.match(p.panelHtml(), /暂无有效采样/);
  assert.doesNotMatch(plain(p.panelHtml()), /P95 请求耗时 0 ms/);
  assert.match(plain(p.panelHtml()), /probe 1 MiB 0 ms/);
  p.change("adv-metric", "requests");
  assert.match(plain(p.panelHtml()), /最新有效值 0 次/);
  assert.match(p.panelHtml(), /仅有一个采样时间/);
});
