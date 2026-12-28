import assert from "node:assert/strict";
import test from "node:test";
import { renderHealing } from "../apps/console/public/v20/domains/healing/index.js";
import { workspaceRequests } from "../apps/console/public/v20/app/workspace-resources.js";

const labels = {
  BASELINE_NOT_REPRODUCED: "基线检查未复现原失败",
  MODEL_NO_CANDIDATE: "未产生候选改动",
  BASE_MOVED: "原基线分支已变化",
};
const entries = Object.entries(labels);
const reasonMissing = "未提供可识别的原因";
const taskHref = (id) => "#tasks?task=" + id;
const failure = (code) => ({
  success: false, action: "failed", error: { code, message: "纸张内部诊断", retriable: true },
  logs: ["仅供原始记录的纸张备注", "https://paper.invalid/unpublished"],
});
const task = (id, status, result) => ({
  task: { id, type: "format-error", payload: { notes: "普通夹具负载" } },
  title: "纸张校对", status: { status, message: "同一条处理消息" },
  reconciliation: { status: "required" }, result: result === undefined ? undefined : { taskId: id, ...result },
});
const render = (tasks) => renderHealing({ tasks }, { taskHref });
function dataRow(html, id) {
  const match = [...html.matchAll(/<tr>([\s\S]*?)<\/tr>/g)].filter((m) => m[1].includes('href="' + taskHref(id) + '"'));
  assert.equal(match.length, 1, "one row for " + id);
  return match[0][1].replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
}
function noDiagnostics(html) {
  assert.doesNotMatch(html, /纸张内部诊断|原始记录的纸张备注|paper\.invalid|普通夹具负载|已核实根因|可自动重试/);
}

test("existing healing navigation, row order, status, external result and hundred-row cutoff remain unchanged", (t) => {
  const requests = t.mock.method(globalThis, "fetch", () => assert.fail("unexpected fetch"));
  const tasks = Array.from({ length: 101 }, (_, i) => task("paper-" + i, "completed", { action: "done", success: true }));
  const before = structuredClone(tasks), html = render(tasks);
  for (const heading of ["任务", "类型", "当前状态", "外部结果"]) assert.ok(html.includes(">" + heading + "</th>"), heading);
  assert.deepEqual([...html.matchAll(/href="#tasks\?task=(paper-\d+)"/g)].map((m) => m[1]), tasks.slice(0, 100).map((x) => x.task.id));
  assert.match(dataRow(html, "paper-0"), /completed.*required/);
  const emptySnapshot = render([]);
  assert.match(emptySnapshot, /没有任务记录|没有已登记任务|暂无任务记录/);
  assert.match(emptySnapshot, /无法核对|未提供.*关联|无法核实|未核验/);
  assert.doesNotMatch(emptySnapshot, /当前项目没有修复任务/);
  assert.deepEqual(workspaceRequests({ page: "healing" }, { tasks }).map((x) => x.action), ["autoloopRead"]);
  assert.equal(requests.mock.callCount(), 0);
  assert.deepEqual(tasks, before);
});

test("each failed task shows only its own recorded stable code and explanation despite identical title and status", () => {
  const tasks = entries.map(([code], i) => task("failed-" + i, "failed", failure(code)));
  const html = render(tasks);
  assert.ok(html.includes("记录原因"));
  for (const [i, [code, description]] of entries.entries()) {
    const row = dataRow(html, "failed-" + i);
    assert.ok(row.includes(code) && row.includes(description), "expected " + code + " on row " + i);
    for (const [other, explanation] of entries) {
      if (other !== code) assert.ok(!row.includes(other) && !row.includes(explanation));
    }
    assert.match(row, /failed/);
    assert.match(row, /required/);
  }
  noDiagnostics(html);
});

test("a failed task with missing, unknown or conflicting evidence has an explicit unknown reason, not a guessed one", () => {
  const rows = [undefined, failure("PAPER_OTHER"), { ...failure("BASE_MOVED"), success: true },
    { ...failure("MODEL_NO_CANDIDATE"), action: "skipped" }, { ...failure("BASE_MOVED"), error: {} }];
  const tasks = rows.map((result, i) => {
    const entry = task("unknown-" + i, "failed", result);
    entry.status.message = "BASELINE_NOT_REPRODUCED";
    return entry;
  });
  const html = render(tasks);
  for (const entry of tasks) {
    const row = dataRow(html, entry.task.id);
    assert.ok(row.includes(reasonMissing), entry.task.id + ": " + row);
    assert.doesNotMatch(row, /PAPER_OTHER|BASE_MOVED|MODEL_NO_CANDIDATE|BASELINE_NOT_REPRODUCED/);
  }
  noDiagnostics(html);
});

test("a nonfailed task does not inherit a failure annotation or retry advice from retained result data", () => {
  const html = render([task("finished", "completed", failure("BASE_MOVED")), task("remaining", "pending", failure("MODEL_NO_CANDIDATE"))]);
  for (const id of ["finished", "remaining"]) {
    const row = dataRow(html, id);
    assert.doesNotMatch(row, /原基线分支已变化|未产生候选改动|BASE_MOVED|MODEL_NO_CANDIDATE|未提供可识别的原因/);
  }
  noDiagnostics(html);
});

for (const binding of ["different", "missing"]) {
  test("recorded failure identity: " + binding + " result taskId cannot explain this row", () => {
    const recorded = failure("BASE_MOVED");
    const bound = task("paper-bound", "failed", recorded);
    const unbound = task("paper-other", "failed", recorded);
    if (binding === "different") unbound.result.taskId = "archived-paper";
    else delete unbound.result.taskId;
    const html = render([bound, unbound]);
    const correct = dataRow(html, "paper-bound"), unknown = dataRow(html, "paper-other");
    assert.match(correct, /记录原因.*原基线分支已变化.*BASE_MOVED/);
    assert.ok(unknown.includes(reasonMissing), binding + ": " + unknown);
    assert.doesNotMatch(unknown, /BASE_MOVED|原基线分支已变化|archived-paper/);
    noDiagnostics(html);
  });
}
