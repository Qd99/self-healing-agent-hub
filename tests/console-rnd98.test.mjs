import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { createDemoSnapshot } from "../apps/console/public/data.js";
import {
  deliveryGate, failureGroups, initialRnd98State, jenkinsFailureGroups,
  slowSpanIds, spanKind, testSummary, traceSpans, visibleSpans,
} from "../apps/console/public/rnd98-model.js";
import {
  renderDelivery98, renderJenkins98, renderTests98, renderTrace98,
} from "../apps/console/public/rnd98-views.js";

const NOW = Date.parse("2026-12-28T10:00:00Z");
function state(view = "trace") {
  return { mode: "demo", snapshot: createDemoSnapshot(NOW),
    rnd98: initialRnd98State(), traceSelected: "", traceTab: "waterfall",
    traceSpan: "", traceQuery: "", traceSpanQuery: "", traceStatus: "all",
    traceOnlyAnomaly: false, traceCollapsed: {}, view, workbench: null,
    jenkinsWorkspace: null, jenkinsQuery: "", jenkinsStatus: "all",
    jenkinsPage: 1, jenkinsPageSize: 10, pendingAction: "", authRequired: false };
}

test("trace spans fall back to steps, slow + kind filters work", () => {
  const s = state();
  const { spans, total, source } = traceSpans(s.snapshot.tasks[0]);
  assert.equal(source, "steps");
  assert.ok(spans.length >= 1);
  assert.ok(slowSpanIds(spans, total).size >= 1);
  assert.equal(spanKind("model"), "model");
  assert.equal(spanKind("candidate-checks"), "checks");
  assert.ok(visibleSpans(spans, total, "slow").length >= 1);
  const html = renderTrace98(s);
  for (const text of ["运行", "慢调用", "Trace 质量", "完整全链路", "r98-mobilebar"])
    assert.match(html, new RegExp(text));
  s.rnd98.traceSpanId = spans[0].id;
  assert.match(renderTrace98(s), /‹ 返回/);
});

test("tests summary, failure groups, rerun + legacy workspace", () => {
  const job = { id: "j1", profile: "unit", kind: "test", state: "failed",
    result: { run: { results: [
      { id: "auth/login", result: "pass", attempt: 1, durationMs: 10 },
      { id: "auth/logout", result: "fail", attempt: 1, durationMs: 20, assertion: true },
      { id: "billing/charge", result: "error", attempt: 1, durationMs: 5 },
      { id: "billing/refund", result: "skip", attempt: 1 },
    ] } } };
  const summary = testSummary(job);
  assert.equal(summary.passRate, 33);
  assert.equal(summary.failed, 2);
  assert.equal(summary.coverage, null);
  assert.deepEqual(failureGroups(job).map((g) => g.key), ["auth", "billing"]);
  const s = state("tests");
  s.mode = "live";
  s.rnd98.jobs = { items: [job] };
  s.rnd98.jobsState = "ready";
  s.rnd98.job = job;
  s.rnd98.jobId = "j1";
  const html = renderTests98(s);
  for (const text of ["通过率", "覆盖率未采集", "失败分组", "重跑", "完整测试工作区"])
    assert.match(html, new RegExp(text));
});

test("delivery gate is honest: no promote without deploy receipt", () => {
  const gate = deliveryGate({
    target: { prNumber: 12, headCommitSha: "a".repeat(40) },
    ci: { state: "passed" },
  });
  assert.equal(gate.passed, 3);
  assert.equal(gate.canPromote, false);
  assert.match(gate.blockedReason, /未接可信部署回执/);
  const html = renderDelivery98(state("delivery"));
  for (const text of ["PR 与 CI", "核验记录", "r98-mobilebar"])
    assert.match(html, new RegExp(text));
});

test("jenkins summary, failure groups, log + legacy workspace", () => {
  const builds = [
    { number: 3, timestampMs: 3, result: "FAILURE", building: false,
      stages: [{ id: "a", name: "Test", status: "FAILED", durationMs: 100 }] },
    { number: 2, timestampMs: 2, result: "SUCCESS", building: false,
      stages: [{ id: "a", name: "Test", status: "SUCCESS", durationMs: 90 }] },
  ];
  assert.deepEqual(jenkinsFailureGroups(builds).map((g) => [g.key, g.count]),
    [["Test", 1]]);
  const s = state("jenkins");
  s.mode = "live";
  s.jenkinsWorkspace = { tab: "overview", part: "logs", runtime: {},
    job: { jobName: "hub/main" }, selection: null, detail: null,
    builds: { state: "ready", jobName: "hub/main", items: builds } };
  const html = renderJenkins98(s);
  for (const text of ["hub/main", "失败分组", "构建 #3", "查看日志", "完整 Jenkins"])
    assert.match(html, new RegExp(text));
});

test("readable type + thumb rules in CSS", async () => {
  const css = await readFile(
    new URL("../apps/console/public/rnd98.css", import.meta.url), "utf8");
  assert.match(css, /\.r98-page \{[^}]*font-size: 13\.5px; line-height: 1\.55/);
  assert.doesNotMatch(css, /font-weight: (?!400|600)/);
  assert.match(css, /@media \(max-width: 900px\) \{[\s\S]*\.r98-chip \{ min-height: 44px/);
  assert.match(css, /\.r98-mobilebar button \{[^}]*min-height: 56px/);
  assert.match(css, /\.r98-drawer \{ position: fixed; inset: 0/);
  assert.match(css, /@media \(max-width: 900px\)/);
});
