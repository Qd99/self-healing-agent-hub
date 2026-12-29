import assert from "node:assert/strict";
import test from "node:test";
import { snapshot, deferred } from "../apps/console/test/helpers/snapshot.mjs";
import { createWorkbenchController } from "../apps/console/public/workbench-controller.js";
import { initialCollabState } from "../apps/console/public/collab-model.js";
import { createOps99Controller } from "../apps/console/public/ops99-controller.js";
import { createRnd98Controller } from "../apps/console/public/rnd98-controller.js";
import { consoleHref, parseConsoleRoute } from "../apps/console/public/console-route.js";
import { overviewReports } from "../apps/console/public/workspace97-views.js";
import { pages, renderShell } from "../apps/console/public/views.js";

test("digit reports and presentation use the same project, Shanghai days and cost observations", (t) => {
  const now = Date.parse("2026-06-01T17:00:00Z"); // 01:00 on June 2 in Shanghai.
  t.mock.method(Date, "now", () => now);
  const project = { id: "p", repo: "example/p", defaultBranch: "main" };
  function item(id, at, repo = project.repo) {
    return { title: id, task: { id, type: "ci-failure", payload: { repo }, metadata: { createdAt: at } },
      status: { status: "completed" }, diff: [], trace: [] };
  }
  const current = item("current", "2026-06-01T16:00:00Z");
  current.result = { cost: 0 };
  const past = item("previous", "2026-06-01T15:59:59Z");
  const unrelated = item("excluded", "2026-06-01T16:10:00Z", "example/other");
  const tasks = [current, past, unrelated, item("future", "2026-06-01T17:00:01Z")];
  const state = { view: "overview", mode: "live", days: 1, snapshot: snapshot({ project, tasks }) };
  const report = overviewReports(state);
  assert.match(report, /近 1 天共 1 项/);
  assert.match(report, /1\/1 项任务上报费用/);
  assert.match(report, /title="current"/);
  assert.doesNotMatch(report, /previous|excluded|future/);
  for (const presentation of ["legacy", "v20"]) {
    assert.ok(renderShell({ ...state, presentation }).includes(report));
    const screen = renderShell({ ...state, presentation, reportScreen: true });
    assert.ok(screen.includes(report));
    assert.match(screen, /id="report-close"/);
    assert.doesNotMatch(screen, /id="report-open"/);
  }
  assert.match(overviewReports({ ...state, days: 7 }), /近 7 天共 2 项/);
  assert.match(overviewReports({ ...state, days: 30 }), /1\/2 项任务上报费用/);
});

test("AI routes read the evaluation ledger and the selected evaluation job in the active session", async () => {
  const state = { view: "ai-evaluations", mode: "live", snapshot: snapshot({ storage: { status: "read-only" } }) };
  const requests = [];
  const job = { id: "job-1", kind: "evaluation", profile: "offline", state: "completed" };
  const sample = { caseId: "paired-case", trial: 1, baseline: "pass", candidate: "fail",
    baselineMs: 0, candidateMs: 77, baselineTokens: 6, candidateTokens: null, baselineMicros: 0, candidateMicros: 2 };
  const pending = deferred();
  let jobRead = Promise.resolve({ ...job, result: { samples: [sample] } });
  const api = {
    async readWorkbench(kind, params) {
      requests.push([kind, params]);
      return { items: [{ kind: "evaluation", key: "experiment", version: 1, payload: {
        title: "离线实验", samples: [sample], datasetDigest: "a".repeat(64),
      } }], page: 1, total: 1, pageCount: 1 };
    },
    async readAdvanced(kind, params) {
      requests.push([kind, params]);
      if (kind === "profiles") return { enabled: true, profiles: [] };
      if (kind === "jobs") return { items: [job], total: 1, page: 1, pageCount: 1 };
      assert.equal(kind, "job");
      assert.equal(params.id, job.id);
      return jobRead;
    },
  };
  const ctrl = createWorkbenchController({ state, api, render() {} });
  await ctrl.sync(true);
  assert.equal(requests[0][0], "records");
  assert.equal(requests[0][1].kind, "evaluation");
  assert.match(renderShell(state), /paired-case/);
  state.view = "ai-metrics";
  await ctrl.sync(true);
  assert.deepEqual(requests.slice(1).map(r => r[0]), ["profiles", "jobs"]);
  const select = () => ctrl.handleClick({}, { dataset: { action: "adv-job", id: job.id } });
  select();
  await new Promise(resolve => setImmediate(resolve));
  const html = renderShell(state);
  assert.match(html, /6 \/ 未采集/);
  assert.match(html, /0 \/ 77/);
  assert.match(html, /0 \/ 2/);
  assert.doesNotMatch(html, /adv-enqueue-form/);
  jobRead = pending.promise;
  select();
  state.snapshot = { ...state.snapshot, csrfToken: "test-only-new-session" };
  pending.resolve({ ...job, result: { samples: [sample] } });
  await new Promise(resolve => setImmediate(resolve));
  assert.doesNotMatch(renderShell(state), /paired-case/);
});

test("overview separates reported Run states from the unavailable budget alert source", () => {
  const state = { view: "overview", mode: "live", snapshot: snapshot() };
  const unloaded = renderShell(state);
  const budget = html => /<span>预算告警<\/span><strong>([^<]+)<\/strong>/.exec(html)?.[1];
  assert.equal(budget(unloaded), "未采集");
  assert.ok(unloaded.includes("Run 状态未读取"));
  for (const runs of [[], [{ status: "blocked" }, { status: "waiting_approval" }, { status: "completed" }]]) {
    const collab = { ...initialCollabState(state.snapshot), loaded: true, agents: [], runs };
    const html = renderShell({ ...state, collab });
    assert.equal(budget(html), "未采集");
    assert.ok(html.includes(`Run 阻塞 ${runs.length ? 1 : 0} · 待审批 ${runs.length ? 1 : 0}`));
    assert.doesNotMatch(html, /无预算告警|可能触及预算门禁/);
    const next = renderShell({ ...state, collab, snapshot: snapshot({ csrfToken: "next-session" }) });
    assert.ok(next.includes("Run 状态未读取"));
    assert.doesNotMatch(next, /Run 阻塞 \d/);
  }
});

test("AI指标 reads scoped Worker samples even without advanced evaluation jobs", async () => {
  const at = "2026-06-01T10:00:00Z";
  function event(sequence, stage, state, fields, observedAt = at) {
    return { sequence, attempt: "lease", workerId: "sample-worker", stage, state, observedAt, ...fields };
  }
  function task(id, events, cost, repo = "test/repository") {
    return { task: { id, payload: { repo } }, observation: { events }, result: { cost } };
  }
  const tasks = [task("sample", [
    event(1, "model", "start", { durationMs: 1000 }),
    event(2, "model-usage", "observed", { usage: { cached: 0, input: 10 } }),
    event(3, "model", "returned", { durationMs: 0 }),
    event(4, "model", "error", { durationMs: 10 }),
    event(5, "model-usage", "observed", { usage: { input: 7 } }, "2026-05-02T10:00:00Z"),
    event(6, "model", "returned", {}),
    event(7, "checks", "completed", { durationMs: 2000 }),
  ], 0), task("silent", [], null)];
  const foreign = task("foreign", [event(1, "model-usage", "observed", { usage: { total: 999991 } })], 999992, "test/other");
  const conflict = { ...foreign, task: { id: "bound", payload: { repo: "test/repository" } }, deliveryBinding: { projectScope: "other" } };
  const state = { view: "ai-metrics", mode: "live", snapshot: snapshot({ tasks: [...tasks, foreign, conflict], generatedAt: at }) };
  const ctrl = createWorkbenchController({ state, api: { async readAdvanced() { return { enabled: false }; } }, render() {} });
  await ctrl.sync(true);
  const read = () => renderShell(state);
  const measure = (html, label) => html.split("<dt>" + label + "</dt><dd>")[1]?.split("</dd>")[0];
  let html = read();
  assert.equal(measure(html, "输入 Token"), "17（2 条上报）");
  assert.equal(measure(html, "输出 Token"), "未采集");
  assert.equal(measure(html, "缓存 Token"), "0（1 条上报）");
  assert.equal(measure(html, "合计 Token"), "未采集");
  assert.equal(measure(html, "平均模型延迟"), "5 ms（2 条上报）");
  assert.equal(measure(html, "调用开始事件"), "1");
  assert.equal(measure(html, "Worker 调用费用"), "未采集");
  assert.equal(measure(html, "快照任务费用"), "0（已上报 1/2）");
  assert.ok(html.includes("2026-05-02") && html.includes("2026-06-01"));
  assert.doesNotMatch(html, /999991|999992|生产调用用量待接入/);
  assert.equal(ctrl.handleChange({ target: { id: "worker-usage-range", value: "1" } }), true);
  assert.equal(measure(read(), "输入 Token"), "10（1 条上报）");
  state.snapshot = snapshot({ project: { id: "other", repo: "test/elsewhere" }, tasks });
  html = read();
  for (const label of ["输入 Token", "平均模型延迟", "调用开始事件", "快照任务费用"])
    assert.equal(measure(html, label), "未采集");
  assert.doesNotMatch(renderShell({ ...state, mode: "demo" }), /aria-label="Worker 模型观测"/);
});

test("public evaluation links and sibling tabs keep the approved hashes", async () => {
  for (const alias of ["eval", "ai-evaluations"]) {
    const route = parseConsoleRoute(`#${alias}?samples=regression`, pages);
    assert.equal(route.view, "ai-evaluations");
    assert.equal(consoleHref({ view: route.view, consoleRoute: route }), "#eval?samples=regression");
  }
  for (const [view, links] of [["tests", ["tests", "eval"]], ["ai-metrics", ["metrics", "ai-metrics"]]]) {
    const html = renderShell({ view, snapshot: snapshot(), mode: "live" });
    const tabs = html.match(/<nav[^>]+aria-label="关联页面"[\s\S]*?<\/nav>/)?.[0] || "";
    for (const link of links) assert.ok(tabs.includes(`href="#${link}"`));
  }
});

test("visible monitoring tabs keep their public selection without opening a second workspace", () => {
  const state = { view: "metrics", mode: "live", snapshot: snapshot(), consoleRoute: parseConsoleRoute("#metrics", pages) };
  const html = renderShell(state);
  for (const tab of ["panels", "alert-rules"]) {
    assert.equal(html.split('data-tab="' + tab + '"').length - 1, 1);
    const href = consoleHref({ ...state, workbench: { view: "metrics", tab } });
    assert.equal(href, "#metrics?tab=" + tab);
    assert.equal(parseConsoleRoute(href, pages).workbench.tab, tab);
  }
  const workbench = { view: "metrics", tab: "metrics", metric: "memory", range: "6h", namespace: "local" };
  const href = consoleHref({ ...state, workbench });
  assert.deepEqual(parseConsoleRoute(href, pages).workbench, { tab: "metrics", metric: "memory", range: "6h" });
  assert.ok(!href.includes("local"));
});

for (const [hash, create, key, field, value] of [
  ["#metrics?days=30", createOps99Controller, "ops99", "rangeDays", 30],
  ["#tests?outcome=fail", createRnd98Controller, "rnd98", "resultFilter", "fail"],
]) {
  test(hash + " survives binding the first snapshot and reloading a session", async () => {
    const consoleRoute = parseConsoleRoute(hash, pages);
    const state = { mode: "live", view: consoleRoute.view, consoleRoute, snapshot: null };
    const api = {
      async superagentAgents() { return { agents: [] }; },
      async superagentRuns() { return { runs: [] }; },
      async readAdvanced() { return { enabled: false }; },
    };
    const ctrl = create({ state, api, render() {} });
    state[key][field] = value;
    for (const session of ["first", "second"]) {
      const previous = state[key];
      state.snapshot = snapshot({ csrfToken: session });
      await ctrl.sync();
      assert.notEqual(state[key], previous);
      assert.equal(state[key][field], value);
    }
  });
}

test("pausing the report freezes incoming data and keeps period choices usable until resume", async (t) => {
  const { createWorkspace97Controller } = await import("../apps/console/public/workspace97-controller.js");
  const now = Date.parse("2026-06-10T12:00:00Z");
  t.mock.method(Date, "now", () => now);
  const project = { id: "test", repo: "example/p", defaultBranch: "main" };
  const item = { title: "today", task: { id: "a", payload: { repo: project.repo }, metadata: { createdAt: new Date(now).toISOString() } }, status: { status: "completed" } };
  const state = { mode: "live", view: "overview", reportScreen: true, days: 1, snapshot: snapshot({ project, tasks: [item] }) };
  let resumed = 0;
  const ctrl = createWorkspace97Controller({ state, render() {}, refreshReport() { resumed++; } });
  const click = () => ctrl.handleClick({}, { dataset: { action: "ws97-report-pause" } });
  assert.match(renderShell(state), /暂停刷新/);
  click();
  state.snapshot = snapshot({ project, tasks: [] });
  state.days = 7;
  assert.match(renderShell(state), /恢复刷新/);
  assert.match(renderShell(state), /近 7 天共 1 项/);
  click();
  assert.equal(resumed, 1);
  assert.match(renderShell(state), /近 7 天共 0 项/);
});

test("browser history keeps local filter text per entry without sharing it in URLs or persisted state", async () => {
  const { createFilterHistory } = await import("../apps/console/public/console-route.js");
  const history = { state: null, replaceState(next) { this.state = next; } };
  const entries = createFilterHistory(history);
  const workbench = { view: "ai-evaluations", tab: "evaluation", scope: "project", query: "local-only" };
  entries.save(workbench);
  const first = history.state;
  assert.ok(first);
  assert.ok(!JSON.stringify(first).includes("local-only"));
  history.state = null;
  entries.save({ ...workbench, query: "second" });
  assert.equal(entries.restore(workbench).query, "second");
  history.state = first;
  assert.equal(entries.restore(workbench).query, "local-only");
  assert.equal(entries.restore({ ...workbench, scope: "new-project" }), undefined);
  entries.clear();
  assert.equal(entries.restore(workbench), undefined);
});
