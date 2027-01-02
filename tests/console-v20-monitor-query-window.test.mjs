import assert from "node:assert/strict";
import test from "node:test";
import { renderMonitor, renderSeries } from "../apps/console/public/v20/domains/observability/index.js";
import { workspaceRequests } from "../apps/console/public/v20/app/workspace-resources.js";
import { formatTime } from "../apps/console/public/v20/shared/view.js";

const start = Date.parse("2026-02-12T02:00:00Z"), minute = 60000, end = start + 60 * minute;
const at = (minutes) => start + minutes * minute;
const label = (ms) => formatTime(new Date(ms).toISOString());
const series = (points, overrides = {}) => ({ namespace: "paper", namespaces: ["paper"], metric: "cpu",
  range: "1h", unit: "cores", source: "prometheus", start, end, points, partial: false, ...overrides });
const plain = (html) => html.replace(/<[^>]*>/g, " ").replace(/\s+/g, " ").trim();
function chart(html) {
  const axis = html.match(/<line x1="([^"]+)" y1="([^"]+)" x2="([^"]+)" y2="\2"[^>]*class="v-axis"/);
  assert.ok(axis, "existing horizontal chart axis");
  const lo = Number(axis[1]), hi = Number(axis[3]); assert.ok(hi > lo);
  const dots = [...html.matchAll(/<circle\b[^>]*\bcx="([^"]+)"/g)].map((m) => (Number(m[1]) - lo) / (hi - lo));
  const path = html.match(/<path\b[^>]*\bd="([^"]*)"[^>]*class="v-series"/);
  assert.ok(path, "observed series path");
  const axisLabels = html.match(/<div class="v-chart-labels">([\s\S]*?)<\/div>/);
  assert.ok(axisLabels);
  return { dots, path: path[1], axis: plain(axisLabels[1]) };
}
function positions(actual, expected) {
  assert.equal(actual.length,expected.length,"one point per observed finite value");
  for (let i=0;i<actual.length;i++) assert.ok(Math.abs(actual[i]-expected[i])<0.0001,
    "dot " + i + ": expected " + expected[i] + " of the axis, got " + actual[i]);
}
const stamps = (html) => [...html.matchAll(/<tr>\s*<td>([^<]*)<\/td>\s*<td>([^<]*)<\/td>\s*<\/tr>/g)]
  .map((m) => [m[1],m[2]]);

test("the series uses its returned query hour for axis labels and dot positions, leaving both tails empty", () => {
  const html = renderSeries(series([[at(15), 2], [at(30), 5]])), c = chart(html);
  positions(c.dots, [0.25, 0.5]);
  assert.ok(c.axis.includes(label(start)) && c.axis.includes(label(end)), c.axis);
  assert.deepEqual(c.path.match(/[ML]/g), ["M","L"],"no fabricated endpoints");
  assert.deepEqual(stamps(html), [[label(at(15)),"2 cores"], [label(at(30)),"5 cores"]]);
});

test("one real zero in the middle is drawn at halfway and is not a full-window zero line", () => {
  const html = renderSeries(series([[at(30), 0]])), c = chart(html);
  positions(c.dots,[0.5]); assert.deepEqual(c.path.match(/[ML]/g),["M"]);
  assert.deepEqual(stamps(html), [[label(at(30)),"0 cores"]]); assert.match(plain(html), /有效 1\/1/);
});

test("unknown or contradictory query bounds keep both actual observations and explicitly label the sample extent", () => {
  const points = [[at(15), 2],[at(30), 5]];
  for (const bounds of [{ start: undefined }, { end: null }, { start: end, end: start }, { start, end:start },
    { start: NaN }, { end: Infinity }, { start: at(16) }, { end: at(29) }, { end: 8.65e15 }]) {
    const html = renderSeries(series(points,bounds)), c = chart(html);
    positions(c.dots,[0,1]); assert.ok(c.axis.includes(label(at(15))) && c.axis.includes(label(at(30))));
    assert.match(plain(html), /采样时间范围\s*[；;，,。·]\s*查询窗口未知/);
    assert.deepEqual(stamps(html),[[label(at(15)),"2 cores"],[label(at(30)),"5 cores"]]);
  }
});

test("an observed null breaks the line, stays missing in the sample table and does not fabricate a zero", () => {
  const points = [[at(5), 3],[at(15),null],[at(25),7]];
  const html = renderSeries(series(points,{partial:true})), c = chart(html);
  assert.equal(c.dots.length,2); assert.deepEqual(c.path.match(/[ML]/g),["M","M"]);
  assert.deepEqual(stamps(html),[[label(at(5)),"3 cores"],[label(at(15)),"未采集"],[label(at(25)),"7 cores"]]);
  assert.match(plain(html),/有效 2\/3/); assert.match(html,/含数据源警告/);
  for (const empty of [[],[[at(15),null]]]) {
    const result = renderSeries(series(empty)); assert.match(result,/无有效采样/); assert.doesNotMatch(result,/<svg|<circle|class="v-series"/);
  }
});

test("the monitoring controls and alerts remain independent of chart scale, with no request or input mutation", (t) => {
  const fetch = t.mock.method(globalThis,"fetch",()=>assert.fail("unexpected fetch"));
  const ready = (value) => ({state:"ready",value});
  const state = { metrics:ready(series([[at(15), 1],[at(30), 2]])), alerts:ready({
    items:[{name:"纸样容量提醒",severity:"warning",state:"firing",activeAt:"2026-02-12T01:00:00Z",summary:"已记录的纸样提醒"}],
    namespace:"paper",total:1,truncated:false }) };
  const before=structuredClone(state), selection={ metric:"cpu",range:"1h",namespace:"paper" };
  const html=renderMonitor(state,selection,["paper"]);
  for (const marker of ["读取指标","活动告警","纸样容量提醒","firing","已记录的纸样提醒","查看采样表"]) assert.ok(html.includes(marker),marker);
  assert.deepEqual(workspaceRequests({page:"monitor",record:"cpu:1h:paper"},{monitoring:{namespaces:["paper"]}})
    .map((r)=>[r.action,r.query]),[["metricsRead",selection],["alertsRead",{namespace:"paper"}]]);
  assert.deepEqual(state,before);assert.equal(fetch.mock.callCount(),0);
});

test("a timestamped missing sample outside the claimed query makes the window unknown without dropping its gap", () => {
  const points = [[at(-10),null],[at(15),2],[at(30),null],[at(45),4],[at(70),null]];
  const html = renderSeries(series(points)), c = chart(html);
  assert.match(plain(html), /采样时间范围\s*[；;，,。·]\s*查询窗口未知/);
  assert.ok(c.axis.includes(label(at(-10))) && c.axis.includes(label(at(70))), c.axis);
  positions(c.dots,[25/80,55/80]); assert.deepEqual(c.path.match(/[ML]/g),["M","M"]);
  assert.deepEqual(stamps(html),points.map(([t,v]) => [label(t),v === null ? "未采集" : v + " cores"]));
  assert.match(plain(html),/有效 2\/5/);
});
