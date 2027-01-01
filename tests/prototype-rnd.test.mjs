import test from "node:test";
import assert from "node:assert/strict";
import { setImmediate as flush } from "node:timers/promises";
import { createRnd98Controller } from "../apps/console/public/rnd98-controller.js";
import { initialRnd98State } from "../apps/console/public/rnd98-model.js";
import { renderTests98, renderTrace98 } from "../apps/console/public/rnd98-views.js";

function setup(t, api = {}) {
  t.mock.method(globalThis, "FormData", function (form) { return new Map(Object.entries(form.fields || {})); });
  const state = { mode: "live", view: "tests", pendingAction: "",
    snapshot: { project: { id: "p", repo: "org/p" }, csrfToken: "session", tasks: [] },
    workbench: null, rnd98: initialRnd98State() };
  const writes = [];
  const controller = createRnd98Controller({ state, api: {
    readAdvanced: async (kind, query) => kind === "profiles" ? { enabled: true, profiles: [{ id: "unit", kind: "test" }] }
      : kind === "job" ? { id: query.id, profile: "unit", kind: "test", state: "queued" }
      : { items: [], page: query.page, pageCount: 3 },
    writeAdvanced: async (kind, body) => { writes.push({ kind, body }); return { id: "new", profile: body.profile }; }, ...api,
  }, render() {}, toast() {}, async runMutation(key, request, options) {
    if (options.isCurrent && !options.isCurrent()) return;
    try { const result = await request(); options.onSuccess?.(result); return result; }
    catch (error) { options.onError?.(error); }
  } });
  const click = (action, data = {}) => controller.handleClick(null, { dataset: { action, ...data } });
  const submit = (id, fields = {}) => controller.handleSubmit({ target: { id, fields, checkValidity: () => Boolean(fields.confirm) }, preventDefault() {} });
  return { state, controller, writes, click, submit };
}

test("prototype R&D exposes final trace and tests tabs without losing native workspaces", t => {
  const { state } = setup(t);
  for (const label of ["Trace 列表", "瀑布图", "服务依赖图", "完整全链路"])
    assert.ok(renderTrace98({ ...state, view: "trace" }).includes(label), label);
  for (const label of ["运行列表", "失败用例", "覆盖率 / Flaky", "智能测试台", "完整测试工作区"])
    assert.ok(renderTests98(state).includes(label), label);
});

test("smart testing only offers fixed profiles; unsupported #122 actions are disabled", async t => {
  const { state, controller, click, writes } = setup(t);
  await controller.sync();
  click("rnd98-tests-view", { value: "smart" });
  const html = renderTests98(state);
  assert.match(html, /rnd98-enqueue-form/);
  assert.match(html, /value="unit"/);
  for (const label of ["影响分析选测", "Planner", "Generator", "Healer", "Flaky 自动隔离", "失败归因", "视觉回归", "条件重试"])
    assert.ok(html.includes(label), label);
  assert.match(html, /disabled[^>]*>批准修复/);
  assert.match(html, /disabled[^>]*>接受并更新基线/);
  assert.match(html, /disabled[^>]*>保存策略/);
  assert.doesNotMatch(html, /演示数据|模拟运行|已批准|已生效/);
  assert.deepEqual(writes, []);
});

test("jobs use backend pagination and refresh selected report", async t => {
  const reads = [];
  const { state, controller, click } = setup(t, { readAdvanced: async (kind, params) => {
    reads.push([kind, params]);
    return kind === "profiles" ? { enabled: true, profiles: [] }
      : kind === "job" ? { id: params.id, profile: "unit", state: "completed" }
      : { items: [], page: params.page, pageCount: 3 };
  } });
  await controller.sync();
  click("rnd98-jobs-page", { value: "2" }); await flush();
  assert.ok(reads.some(([kind, params]) => kind === "jobs" && params.page === 2));
  click("rnd98-job", { id: "j" }); await flush();
  state.rnd98.job.state = "running";
  await controller.sync(true);
  assert.equal(state.rnd98.job.state, "completed");
});

test("rerun requires explicit confirmation, writable session, correct test kind and candidate", async t => {
  const { state, writes, submit } = setup(t);
  const r = state.rnd98;
  Object.assign(r, { jobId: "j", jobState: "ready", job: { id: "j", profile: "qa", kind: "red-green", binding: { taskId: "candidate" } } });
  submit("rnd98-rerun-form"); await flush();
  assert.equal(writes.length, 0);
  submit("rnd98-rerun-form", { confirm: "on" }); await flush();
  assert.equal(writes.length, 0, "missing current candidate must be refused");
  state.snapshot.tasks.push({ task: { id: "candidate" }, title: "candidate", proposal: { version: 2, candidate: {} }, approvalFlow: {} });
  submit("rnd98-rerun-form", { confirm: "on" }); await flush();
  assert.equal(writes[0]?.body.taskId, "candidate");
  assert.equal(writes[0]?.kind, "enqueue");
  assert.ok(writes[0]?.body.requestId);
});

test("enqueue intent reuses idempotency key after an unknown response and blocks concurrent submit", async t => {
  let reject, calls = [];
  const { state, submit } = setup(t, { writeAdvanced: (kind, body) => {
    calls.push(body); return new Promise((resolve, fail) => { reject = fail; });
  } });
  state.rnd98.profiles = { enabled: true, profiles: [{ id: "unit", kind: "test" }] };
  const fields = { confirm: "on", profile: "unit" };
  submit("rnd98-enqueue-form", fields); submit("rnd98-enqueue-form", fields);
  assert.equal(calls.length, 1);
  reject(Error("response lost")); await flush();
  submit("rnd98-enqueue-form", fields);
  assert.equal(calls.length, 2);
  assert.equal(calls[0].requestId, calls[1].requestId);
  reject(Error("response lost")); await flush();
});

test("read-only, pending, disabled and unauthenticated states cannot enqueue", async t => {
  const { state, writes, submit } = setup(t);
  state.rnd98.profiles = { enabled: true, profiles: [{ id: "unit", kind: "test" }] };
  const fields = { confirm: "on", profile: "unit" };
  state.snapshot.storage = { status: "read-only" }; submit("rnd98-enqueue-form", fields);
  state.snapshot.storage = null; state.pendingAction = "other"; submit("rnd98-enqueue-form", fields);
  state.pendingAction = ""; state.authRequired = true; submit("rnd98-enqueue-form", fields);
  await flush(); assert.equal(writes.length, 0);
});

test("queued work without a Runner report never becomes zero failures or a measured pass rate", t => {
  const { state } = setup(t);
  Object.assign(state.rnd98, { jobId: "queued", jobState: "ready", job: { id: "queued", profile: "unit", kind: "test", state: "queued" } });
  const html = renderTests98(state);
  assert.match(html, /尚无执行报告/);
  assert.equal(html.includes("失败 0/0"), false);
  assert.equal(html.includes(">0%"), false);
});

test("all case attempts stay reachable after the first thirty rows", t => {
  const { state, click } = setup(t);
  Object.assign(state.rnd98, { jobId: "many", jobState: "ready", job: { id: "many", profile: "unit", kind: "test",
    result: { run: { results: Array.from({ length: 35 }, (_, i) => ({ id: `case-${i}`, attempt: 1, result: "pass" })) } } } });
  assert.doesNotMatch(renderTests98(state), /data-id="run:case-34:1"/);
  click("rnd98-cases-page", { value: "2" });
  assert.match(renderTests98(state), /data-id="run:case-34:1"/);
});

test("existing test operations open their workspace and delegate to its original controller", t => {
  const { state, controller, writes } = setup(t);
  state.rnd98.testsView = "smart";
  const native = { view: "tests", advancedDraft: { note: "unsaved" } };
  state.workbench = native;
  assert.equal(controller.handleClick(null, { dataset: { action: "wb-tab", tab: "advanced-jobs", rnd98Open: "true" } }), false);
  assert.equal(state.rnd98.testsView, "records");
  assert.equal(state.workbench, native);
  assert.equal(native.advancedDraft.note, "unsaved");
  assert.deepEqual(writes, []);
});

test("opening an enqueue receipt takes the user back to its real run report", async t => {
  const { state, click } = setup(t);
  state.rnd98.testsView = "smart";
  click("rnd98-job", { id: "receipt-job" }); await flush();
  assert.equal(state.rnd98.testsView, "runs");
  assert.equal(state.rnd98.job.id, "receipt-job");
});
