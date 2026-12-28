import assert from "node:assert/strict";
import test from "node:test";
import { snapshot, deferred } from "../apps/console/test/helpers/snapshot.mjs";
import { createWorkbenchController } from "../apps/console/public/workbench-controller.js";
import { overviewReports } from "../apps/console/public/workspace97-views.js";
import { renderShell } from "../apps/console/public/views.js";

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
    const html = renderShell({ ...state, collab: { loaded: true, agents: [], runs } });
    assert.equal(budget(html), "未采集");
    assert.ok(html.includes(`Run 阻塞 ${runs.length ? 1 : 0} · 待审批 ${runs.length ? 1 : 0}`));
    assert.doesNotMatch(html, /无预算告警|可能触及预算门禁/);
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
