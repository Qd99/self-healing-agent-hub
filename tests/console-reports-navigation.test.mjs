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
