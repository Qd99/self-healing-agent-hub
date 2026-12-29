import assert from "node:assert/strict";
import test from "node:test";
import { snapshot } from "../apps/console/test/helpers/snapshot.mjs";
import { renderWorkerUsage } from "../apps/console/public/worker-usage-report.js";
import { renderWorkbenchPage } from "../apps/console/public/workbench-views.js";
import { initialWorkbench, workbenchScope } from "../apps/console/public/workbench-model.js";

const end = "2026-12-29T01:00:00Z";
const day = 86_400_000;
const ago = ms => new Date(Date.parse(end) - ms).toISOString();
const model = (durationMs, state = "returned", observedAt = end) =>
  ({ stage: "model", state, observedAt, durationMs });
const task = events => ({
  task: { payload: { repo: "test/repository" } },
  observation: { source: "worker-observation", events },
});
const report = events => snapshot({ generatedAt: end, tasks: [task(events)] });
const fields = html => Object.fromEntries(
  [...html.matchAll(/<dt>([^<]+)<\/dt><dd>([^<]+)<\/dd>/g)].map(([, label, value]) => [label, value]),
);

test("Worker percentiles use numeric nearest ranks without reordering the snapshot", () => {
  const values = [1000, 2, 11, 13, 0, 7, 10, 3, 4, 5, 6, 9, 8, 1, 14, 15, 16, 17, 18, 12];
  const events = Object.freeze(values.map(n => model(n)));
  const html = renderWorkerUsage(report(events));
  const data = fields(html);
  assert.equal(data["延迟 P50 / P95"], "9 ms / 18 ms");
  assert.equal(data["有效耗时 / 全部终态"], "20/20");
  assert.equal(data["平均模型延迟"], "58.55 ms（20 条上报）");
  assert.match(html, /升序.*向上取整/);
  assert.deepEqual(events.map(e => e.durationMs), values);
  const odd = fields(renderWorkerUsage(report([model(5), model(1), model(1)])));
  assert.equal(odd["延迟 P50 / P95"], "1 ms / 5 ms");
  assert.equal(odd["平均模型延迟"], "2.33 ms（3 条上报）");
});

test("only model returns and errors count as terminal, including those without usable latency", () => {
  const missing = [undefined, null, "", "8", false, -1, 0.5, NaN, Infinity, day + 1];
  const events = [
    model(0), model(20, "error"), ...missing.map(value => model(value)),
    model(700, "start"), model(701, "observed"),
    { ...model(702, "error"), stage: "model-usage" },
    { ...model(703), stage: "worker" },
    { ...model(704, "observed"), stage: "model-usage", usage: { input: 0, output: 2 } },
  ];
  const data = fields(renderWorkerUsage(report(events)));
  assert.equal(data["平均模型延迟"], "10 ms（2 条上报）");
  assert.equal(data["延迟 P50 / P95"], "0 ms / 20 ms");
  assert.equal(data["有效耗时 / 全部终态"], "2/12");
  assert.equal(data["终态错误率"], "8.33%");
  assert.equal(data["调用开始事件"], "1");
  assert.equal(data["用量样本"], "1");
  assert.equal(data["输入 Token"], "0（1 条上报）");
  assert.equal(data["合计 Token"], "未采集");
});

test("no events, unmeasured terminals and a valid zero stay distinct", () => {
  for (const [events, ratio, errorRate] of [
    [[], "0/0", "未采集"],
    [[model(undefined, "error"), model(null)], "0/2", "50%"],
  ]) {
    const data = fields(renderWorkerUsage(report(events)));
    assert.equal(data["延迟 P50 / P95"], "未采集");
    assert.equal(data["平均模型延迟"], "未采集");
    assert.equal(data["有效耗时 / 全部终态"], ratio);
    assert.equal(data["终态错误率"], errorRate);
  }
  const zero = fields(renderWorkerUsage(report([model(0, "error")])));
  assert.equal(zero["延迟 P50 / P95"], "0 ms / 0 ms");
  assert.equal(zero["有效耗时 / 全部终态"], "1/1");
  assert.equal(zero["终态错误率"], "100%");
});

test("project, source and inclusive snapshot windows apply equally to values and denominators", () => {
  const local = task([
    model(0), model(undefined), model(20, "error", ago(day)),
    model(30, "returned", ago(day + 1)), model(40, "error", ago(7 * day)),
    model(50, "returned", ago(7 * day + 1)), model(60, "returned", ago(-1)),
    model(70, "returned", "invalid"),
  ]);
  local.result = { cost: 6 };
  const foreign = task([model(80)]);
  foreign.task.payload.repo = "test/elsewhere";
  const conflict = { ...task([model(90)]), deliveryBinding: { projectScope: "other" } };
  const unrelated = task([model(100)]);
  unrelated.observation.source = "evaluation";
  const data = snapshot({ generatedAt: end, tasks: [local, foreign, conflict, unrelated] });
  for (const [days, ratio, latency, average] of [
    ["1", "2/3", "0 ms / 20 ms", "10 ms（2 条上报）"],
    ["7", "4/5", "20 ms / 40 ms", "22.5 ms（4 条上报）"],
    ["all", "5/6", "30 ms / 50 ms", "28 ms（5 条上报）"],
  ]) {
    const view = fields(renderWorkerUsage(data, days));
    assert.equal(view["平均模型延迟"], average);
    assert.equal(view["有效耗时 / 全部终态"], ratio);
    assert.equal(view["延迟 P50 / P95"], latency);
    assert.equal(view["快照任务费用"], "6（已上报 1/2）");
    assert.equal(view["供应商账单"], "未采集");
    assert.equal(view["Worker 调用费用"], "未采集");
  }
});

test("explicit time offsets preserve the selected day and independent total-only Token reports", () => {
  const offset = "2026-12-29T09:00:00+08:00";
  const events = [
    model(day, "returned", offset), model(400, "returned", ago(4 * day)), model(900, "returned", 0),
    { stage: "model-usage", state: "observed", observedAt: end, usage: { total: 42 } },
  ];
  const legacy = { task: { payload: { repo: "test/repository" } }, observation: { events } };
  for (const generatedAt of [offset, end]) {
    const input = snapshot({ generatedAt, tasks: [legacy] });
    const html = renderWorkerUsage(input, "1");
    assert.match(html, /worker-usage-range/);
    const data = fields(html);
    assert.equal(data["平均模型延迟"], "86400000 ms（1 条上报）");
    assert.equal(data["有效耗时 / 全部终态"], "1/1");
    assert.equal(data["合计 Token"], "42（1 条上报）");
    assert.equal(data["输入 Token"], "未采集");
    assert.equal(fields(renderWorkerUsage(input))["有效耗时 / 全部终态"], "2/2");
  }
});

test("the read-only report survives evaluation errors but never appears in demo or sign-in states", () => {
  const state = {
    mode: "live", view: "ai-metrics",
    snapshot: { ...report([model(9)]), storage: { status: "read-only" } },
  };
  state.workbench = {
    ...initialWorkbench(state.view), scope: workbenchScope(state), error: "评测读取失败",
    advancedDetail: { result: { samples: [{ candidateMs: 98765 }] } },
  };
  const page = renderWorkbenchPage(state);
  assert.match(page, /role="alert">评测读取失败/);
  assert.equal(fields(page)["延迟 P50 / P95"], "9 ms / 9 ms");
  assert.doesNotMatch(page, /98765/);
  for (const change of [{ authRequired: true }, { mode: "demo" }, { snapshot: null }]) {
    assert.doesNotMatch(renderWorkbenchPage({ ...state, ...change }), /Worker 模型观测|P50/);
  }
});
