import test from "node:test";
import assert from "node:assert/strict";
import { createDemoSnapshot } from "../apps/console/public/data.js";
import { createOps99Controller } from "../apps/console/public/ops99-controller.js";
import { renderEngines99, renderHealing99 } from "../apps/console/public/ops99-views.js";

const tick = () => new Promise(resolve => setImmediate(resolve));
const deferred = () => { let resolve, reject; const promise = new Promise((a, b) => { resolve = a; reject = b; }); return { promise, resolve, reject }; };
const pendingId = "11111111-1111-4111-8111-111111111111";
const secondId = "22222222-2222-4222-8222-222222222222";
const clone = value => structuredClone(value);

function setup(t, overrides = {}) {
  const previous = Object.getOwnPropertyDescriptor(globalThis, "FormData");
  Object.defineProperty(globalThis, "FormData", { configurable: true, value: class extends Map { constructor(form) { super(Object.entries(form.values)); } } });
  t.after(() => Object.defineProperty(globalThis, "FormData", previous));
  const snapshot = createDemoSnapshot(Date.now());
  snapshot.mode = "live"; snapshot.csrfToken = "fixture-session";
  snapshot.storage = { status: "ready" };
  snapshot.capabilities.approve = true;
  const state = { mode: "live", view: "engines", snapshot, pendingAction: "" };
  const calls = [], notices = [];
  let saved = { active: null, pending: null };
  const policy = { revision: 1, repo: snapshot.project.repo, branch: snapshot.project.defaultBranch,
    checks: [{ id: "unit", digest: "a".repeat(64) }], prepareDigest: null, writePaths: ["src/"], allowPublish: false };
  const api = {
    superagentAgents: async () => ({ agents: [] }), superagentRuns: async () => ({ runs: [] }),
    readMonitoringFindings: async ({ namespace, page }) => ({ projectId: state.snapshot.project.id, namespace, page, pageSize: 15, total: 0, enabled: true, items: [] }),
    readRepairPolicy: async () => { calls.push(["read"]); return clone(saved); },
    proposeRepairPolicy: async body => {
      calls.push(["propose", clone(body)]);
      const fields = Object.fromEntries(Object.entries(body).filter(([key]) => !["projectId", "expectedRevision", "reason"].includes(key)));
      saved.pending = { id: pendingId, policy: { revision: body.expectedRevision + 1, ...fields } };
      return clone(saved.pending);
    },
    decideRepairPolicy: async body => {
      calls.push(["decide", clone(body)]);
      if (body.decision === "approve") saved.active = saved.pending.policy;
      saved.pending = null;
      return { id: body.id, decision: body.decision, policy: clone(saved.active) };
    },
    ...overrides,
  };
  const runMutation = async (key, request, handlers) => {
    state.pendingAction = key;
    try {
      const result = await request();
      if (handlers.isCurrent()) await handlers.onSuccess(result);
    } catch (error) { if (handlers.isCurrent()) handlers.onError(error); }
    finally { state.pendingAction = ""; }
  };
  const controller = createOps99Controller({ state, api, render() {}, runMutation, toast: (...args) => notices.push(args) });
  const click = (action, value) => controller.handleClick({}, { dataset: { action, value } });
  const form = (kind, values = {}, dataset = {}) => ({
    id: `ops99-repair-${kind}-form`, isConnected: true,
    dataset: { token: state.ops99.repairPolicy?.token, revision: String(state.ops99.repairPolicy?.data?.active?.revision ?? 0),
      id: state.ops99.repairPolicy?.data?.pending?.id || "", ...dataset },
    values: { reason: "核对修复范围", confirm: "on", ...values },
  });
  const proposeForm = (values = {}, dataset = {}) => form("propose", {
    checks: JSON.stringify(policy.checks), prepareDigest: "", writePaths: "src/", ...values,
  }, dataset);
  const submit = async f => { assert.equal(controller.handleSubmit({ target: f, preventDefault() {} }), true); await tick(); await tick(); };
  return { state, api, calls, notices, policy, controller, click, form, proposeForm, submit, setSaved: value => { saved = clone(value); } };
}

test("repair policy read and proposal/decision forms are reachable from both prototype pages", async t => {
  const s = setup(t);
  await s.controller.sync();
  assert.equal(s.state.ops99.repairPolicy?.status, "ready");
  assert.deepEqual(s.calls, [["read"]]);
  s.click("ops99-engines-tab", "policy");
  assert.equal(s.state.ops99.enginesTab, "policy");
  assert.match(renderEngines99(s.state, () => ""), /id="ops99-repair-propose-form"/);
  s.state.view = "healing"; s.click("ops99-healing-tab", "policy");
  assert.equal(s.state.ops99.healingTab, "policy");
  assert.match(renderHealing99(s.state, () => ""), /active|当前生效/);
  await s.submit(s.proposeForm());
  assert.match(renderHealing99(s.state, () => ""), /id="ops99-repair-decision-form"/);
  assert.match(renderHealing99(s.state, () => ""), new RegExp(pendingId));
});

test("propose binds project/repo/default branch/revision; approval uses only frozen pending id", async t => {
  const s = setup(t); await s.controller.sync();
  await s.submit(s.proposeForm());
  assert.deepEqual(s.calls.find(([kind]) => kind === "propose")[1], {
    projectId: s.state.snapshot.project.id, repo: s.policy.repo, branch: s.policy.branch, expectedRevision: 0,
    checks: s.policy.checks, prepareDigest: null, writePaths: ["src/"], allowPublish: false, reason: "核对修复范围",
  });
  assert.equal(s.state.ops99.repairPolicy.data.active, null);
  await s.submit(s.form("decision", { decision: "approve", allowPublish: "on", policy: "tamper" }));
  assert.deepEqual(s.calls.find(([kind]) => kind === "decide")[1], {
    projectId: s.state.snapshot.project.id, repo: s.policy.repo, id: pendingId, decision: "approve", reason: "核对修复范围",
  });
  assert.deepEqual(s.state.ops99.repairPolicy.data.active, s.policy);
  assert.equal(s.state.ops99.repairPolicy.data.pending, null);
  await s.submit(s.proposeForm({ writePaths: "lib/\nREADME.md", prepareDigest: "b".repeat(64) }));
  const body = s.calls.filter(([kind]) => kind === "propose").at(-1)[1];
  assert.equal(body.expectedRevision, 1);
  assert.deepEqual(body.writePaths, ["lib/", "README.md"]);
});

test("reject preserves active policy and does not authorize pending publish permission", async t => {
  const s = setup(t); const pending = { id: pendingId, policy: { ...s.policy, revision: 2, allowPublish: true } };
  s.setSaved({ active: s.policy, pending }); await s.controller.sync();
  await s.submit(s.form("decision", { decision: "reject" }));
  assert.equal(s.calls.find(([kind]) => kind === "decide")[1].decision, "reject");
  assert.deepEqual(s.state.ops99.repairPolicy.data.active, s.policy);
});

test("writes fail closed without explicit confirmation, reason, permission, writable storage or online state", async t => {
  const s = setup(t); await s.controller.sync();
  for (const fields of [{ confirm: "" }, { reason: "  " }, { reason: "a".repeat(301) }, { checks: "[]" }, { checks: "bad-json" }, { prepareDigest: "bad" }])
    await s.submit(s.proposeForm(fields));
  for (const [object, key, value] of [
    [s.state.snapshot.storage, "status", "read-only"], [s.state.snapshot.capabilities, "approve", false],
    [s.state, "mode", "demo"], [s.state, "authRequired", true],
    [s.state, "pendingAction", "another-write"], [s.state, "error", "offline"],
  ]) {
    const previous = object[key]; object[key] = value;
    await s.submit(s.proposeForm()); object[key] = previous;
    await s.controller.sync();
  }
  assert.equal(s.calls.some(([kind]) => kind !== "read"), false);
  s.state.view = "engines"; await s.controller.sync();
  await s.submit(s.proposeForm());
  assert.equal(s.calls.filter(([kind]) => kind === "propose").length, 1);
});

test("dangerous publish proposal and approval each require separate explicit authorization", async t => {
  const s = setup(t); await s.controller.sync();
  await s.submit(s.proposeForm({ allowPublish: "on" }));
  assert.equal(s.calls.some(([kind]) => kind === "propose"), false);
  await s.submit(s.proposeForm({ allowPublish: "on", confirmPublish: "on" }));
  assert.equal(s.calls.find(([kind]) => kind === "propose")[1].allowPublish, true);
  assert.match(renderEngines99(s.state, () => ""), /allowPublish|允许发布/);
  const before = s.calls.length;
  await s.submit(s.form("decision", { decision: "approve" }));
  assert.equal(s.calls.length, before);
  await s.submit(s.form("decision", { decision: "approve", confirmPublish: "on" }));
  assert.equal(s.calls.filter(([kind]) => kind === "decide").length, 1);
});

test("old DOM revision, replaced pending id, detached forms and invalid decisions cannot write", async t => {
  const s = setup(t); await s.controller.sync();
  const stale = s.proposeForm();
  s.setSaved({ active: { ...s.policy, revision: 7 }, pending: null }); await s.controller.sync(true);
  await s.submit(stale);
  await s.submit(s.proposeForm({}, { revision: "6" }));
  const detached = s.proposeForm(); detached.isConnected = false; await s.submit(detached);
  assert.equal(s.calls.some(([kind]) => kind === "propose"), false);
  s.setSaved({ active: null, pending: { id: pendingId, policy: s.policy } }); await s.controller.sync(true);
  const decision = s.form("decision", { decision: "approve" });
  s.setSaved({ active: null, pending: { id: secondId, policy: s.policy } }); await s.controller.sync(true);
  await s.submit(decision);
  await s.submit(s.form("decision", { decision: "publish" }));
  await s.submit(s.form("decision", { decision: "approve", confirm: "" }));
  assert.equal(s.calls.some(([kind]) => kind === "decide"), false);
});

test("default branch change shows old active/pending, denies approval and allows rejection", async t => {
  const s = setup(t); s.setSaved({ active: s.policy, pending: { id: pendingId, policy: { ...s.policy, revision: 2 } } });
  await s.controller.sync();
  s.state.snapshot.project.defaultBranch = "next"; await s.controller.sync();
  s.click("ops99-engines-tab", "policy");
  assert.match(renderEngines99(s.state, () => ""), /不匹配|已变化/);
  await s.submit(s.form("decision", { decision: "approve" }));
  assert.equal(s.calls.some(([kind]) => kind === "decide"), false);
  await s.submit(s.form("decision", { decision: "reject" }));
  assert.equal(s.calls.filter(([kind]) => kind === "decide").length, 1);
});

for (const scope of ["project", "repo", "branch", "session"])
  test(`late repair policy reads cannot cross ${scope} context`, async t => {
    const pending = deferred(); let reads = 0;
    const s = setup(t, { readRepairPolicy: () => ++reads === 1 ? pending.promise : Promise.resolve({ active: null, pending: null }) });
    const first = s.controller.sync(); await tick();
    const old = s.state.ops99;
    if (scope === "project") s.state.snapshot.project.id += "-other";
    if (scope === "repo") s.state.snapshot.project.repo = "other/repo";
    if (scope === "branch") s.state.snapshot.project.defaultBranch = "next";
    if (scope === "session") s.state.snapshot.csrfToken = "another-session";
    await s.controller.sync();
    const current = s.state.ops99;
    assert.notEqual(current, old);
    pending.resolve({ active: s.policy, pending: null }); await first;
    assert.deepEqual(current.repairPolicy.data, { active: null, pending: null });
  });

test("late write receipt and late 401 do not affect a new project or session", async t => {
  const pending = deferred(); const s = setup(t, { proposeRepairPolicy: () => pending.promise });
  await s.controller.sync(); await s.submit(s.proposeForm());
  s.state.snapshot.project.id += "-other"; await s.controller.sync();
  pending.reject(Object.assign(new Error("old session expired"), { status: 401 })); await tick();
  assert.equal(Boolean(s.state.authRequired), false);
  assert.deepEqual(s.state.ops99.repairPolicy.data, { active: null, pending: null });
  assert.equal(s.notices.length, 0);
});

test("failed policy reads do not blank other ops data and require refresh before writes", async t => {
  const s = setup(t, { readRepairPolicy: async () => { throw new Error("policy offline"); } });
  await s.controller.sync();
  assert.equal(s.state.ops99.superState, "ready");
  assert.equal(s.state.ops99.repairPolicy?.status, "error");
  await s.submit(s.proposeForm());
  assert.equal(s.calls.length, 0);
  s.click("ops99-engines-tab", "policy");
  assert.match(renderEngines99(s.state, () => ""), /policy offline/);
  s.api.readRepairPolicy = async () => ({ active: null, pending: null });
  s.click("ops99-repair-refresh"); await tick();
  assert.equal(s.state.ops99.repairPolicy.status, "ready");
});

test("backend conflict, readonly, scope and uncertain receipts never claim success", async t => {
  for (const [code, status] of [["STATE_CONFLICT", 409], ["STORE_READ_ONLY", 503], ["REPAIR_SCOPE_DENIED", 403]]) {
    const s = setup(t, { proposeRepairPolicy: async () => { throw Object.assign(new Error(code), { status, code }); } });
    await s.controller.sync(); await s.submit(s.proposeForm());
    assert.equal(s.notices.some(([, tone]) => tone === "success"), false);
    assert.match(s.state.ops99.repairPolicy.error, new RegExp(code));
  }
  for (const receipt of [{}, { id: pendingId, policy: { allowPublish: true } }]) {
    const s = setup(t, { proposeRepairPolicy: async () => receipt });
    await s.controller.sync(); await s.submit(s.proposeForm());
    assert.equal(s.notices.some(([, tone]) => tone === "success"), false);
    assert.equal(s.state.ops99.repairPolicy.status, "error");
  }
});

test("only one write may be in flight, and injected runMutation receives context binding", async t => {
  const pending = deferred(); const s = setup(t, { proposeRepairPolicy: body => { s.calls.push(["propose", body]); return pending.promise; } });
  await s.controller.sync(); const form = s.proposeForm();
  await s.submit(form); await s.submit(form);
  assert.equal(s.calls.filter(([kind]) => kind === "propose").length, 1);
  pending.resolve({ id: pendingId, policy: s.policy }); await tick();
  const calls = [];
  const controller = createOps99Controller({ state: s.state, api: s.api, render() {}, toast() {},
    runMutation: async (key, request, handlers) => { calls.push({ key, current: handlers.isCurrent() }); await handlers.onSuccess(await request()); },
  });
  s.api.proposeRepairPolicy = async () => ({ id: pendingId, policy: s.policy });
  await controller.sync();
  controller.handleSubmit({ target: s.proposeForm(), preventDefault() {} }); await tick();
  assert.deepEqual(calls, [{ key: "repair-policy-propose", current: true }]);
});

test("browser offline state blocks a confirmed write and online recovery permits it", async t => {
  const s = setup(t); await s.controller.sync();
  const previous = Object.getOwnPropertyDescriptor(globalThis, "navigator");
  Object.defineProperty(globalThis, "navigator", { configurable: true, value: { onLine: false } });
  t.after(() => previous ? Object.defineProperty(globalThis, "navigator", previous) : delete globalThis.navigator);
  await s.submit(s.proposeForm());
  assert.equal(s.calls.some(([kind]) => kind === "propose"), false);
  assert.match(renderEngines99(s.state, () => ""), /<fieldset disabled>/);
  globalThis.navigator.onLine = true;
  await s.submit(s.proposeForm());
  assert.equal(s.calls.filter(([kind]) => kind === "propose").length, 1);
});

test("malformed or foreign repair policy reads fail closed without exposing actions", async t => {
  const s = setup(t);
  for (const data of [{}, { active: { ...s.policy, repo: "other/repo" }, pending: null },
    { active: null, pending: { id: pendingId, policy: { ...s.policy, revision: 9 } } },
    { active: { ...s.policy, checks: [{ id: "line\nbreak", digest: "a".repeat(64) }] }, pending: null }]) {
    s.api.readRepairPolicy = async () => data; await s.controller.sync(true);
    assert.equal(s.state.ops99.repairPolicy.status, "error");
    assert.equal(s.state.ops99.repairPolicy.data, null);
    assert.doesNotMatch(renderEngines99(s.state, () => ""), /id="ops99-repair-propose-form"/);
  }
});

test("current session 401 clears repair policy cache and requires authentication", async t => {
  const s = setup(t, { proposeRepairPolicy: async () => { throw Object.assign(new Error("expired"), { status: 401 }); } });
  await s.controller.sync(); await s.submit(s.proposeForm());
  assert.equal(s.state.authRequired, true);
  assert.equal(s.state.ops99.repairPolicy.data, null);
  assert.equal(s.notices.some(([, tone]) => tone === "success"), false);
});

test("a successful late write keeps its original scope and cannot toast or populate the next project", async t => {
  const pending = deferred(); const s = setup(t, { proposeRepairPolicy: body => { s.calls.push(["propose", body]); return pending.promise; } });
  await s.controller.sync(); await s.submit(s.proposeForm());
  const original = s.calls.find(([kind]) => kind === "propose")[1];
  s.state.snapshot.project.id = "next-project"; s.state.snapshot.project.repo = "another/repo";
  await s.controller.sync();
  pending.resolve({ id: pendingId, policy: s.policy }); await tick(); await tick();
  assert.notEqual(original.projectId, s.state.snapshot.project.id);
  assert.equal(original.repo, s.policy.repo);
  assert.deepEqual(s.state.ops99.repairPolicy.data, { active: null, pending: null });
  assert.equal(s.notices.length, 0);
});
