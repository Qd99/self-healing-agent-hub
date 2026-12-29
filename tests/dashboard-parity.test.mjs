import assert from "node:assert/strict";
import test from "node:test";
import { snapshot } from "../apps/console/test/helpers/snapshot.mjs";
import { renderShell } from "../apps/console/public/views.js";
import { overviewStats } from "../apps/console/public/workspace97-model.js";

const at = "2026-12-29T01:00:00Z";
const now = Date.parse(at);
const day = 86400000;
const ago = n => new Date(now - n * day).toISOString();
const task = (id, status, n = 0) => ({
  title: id,
  task: { id, type: "ci-failure", payload: { repo: "test/repository" }, metadata: { createdAt: ago(n) } },
  status: { status }, diff: [], trace: [],
});
const state = tasks => ({
  view: "overview", mode: "live", days: 7, snapshot: snapshot({ tasks, generatedAt: at }),
});
const count = (html, pattern) => (html.match(pattern) || []).length;

test.beforeEach(t => t.mock.method(Date, "now", () => now));

test("overview decisions, queue and today's task cost stay inside the visible project", () => {
  const failed = task("needs-review", "failed");
  failed.result = { cost: 0 };
  const foreign = task("foreign-blocker", "failed");
  foreign.deliveryBinding = { projectScope: "other" };
  const queued = task("foreign-queue", "running");
  queued.task.payload.repo = "other/repo";
  const s = state([failed, foreign, queued, task("later-blocker", "failed", -1),
    { ...task("yesterday", "completed", 1), cost: 51 }]);
  const html = renderShell(s);
  assert.equal(html.includes("foreign-blocker"), false);
  assert.equal(html.includes("foreign-queue"), false);
  assert.equal(html.includes("later-blocker"), false);
  assert.ok(html.includes("<span>阻塞</span><strong>1</strong>"));
  assert.ok(html.includes("<span>今日新任务费用</span><strong>0</strong>"));
  assert.ok(html.includes('data-action="ws97-task-open" data-id="needs-review"'));
  assert.ok(html.indexOf('id="report-open"') < html.indexOf("阻塞清单"));
  assert.equal(count(html, /id="report-open"/g), 1);
});

test("daily volume includes non-terminal tasks, rates break at gaps and preserve zero", () => {
  const s = state([task("a", "failed", 4), task("b", "completed", 3), task("c", "running", 2),
    task("d", "failed", 1), task("e", "completed"), task("f", "failed")]);
  const stats = overviewStats(s.snapshot, null, now, 7);
  assert.deepEqual(stats.days.map(d => d.successRate), [null, null, 0, 100, null, 0, 50]);
  assert.equal(stats.weekSuccessRate, 40);
  for (const reportScreen of [false, true]) {
    const html = renderShell({ ...s, reportScreen });
    const chart = html.match(/<div class="ws97-days"[\s\S]*?<\/figure>/)?.[0] || "";
    assert.equal(count(chart, /class="ws97-day"/g), 7);
    assert.equal(count(chart, /<polyline /g), 2);
    assert.equal(count(chart, /<circle /g), 4);
    assert.match(chart, /2026-12-25[^"]*成功率 0%/);
    assert.match(chart, /2026-12-27[^"]*共 1[^"]*成功率 —/);
    assert.ok(html.includes("近 7 天共 6 项"));
    assert.ok(html.includes("失败分布（共 3）"));
  }
});

test("reconciliation remains actionable without inflating failure distribution or the rate denominator", () => {
  const review = { ...task("check", "running"), reconciliation: { status: "required" } };
  const s = state([review]);
  const stats = overviewStats(s.snapshot, null, now);
  assert.equal(stats.failureTotal, 0);
  assert.equal(stats.weekSuccessRate, null);
  const html = renderShell(s);
  assert.ok(html.includes("待核对"));
  assert.ok(html.includes("无失败"));
  assert.ok(html.includes("暂无已完成或失败任务"));
});

test("paused presentation retains its snapshot, clock, controls and error while changing periods", () => {
  const s = state([]);
  const frozen = state([{ ...task("frozen", "completed", 8), cost: 0 }]).snapshot;
  const screen = { ...s, reportScreen: true, pausedReport: { snapshot: frozen, reportTime: now },
    error: "offline <test>" };
  for (const days of [1, 7, 30]) {
    const html = renderShell({ ...screen, days });
    assert.equal(count(html, /class="ws97-day"/g), days);
    assert.ok(html.includes("恢复刷新") && html.includes("退出大屏"));
    assert.ok(html.includes("刷新失败，显示最近快照：offline &lt;test&gt;"));
    assert.ok(html.includes("已暂停"));
    assert.equal(html.includes('title="frozen"'), days === 30);
    assert.equal(html.includes('data-action="refresh"'), false);
    assert.equal(html.includes('id="report-open"'), false);
    assert.equal(html.includes("NaN"), false);
  }
  const live = renderShell({ ...s, reportScreen: true });
  assert.ok(live.includes("暂无任务"));
  assert.ok(live.includes("当前周期未采集任务费用"));
  assert.ok(live.includes("六环完整度") && live.includes("最近活动"));
  assert.ok(live.includes('data-action="refresh"'));
});

test("Worker figures use period tasks, actual totals and terminal samples up to the snapshot", () => {
  const model = (status, durationMs, observedAt = at) =>
    ({ stage: "model", state: status, observedAt, durationMs });
  const usage = total => ({ stage: "model-usage", state: "observed", observedAt: at, usage: { total } });
  const entry = task("measured", "running");
  entry.observation = { source: "worker-observation", events: [
    model("start", 555), model("error", 0), model("returned", 12), model("returned", null),
    model("returned", 999, ago(-1)), model("error", 51, "bad"), usage(0), usage(null),
  ] };
  const past = { ...task("past", "completed", 8), observation: entry.observation };
  const foreign = { ...entry, deliveryBinding: { projectScope: "other" } };
  const s = state([entry, past, foreign, { ...task("noise", "failed"),
    observation: { source: "other", events: [model("error", 777)] } }]);
  for (const reportScreen of [false, true]) {
    const html = renderShell({ ...s, reportScreen });
    assert.ok(html.includes("有效耗时 / 全部终态 2/3"));
    assert.ok(html.includes("<dt>P95 延迟</dt><dd>12 ms</dd>"));
    assert.ok(html.includes("<dt>终态错误率</dt><dd>33.33%</dd>"));
    assert.ok(html.includes("<dt>合计 Token</dt><dd>0（1 条上报）</dd>"));
    assert.ok(html.includes('data-view="ai-metrics"'));
    assert.ok(renderShell({ ...s, reportScreen, days: 30 }).includes("有效耗时 / 全部终态 4/6"));
  }
  const empty = renderShell(state([]));
  assert.ok(empty.includes("<dt>合计 Token</dt><dd>未采集</dd>"));
  assert.ok(empty.includes("<dt>P95 延迟</dt><dd>未采集</dd>"));
});

test("dashboard preserves read-only access, escapes labels and separates reported and unmeasured costs", () => {
  const item = task("task-id", "failed");
  item.title = '<img src=x>';
  item.result = { cost: 0, error: { code: "<failure>", message: "<reason>" } };
  const s = state([item, task("unknown-cost", "skipped")]);
  s.snapshot.capabilities = {};
  s.snapshot.activity = [{ projectScope: "other", message: "foreign-activity" }];
  const overview = renderShell(s);
  assert.match(overview, /data-action="new-task" disabled>发起巡检/);
  for (const reportScreen of [false, true]) {
    const html = renderShell({ ...s, reportScreen });
    assert.ok(html.includes("&lt;failure&gt;") && html.includes("&lt;reason&gt;"));
    assert.ok(html.includes("1/2 项任务上报费用"));
    assert.ok(html.includes("已上报 1/2"));
    assert.equal(/<img src=x>|<failure>|<reason>|foreign-activity/.test(html), false);
  }
});

test("offset timestamps and unknown Agent states cannot hide or invent observations", () => {
  const item = task("offset", "running");
  item.observation = { events: [
    { stage: "model", state: "returned", durationMs: 0, observedAt: "2026-12-29T09:00:00+08:00" },
    { stage: "model", state: "error", durationMs: 80, observedAt: "2026-12-29T01:00:01Z" },
  ] };
  const s = state([item]);
  s.snapshot.generatedAt = "2026-12-29T09:00:00+08:00";
  const collab = { loaded: true, agents: [{ status: "online" }, { status: "offline" }, {}], runs: [] };
  const stats = overviewStats(s.snapshot, collab, now + 10000, 1);
  assert.equal(stats.worker.p95, 0);
  assert.equal(stats.worker.terminals, 1);
  assert.equal(stats.decision.online, 1);
});

test("pausing holds the displayed Agent count for that snapshot only, including a known zero", () => {
  const s = { ...state([]), reportScreen: true };
  const frozen = snapshot({ generatedAt: at });
  const pause = snapshot => renderShell({ ...s, pausedReport: { snapshot, reportTime: now } });
  const agent = n => `<dt>Agent 在线</dt><dd>${n}</dd>`;
  for (const n of [1, 0]) {
    const collab = { loaded: true, matchesSnapshot: x => x === frozen, runs: [],
      agents: [{ status: n ? "online" : "offline" }] };
    assert.ok(renderShell({ ...s, snapshot: frozen, collab }).includes(agent(n)));
    collab.agents = [];
    assert.ok(pause(frozen).includes(agent(n)));
    assert.ok(pause(s.snapshot).includes("<dt>引擎可用</dt>"));
  }
});

test("empty task costs and default ledger balances do not imply cost reports", () => {
  const s = state([task("missing", "skipped")]);
  for (const reportScreen of [false, true]) {
    const html = renderShell({ ...s, reportScreen });
    assert.ok(html.includes("今日新任务费用"));
    assert.ok(html.includes("暂无费用上报"));
    assert.doesNotMatch(html, /已上报 0\/|Agent 自报累计值/);
  }
  assert.match(renderShell(s), /Agent 账面累计值/);
});
