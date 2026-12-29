import assert from "node:assert/strict";
import test from "node:test";
import { setImmediate as settle } from "node:timers/promises";
import { createOps99Controller } from "../apps/console/public/ops99-controller.js";
import { createWorkbenchController } from "../apps/console/public/workbench-controller.js";
import { renderMetrics99 } from "../apps/console/public/ops99-views.js";

const end = Date.parse("2026-12-29T01:00:00Z");
const start = end - 3600000;
const series = Array.from({ length: 241 }, (_, i) => [
  start + i * 15000,
  i === 60 ? 0 : i >= 115 && i < 125 ? null : 1,
]);
const missing = series.map(([at]) => [at, null]);

function metrics(read) {
  const state = {
    view: "metrics", mode: "live",
    snapshot: { project: { id: "test" }, monitoring: { namespaces: ["local"] } },
  };
  let html;
  const api = {
    async readWorkbench(kind, query) {
      assert.equal(kind, "metrics");
      return {
        ...query, start: query.range === "6h" ? end - 21600000 : start, end,
        unit: "cores", points: await read(query),
      };
    },
  };
  const render = () => { html = renderMetrics99(state); };
  const controller = createWorkbenchController({ state, api, render });
  return {
    read: () => controller.sync(true),
    change: (id, value) => controller.handleChange({ target: { id, value } }),
    html: () => html,
  };
}

function selection(html) {
  return html.match(/id="wb-sample"[^>]*>[\s\S]*?<option value="(\d+)" selected/)?.[1];
}

function expectEmpty(html) {
  assert.match(html, /暂无有效采样/);
  assert.equal(html.includes('id="wb-sample"'), false, "empty series must not offer a sample");
  assert.doesNotMatch(html, /wm-selection|wb-metric-chart|最新有效值|峰值<\/span>/);
  assert.match(html, /id="wb-range"/);
  assert.match(html, /id="wb-refresh"/);
}

test("all-null refresh matches cold entry and recovery starts at the latest valid point", async () => {
  const cold = metrics(() => missing);
  await cold.read();
  expectEmpty(cold.html());
  let points = series;
  const warm = metrics(() => points);
  await warm.read();
  warm.change("wb-sample", "60");
  assert.equal(selection(warm.html()), "60");
  points = missing;
  await warm.read();
  expectEmpty(warm.html());
  points = series;
  await warm.read();
  assert.equal(selection(warm.html()), "240");
});

test("gaps stay selectable across refresh, including when the only finite sample is zero", async () => {
  let calls = 0;
  let points = series;
  const p = metrics(() => { calls++; return points; });
  await p.read();
  p.change("wb-sample", "120");
  const chart = p.html().match(/<svg class="wb-metric-chart"[\s\S]*?<\/svg>/)?.[0];
  assert.deepEqual(Array.from(chart.matchAll(/<polyline points="([^"]+)"/g),
    match => match[1].split(" ").length), [115, 116]);
  assert.match(p.html(), /所选采样[^<]*<strong>缺失<\/strong>/);
  assert.equal(calls, 1);
  points = missing.map(([at], i) => [at, i === 60 ? 0 : null]);
  await p.read();
  assert.equal(selection(p.html()), "120");
  assert.match(p.html(), /所选采样[^<]*<strong>缺失<\/strong>/);
  p.change("wb-sample", "60");
  assert.match(p.html(), /所选采样[^<]*<strong>0 核<\/strong>/);
  assert.equal(calls, 2);
  points = [];
  await p.read();
  expectEmpty(p.html());
});

test("switching range clears the selection and a late read cannot repopulate it", async () => {
  let resolve;
  let reply = series;
  const p = metrics(({ range }) => range === "6h" ? missing : reply);
  await p.read();
  p.change("wb-sample", "60");
  reply = new Promise(done => { resolve = done; });
  const old = p.read();
  p.change("wb-range", "6h");
  assert.doesNotMatch(p.html(), /wb-sample|wm-selection/);
  await settle();
  expectEmpty(p.html());
  resolve(series);
  await old;
  expectEmpty(p.html());
});

test("failed reads still show the permission error instead of an empty chart", async () => {
  let denied = false;
  const p = metrics(() => {
    if (denied) throw Object.assign(new Error("denied"), { status: 403 });
    return series;
  });
  await p.read();
  p.change("wb-sample", "60");
  denied = true;
  await p.read();
  assert.match(p.html(), /没有读取权限/);
  assert.doesNotMatch(p.html(), /暂无有效采样|wb-sample|wm-selection/);
});

test("cost chart and table use the same observations and keep one open monitoring workspace", () => {
  const state = { view: "metrics", mode: "live", snapshot: { project: { id: "test" } } };
  const controller = createOps99Controller({ state, render() {} });
  const createdAt = new Date().toISOString();
  Object.assign(state.ops99, {
    superState: "ready",
    agents: [{ id: "a", name: "First" }, { id: "b", name: "Second" }],
    runs: [{ agentId: "a", createdAt, cost: 0 }, { agentId: "b", createdAt, cost: null }],
    usageByAgent: { a: { dailySpend: 0, budgetDaily: 4 } },
    configByAgent: { a: { model: "<model>" }, b: { budgetDaily: 3 } },
  });
  const click = (action, value) => controller.handleClick({}, { dataset: { action, value } });
  const chart = renderMetrics99(state);
  assert.match(chart, /成本趋势[\s\S]*完整性能监控/);
  assert.match(chart, /1\/2 条含成本/);
  assert.match(chart, /预算用量未采集/);
  click("ops99-cost-view", "table");
  const html = renderMetrics99(state);
  const table = html.match(/<table[\s\S]*?<\/table>/)?.[0];
  assert.ok(table);
  const rows = table.match(/<tr>[\s\S]*?<\/tr>/g);
  assert.equal(rows.length, 3);
  assert.match(rows[1], /First[\s\S]*&lt;model&gt;[\s\S]*0%/);
  assert.match(rows[2], /Second[\s\S]*预算用量未采集/);
  assert.doesNotMatch(rows[2], /0%|预算正常/);
  assert.doesNotMatch(table, /<model>/);
  assert.equal(html.split('data-tab="panels"').length - 1, 1);
  assert.doesNotMatch(html, /<details[^>]*>\s*<summary>完整性能监控/);
  click("ops99-range", "30");
  assert.match(renderMetrics99(state), /<table/);
  click("ops99-cost-view", "chart");
  assert.equal(renderMetrics99(state).match(/class="o99-bar"/g)?.length, 30);
});
