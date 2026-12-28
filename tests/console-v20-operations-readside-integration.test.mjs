import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { workspaceRequests } from "../apps/console/public/v20/app/workspace-resources.js";
import { renderHealing } from "../apps/console/public/v20/domains/operations/index.js";
import { formatTime } from "../apps/console/public/v20/shared/view.js";

const ids = ["layout-paper-a", "layout-paper-b"];
const times = ["2026-03-02T01:23:00.000Z", "2026-03-03T10:45:00.000Z"];
const code = "BASELINE_NOT_REPRODUCED", reason = "基线检查未复现原失败";
const hash = (value) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const taskHref = (id) => "#tasks?task=" + id;

function pair() {
  const baseUrl = "https://paper.invalid", generation = "paper-v1", buildNumber = 4;
  const eventId = hash({ baseUrl, jobSegments: ["paper"], generation, buildNumber });
  const commitSha = "d".repeat(40), sourceId = "paper-ledger", result = "FAILURE";
  const fingerprint = hash({ command: "jenkins.failure.v1", payload: { commitSha, eventId, result, sourceId } });
  const source = { kind: "jenkins", sourceId, eventId, generation, jobName: "paper", buildNumber,
    buildUrl: baseUrl + "/job/paper/4/", repo: "fixture/paper", branch: "main", commitSha, result, observedAt: times[0] };
  const a = { task: { id: ids[0], type: "ci-failure", payload: { repo: source.repo, branch: source.branch,
    context: { source, ciJobUrl: source.buildUrl, commitSha, retryCount: 0 } } },
    title: "纸样构建", status: { taskId: ids[0], status: "failed" }, reconciliation: { status: "required" },
    triggerEvent: { fingerprint, count: 3, firstSeenAt: times[0], lastSeenAt: times[1] },
    result: { taskId: ids[0], success: false, action: "failed", error: { code, message: "内部纸样日志" } } };
  const b = structuredClone(a);
  b.task.id = ids[1]; b.status.taskId = ids[1]; b.task.payload.context.retryOf = ids[0];
  b.task.payload.context.retryCount = 1;
  delete b.triggerEvent; // Its retained result still names A, even though B is also marked failed.
  return [a,b];
}

function cells(html, id) {
  const matches = [...html.matchAll(/<tr\b[^>]*>([\s\S]*?)<\/tr>/g)].filter((m) => m[1].includes('href="' + taskHref(id) + '"'));
  assert.equal(matches.length, 1, "expected one task row " + id);
  const values = [...matches[0][1].matchAll(/<td\b[^>]*>([\s\S]*?)<\/td>/g)].map((m) => m[1].replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim());
  assert.equal(values.length, 4);
  return values;
}

function render(t) {
  const tasks = pair(), before = structuredClone(tasks);
  const fetch = t.mock.method(globalThis, "fetch", () => assert.fail("unexpected read"));
  const html = renderHealing({ tasks }, { taskHref });
  assert.deepEqual(tasks, before);
  assert.equal(fetch.mock.callCount(), 0);
  assert.doesNotMatch(html, /paper\.invalid|内部纸样日志|已复发|已执行\s*3\s*次|可自动重试|故障已恢复|修复已成功|已核实根因/);
  assert.ok(!html.includes(tasks[0].triggerEvent.fingerprint));
  return { html, a: cells(html, ids[0]), b: cells(html, ids[1]) };
}

test("registered healing list keeps its two own links, state, external reconciliation and existing read plan", (t) => {
  const {html, a, b} = render(t);
  assert.deepEqual([...html.matchAll(/href="#tasks\?task=(layout-paper-[ab])"/g)].map((m) => m[1]), ids);
  for (const row of [a,b]) {
    assert.match(row[2], /^failed\b/);
    assert.equal(row[3], "required");
  }
  assert.deepEqual(workspaceRequests({ page: "healing" }, {}).map((x) => x.action), ["autoloopRead"]);
});

test("one original row shows its source delivery count and both observation times only in the task cell", (t) => {
  const {a,b} = render(t), needle = "本来源已记录3次投递（含首次）";
  assert.equal(a[0].split(needle).length - 1, 1);
  for (const iso of times) assert.ok(a[0].includes(formatTime(iso)) || a[0].includes(iso));
  for (const other of [...a.slice(1), ...b]) {
    assert.ok(!other.includes(needle));
    for (const iso of times) assert.ok(!other.includes(formatTime(iso)) && !other.includes(iso));
  }
});

test("the same original row explains its own failure exactly once in the state cell, not as an external outcome", (t) => {
  const {a} = render(t);
  assert.equal(a[2].split("记录原因").length - 1, 1);
  for (const token of [code, reason]) {
    assert.equal(a[2].split(token).length - 1, 1);
    for (const other of [a[0],a[1],a[3]]) assert.ok(!other.includes(token));
  }
});

test("a failed retry of the same build neither takes its parent's reason nor inherits its source delivery count", (t) => {
  const {b} = render(t);
  assert.match(b[2], /记录原因.*未提供可识别的原因/);
  assert.doesNotMatch(b.join(" "), /本来源已记录|BASELINE_NOT_REPRODUCED|基线检查未复现原失败/);
  assert.equal(b[3], "required");
});
