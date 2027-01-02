import test from "node:test";
import assert from "node:assert/strict";
import { setImmediate as flush } from "node:timers/promises";
import { createRnd98Controller } from "../apps/console/public/rnd98-controller.js";
import { renderTrace98 } from "../apps/console/public/rnd98-views.js";

const scope = JSON.stringify(["p", "org/p"]);
const task = { id: "quality-task", scope, title: "修复轨迹退化", status: "open", alert: "firing", policyId: "policy", openedAt: "2027-01-01T00:00:00Z", evidence: [] };
const sha = "a".repeat(40);
function setup(t, overrides = {}) {
  t.mock.method(globalThis, "FormData", function(form) { return new Map(Object.entries(form.fields || {})); });
  const state = { mode: "live", view: "trace", pendingAction: "", snapshot: { project: { id: "p", repo: "org/p" }, csrfToken: "s", tasks: [] } };
  const writes = [], notices = [];
  const controller = createRnd98Controller({ state, render() {}, toast: (message, tone) => notices.push([message, tone]), api: {
    async readAdvanced() { return { tasks: [structuredClone(task)], runs: [], activity: [] }; },
    async writeAdvanced(kind, body) { writes.push([kind, body]); return { task: { ...task, status: "monitoring", merge: { commitSha: body.commitSha } } }; }, ...overrides,
  }, async runMutation(key, request, options) {
    if (!options.isCurrent()) return;
    try { options.onSuccess?.(await request()); } catch (error) { options.onError?.(error); }
  } });
  const open = (id = task.id) => controller.handleClick(null, { dataset: { action: "rnd98-merge-open", id } });
  const submit = (fields = {}, context = state.rnd98.mergeIntent?.token) => controller.handleSubmit({ preventDefault() {}, target: { id: "rnd98-merge-form", dataset: { context }, fields: { qualityTaskId: task.id, commitSha: sha, confirm: "on", ...fields }, checkValidity: () => true } });
  return { state, controller, writes, notices, open, submit };
}

test("Trace exposes quality tasks even without a selected Worker run and posts exact merge receipt", async t => {
  const f = setup(t); await f.controller.sync();
  assert.match(renderTrace98(f.state), /修复轨迹退化/);
  f.open(); assert.match(renderTrace98(f.state), /rnd98-merge-form/);
  f.submit(); await flush();
  assert.deepEqual(f.writes[0], ["trace-quality/merged", { projectId: "p", repo: "org/p", id: task.id, commitSha: sha }]);
  assert.match(renderTrace98(f.state), /监测中|待验/);
  assert.equal(f.notices.some(([message]) => /修复已通过|验收通过/.test(message)), false);
});

test("merge form fields cannot shadow the DOM form.id used by upstream delegates", async t => {
  const f = setup(t); await f.controller.sync(); f.open();
  const html = renderTrace98(f.state); assert.doesNotMatch(html, /<input[^>]*name="id"/);
  assert.match(html, /name="qualityTaskId"/);
});

test("no candidate, no confirmation, bad SHA and wrong task cannot write", async t => {
  const f = setup(t); await f.controller.sync(); f.submit();
  f.open("missing"); f.submit(); f.open();
  for (const fields of [{ confirm: "" }, { commitSha: "short" }, { qualityTaskId: "other" }]) f.submit(fields);
  await flush(); assert.equal(f.writes.length, 0);
});

test("refreshed quality candidate expires the previous form", async t => {
  const f = setup(t); await f.controller.sync(); f.open(); const token = f.state.rnd98.mergeIntent?.token;
  await f.controller.sync(true); f.submit({}, token); await flush(); assert.equal(f.writes.length, 0);
});

test("cross-project candidate and stale form cannot be submitted", async t => {
  const f = setup(t); await f.controller.sync();
  f.state.rnd98.quality.tasks[0].scope = JSON.stringify(["other", "org/p"]); f.open(); f.submit();
  assert.equal(f.writes.length, 0);
  f.state.rnd98.quality.tasks[0].scope = scope; f.open();
  const token = f.state.rnd98.mergeIntent?.token; f.state.snapshot.project.repo = "org/other";
  f.submit({}, token); await flush(); assert.equal(f.writes.length, 0);
});

test("merge success waits for matching backend task and SHA", async t => {
  let resolve; const f = setup(t, { writeAdvanced: () => new Promise(done => { resolve = done; }) });
  await f.controller.sync(); f.open(); f.submit();
  assert.equal(f.notices.some(([, tone]) => tone === "success"), false);
  resolve({ task: { ...task, status: "monitoring", merge: { commitSha: "b".repeat(40) } } }); await flush();
  assert.equal(f.notices.some(([, tone]) => tone === "success"), false);
  assert.match(renderTrace98(f.state), /回执.*待核/);
});

test("backend merge conflict is visible and never becomes success", async t => {
  const f = setup(t, { async writeAdvanced() { throw Object.assign(Error("已记录其他合并提交"), { code: "TRACE_MERGE_CONFLICT", status: 409 }); } });
  await f.controller.sync(); f.open(); f.submit(); await flush();
  assert.match(renderTrace98(f.state), /TRACE_MERGE_CONFLICT.*已记录其他合并提交/);
  assert.equal(f.notices.some(([, tone]) => tone === "success"), false);
});

test("late merge response after project switch cannot report success", async t => {
  let resolve; const f = setup(t, { writeAdvanced: () => new Promise(done => { resolve = done; }) });
  await f.controller.sync(); f.open(); f.submit();
  f.state.snapshot.project = { id: "other", repo: "org/p" }; f.controller.reset();
  resolve({ task: { ...task, status: "monitoring", merge: { commitSha: sha } } }); await flush();
  assert.equal(f.notices.some(([, tone]) => tone === "success"), false);
  assert.equal(f.state.rnd98.mergeReceipt, null);
});

test("duplicate merge submit and refresh during pending write cannot overwrite its receipt", async t => {
  let resolve, reads = 0, writes = 0;
  const f = setup(t, { readAdvanced: async () => { reads++; return { tasks: [structuredClone(task)], runs: [] }; },
    writeAdvanced: () => { writes++; return new Promise(done => { resolve = done; }); } });
  await f.controller.sync(); f.open(); f.submit(); f.submit(); await f.controller.sync(true);
  assert.equal(writes, 1); assert.equal(reads, 1);
  resolve({ task: { ...task, status: "monitoring", merge: { commitSha: sha } } }); await flush();
  assert.equal(f.state.rnd98.quality.tasks[0].status, "monitoring");
});

for (const blocked of ["demo", "auth", "readonly", "busy", "monitoring", "closed"]) test("merge cannot write in " + blocked, async t => {
  const f = setup(t); await f.controller.sync(); f.open();
  if (blocked === "demo") f.state.mode = "demo";
  if (blocked === "auth") f.state.authRequired = true;
  if (blocked === "readonly") f.state.snapshot.storage = { status: "read-only" };
  if (blocked === "busy") f.state.pendingAction = "other";
  if (["monitoring", "closed"].includes(blocked)) f.state.rnd98.quality.tasks[0].status = blocked;
  f.submit(); await flush(); assert.equal(f.writes.length, 0);
});
