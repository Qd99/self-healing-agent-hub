import test from "node:test";
import assert from "node:assert/strict";
import { setImmediate as flush } from "node:timers/promises";
import { createDemoSnapshot } from "../apps/console/public/data.js";
import { createKr100Controller } from "../apps/console/public/kr100-controller.js";
import { renderRadar100 } from "../apps/console/public/kr100-views.js";
import { createRnd98Controller } from "../apps/console/public/rnd98-controller.js";
import { renderTests98 } from "../apps/console/public/rnd98-views.js";
import { createOps99Controller } from "../apps/console/public/ops99-controller.js";
import { renderEngines99 } from "../apps/console/public/ops99-views.js";
import { createWorkspace97Controller } from "../apps/console/public/workspace97-controller.js";
import { renderOverview97, renderRequirements97 } from "../apps/console/public/workspace97-views.js";
import { initialCollabState } from "../apps/console/public/collab-model.js";
import { workbenchScope } from "../apps/console/public/workbench-model.js";

function snapshot(id = "A", repo = "org/" + id) {
  return {
    ...createDemoSnapshot(), mode: "live", project: { id, repo, defaultBranch: "dev" },
    monitoring: { namespaces: ["ns-" + id] },
  };
}

function setup(create, view, api, extra = {}) {
  const state = { mode: "live", view, snapshot: snapshot(), collab: initialCollabState(),
    pendingAction: "", ruleFilters: {}, days: 7, overviewTab: "focus" };
  const toasts = [], auth = [];
  const controller = create({
    state, api, render() {}, toast: (...args) => toasts.push(args),
    requireAuthentication(error) { auth.push(error); state.authRequired = true; },
    ...extra,
  });
  const click = (action, id) => controller.handleClick(null, { dataset: { action, id } });
  const submit = (id, dataset = {}, fields = {}) => controller.handleSubmit({
    target: { id, dataset, fields }, preventDefault() {},
  });
  return { state, controller, click, submit, toasts, auth };
}

function forms(t) {
  t.mock.method(globalThis, "FormData", function (form) {
    return new Map(Object.entries(form.fields));
  });
}

const expired = () => Object.assign(new Error("expired"), { status: 401 });
const record = (key, version = 1) => ({ key, version, payload: { title: key, status: "candidate" } });
const job = (id, profile = "profile-" + id) => ({ id, profile, kind: "test", state: "failed" });

test("kr100: a ready radar cache belongs to one login, project and repository", async () => {
  let reads = 0;
  const { controller, state, click } = setup(createKr100Controller, "radar", {
    async readWorkbench() { return { items: [record("row-" + ++reads)] }; },
  });
  await controller.sync();
  click("kr100-radar", "row-1");
  state.snapshot = snapshot();
  await controller.sync();
  assert.equal(reads, 1);
  state.snapshot = null;
  state.authRequired = true;
  await controller.sync();
  assert.deepEqual(state.kr100.radar, []);
  assert.equal(state.kr100.radarKey, "");
  state.authRequired = false;
  for (const next of [snapshot(), snapshot("B"), snapshot("B", "org/other")]) {
    state.snapshot = next;
    await controller.sync();
    assert.equal(state.kr100.radar[0].key, "row-" + reads);
  }
  assert.equal(reads, 4);
});

test("kr100: a failed project switch leaves no old history, evaluation, drawer or review write", async (t) => {
  forms(t);
  const writes = [];
  const { state, controller, click, submit } = setup(createKr100Controller, "knowledge", {
    async readWorkbench(_, { kind }) {
      if (state.snapshot.project.id === "B") throw Error("B offline");
      return { items: [record(kind, 7)], total: 1 };
    },
    async saveWorkbenchRecord(body) { writes.push(body); return {}; },
  });
  await controller.sync();
  click("kr100-knowledge", "knowledge");
  state.snapshot = snapshot("B");
  const loading = controller.sync();
  submit("kr100-review-form", { key: "knowledge" }, { status: "approved" });
  await loading;
  assert.deepEqual(writes, []);
  assert.deepEqual(state.kr100.knowledge, []);
  assert.deepEqual(state.kr100.evaluations, []);
  assert.equal(state.kr100.knowledgeKey, "");
  assert.equal(state.kr100.knowledgeTotal, 0);
  assert.equal(state.kr100.knowledgeState, "error");
  assert.equal(state.kr100.knowledgeError, "B offline");
});

test("kr100: reset releases a pending read and stops old pagination even after returning to A", async () => {
  const old = Promise.withResolvers();
  const pages = [];
  const { state, controller } = setup(createKr100Controller, "radar", {
    readWorkbench(_, { page }) {
      pages.push(page);
      return pages.length === 1 ? old.promise : { items: [record("new")] };
    },
  });
  const first = controller.sync();
  controller.reset();
  await controller.sync();
  old.resolve({ pageCount: 4, items: [record("old")] });
  await first;
  assert.deepEqual(pages, [1, 1]);
  assert.deepEqual(state.kr100.radar, [record("new")]);
  assert.equal(state.kr100.radarState, "ready");
});

test("kr100: switching tabs mid-read still loads both independent histories", async () => {
  const old = Promise.withResolvers();
  const { state, controller } = setup(createKr100Controller, "knowledge", {
    readWorkbench(_, { kind }) {
      return kind === "knowledge" ? old.promise : { items: [record(kind)] };
    },
  });
  const first = controller.sync();
  state.view = "radar";
  await controller.sync();
  old.resolve({ items: [record("k")] });
  await first;
  assert.deepEqual(state.kr100.radar, [record("radar")]);
  assert.deepEqual(state.kr100.knowledge, [record("k")]);
  assert.deepEqual(state.kr100.evaluations, [record("evaluation")]);
});

test("kr100: an old save cannot refresh, select, toast or unlock a new save with the same key", async (t) => {
  forms(t);
  const saves = [Promise.withResolvers(), Promise.withResolvers()];
  const writes = [];
  let reads = 0;
  const { state, controller, click, submit, toasts } = setup(createKr100Controller, "knowledge", {
    async readWorkbench(_, { kind }) {
      if (kind === "evaluation") return { items: [] };
      return { items: [record("same", ++reads)] };
    },
    saveWorkbenchRecord(body) { writes.push(body); return saves[writes.length - 1].promise; },
  });
  for (const id of ["A", "B"]) {
    state.snapshot = snapshot(id);
    await controller.sync();
    click("kr100-knowledge", "same");
    submit("kr100-review-form", { key: "same" }, { status: "approved", reviewNote: id });
  }
  click("kr100-knowledge-close");
  saves[0].resolve({});
  await flush();
  assert.deepEqual(writes.map((w) => [w.expectedVersion, w.payload.reviewNote]), [[1, "A"], [2, "B"]]);
  assert.deepEqual([reads, state.kr100.knowledgeKey, state.kr100.busy, toasts.length], [2, "", "review", 0]);
  saves[1].resolve({});
  await flush();
  assert.deepEqual([reads, state.kr100.busy, toasts.length], [3, "", 1]);
});

test("rnd98: B wins over late A, C clears immediately and exposes its own error without rerun", async () => {
  const requests = {};
  const mutations = [];
  const { state, click, submit, toasts } = setup(createRnd98Controller, "tests", {
    readAdvanced(_, { id }) { return (requests[id] = Promise.withResolvers()).promise; },
  }, { runMutation: (key) => mutations.push(key) });
  click("rnd98-job", "A");
  click("rnd98-job", "B");
  requests.B.resolve(job("B"));
  await flush();
  assert.match(renderTests98(state), /profile-B/);
  requests.A.resolve(job("A"));
  await flush();
  assert.deepEqual([state.rnd98.jobId, state.rnd98.job.id, state.rnd98.jobState], ["B", "B", "ready"]);
  click("rnd98-job", "C");
  assert.equal(state.rnd98.job, null);
  assert.doesNotMatch(renderTests98(state), /profile-B|rnd98-rerun-form/);
  submit("rnd98-rerun-form");
  requests.C.reject(Error("C <offline>"));
  await flush();
  assert.equal(state.rnd98.jobState, "error");
  assert.match(renderTests98(state), /C &lt;offline&gt;/);
  assert.doesNotMatch(renderTests98(state), /profile-[AB]|rnd98-rerun-form/);
  submit("rnd98-rerun-form");
  assert.deepEqual(mutations, []);
  assert.deepEqual(toasts, [["C <offline>", "error"]]);
});

test("rnd98: A→B→A ignores stale failure and success, rejects mismatched response IDs", async () => {
  const reads = [];
  const { state, click, toasts } = setup(createRnd98Controller, "tests", {
    readAdvanced() { const p = Promise.withResolvers(); reads.push(p); return p.promise; },
  });
  for (const id of ["A", "B", "A"]) click("rnd98-job", id);
  reads[2].resolve(job("A", "new"));
  await flush();
  reads[0].resolve(job("A", "old"));
  reads[1].reject(Error("old error"));
  await flush();
  assert.deepEqual([state.rnd98.job.profile, state.rnd98.jobState, toasts], ["new", "ready", []]);
  click("rnd98-job", "C");
  reads[3].resolve(job("A"));
  await flush();
  assert.equal(state.rnd98.job, null);
  assert.equal(state.rnd98.jobState, "error");
  assert.doesNotMatch(renderTests98(state), /rnd98-rerun-form/);
});

test("rnd98: late profiles, trace and job cannot start more reads or expire the next login", async () => {
  const profiles = Promise.withResolvers(), trace = Promise.withResolvers(), detail = Promise.withResolvers();
  const calls = [];
  const { state, controller, click, auth } = setup(createRnd98Controller, "tests", {
    readAdvanced(kind) {
      calls.push(kind);
      return { profiles: profiles.promise, "trace-quality": trace.promise, job: detail.promise }[kind];
    },
  });
  const first = controller.sync();
  click("rnd98-job", "A");
  state.view = "trace";
  const second = controller.sync();
  controller.reset();
  profiles.resolve({ enabled: true });
  trace.resolve({ runs: [{ id: "old" }] });
  detail.reject(expired());
  await Promise.all([first, second]);
  assert.deepEqual(calls, ["profiles", "job", "trace-quality"]);
  assert.deepEqual([state.rnd98.jobs, state.rnd98.quality, state.rnd98.jobId, auth], [null, null, "", []]);
});

test("rnd98: rerun uses the selected profile and a late enqueue cannot replace a newer selection", async () => {
  let hooks;
  const writes = [];
  const { state, click, submit } = setup(createRnd98Controller, "tests", {
    async readAdvanced(kind, { id }) { return kind === "job" ? job(id) : { enabled: false }; },
    writeAdvanced(kind, body) { writes.push([kind, body]); },
  }, { runMutation(key, request, options) { hooks = options; request(); } });
  click("rnd98-job", "A");
  await flush();
  submit("rnd98-rerun-form");
  assert.equal(writes[0][0], "enqueue");
  assert.equal(writes[0][1].profile, "profile-A");
  assert.ok(writes[0][1].requestId);
  click("rnd98-job", "B");
  await flush();
  hooks.onSuccess({ id: "rerun-A" });
  await flush();
  assert.equal(state.rnd98.job.id, "B");
});

test("ops99: new agent details survive stale failure, close/reopen and late success", async () => {
  const reads = [];
  const { state, click } = setup(createOps99Controller, "engines", {
    superagentModelConfig() { const p = Promise.withResolvers(); reads.push(p); return p.promise; },
    async superagentUsage() { return { usage: {} }; },
  });
  for (const id of ["A", "B"]) click("ops99-config-open", id);
  click("ops99-config-close");
  click("ops99-config-open", "B");
  reads[2].resolve({ config: { model: "new" } });
  await flush();
  reads[0].reject(Error("A offline"));
  reads[1].resolve({ config: { model: "old" } });
  await flush();
  assert.deepEqual([state.ops99.configState, state.ops99.configByAgent.B.model, state.ops99.configError],
    ["ready", "new", ""]);
});

test("ops99: failed drawer reload hides cached controls and refuses to save them", async (t) => {
  forms(t);
  const writes = [];
  const { state, click, submit } = setup(createOps99Controller, "engines", {
    async superagentModelConfig() { throw Error("B offline"); },
    async superagentUsage() { return { usage: {} }; },
    async superagentPutModelConfig(...args) { writes.push(args); },
  });
  state.ops99.agents = [{ id: "B", name: "Beta" }];
  state.ops99.configByAgent.B = { model: "cached" };
  click("ops99-config-open", "B");
  await flush();
  const html = renderEngines99(state, () => "");
  assert.match(html, /B offline/);
  assert.doesNotMatch(html, /ops99-config-form|ops99-key-rotate|ops99-key-revoke/);
  submit("ops99-config-form", { agent: "B" }, { model: "cached" });
  assert.deepEqual(writes, []);
});

test("ops99: a pending per-agent read cannot contaminate another repository or query its namespace", async () => {
  const old = Promise.withResolvers(), started = Promise.withResolvers();
  const namespaces = [];
  let reads = 0;
  const { state, controller } = setup(createOps99Controller, "healing", {
    async superagentAgents() { return { agents: [{ id: "same" }] }; },
    async superagentRuns() { return { runs: [] }; },
    async superagentUsage() { return { usage: {} }; },
    superagentModelConfig() {
      if (++reads === 1) { started.resolve(); return old.promise; }
      return { config: { model: "new" } };
    },
    async readMonitoringFindings({ namespace, page }) {
      namespaces.push(namespace);
      return { namespace, page, pageSize: 15, items: [], total: 0, enabled: true, projectId: "B" };
    },
  });
  const first = controller.sync();
  await started.promise;
  state.snapshot = snapshot("B");
  await controller.sync();
  old.resolve({ config: { model: "old" } });
  await first;
  assert.equal(state.ops99.configByAgent.same?.model, "new");
  assert.deepEqual(namespaces, ["ns-B"]);
  assert.equal(state.ops99.findingsState, "ready");
});

test("workspace97: an overview read never marks rooms loaded, and late responses cannot fill a new session", async () => {
  const old = Promise.withResolvers();
  let calls = 0;
  const { state, controller, click } = setup(createWorkspace97Controller, "overview", {
    superagentAgents() {
      return ++calls === 1 ? old.promise : { agents: [{ name: "NewAgent", costTotal: 50 }] };
    },
    async superagentRuns() { return { runs: [] }; },
  });
  click("ws97-task-open", "old");
  const first = controller.sync();
  state.snapshot = snapshot("B");
  state.collab = initialCollabState();
  await controller.sync();
  old.resolve({ agents: [{ name: "OldAgent", costTotal: 80 }] });
  await first;
  assert.deepEqual(state.collab, initialCollabState());
  assert.equal(state.workspace97.drawerTaskId, "");
  const html = renderOverview97(state);
  assert.match(html, /NewAgent/);
  assert.doesNotMatch(html, /OldAgent/);
});

test("workspace97: conversion keeps task type, priority, branch and title and ignores stale callbacks", (t) => {
  forms(t);
  let hooks, payload;
  const navigation = [];
  const { state, controller, click, submit, toasts } = setup(createWorkspace97Controller, "requirements", {
    triggerTask(body) { payload = body; },
  }, {
    go: (view) => navigation.push(view),
    runMutation(key, request, options) { hooks = options; request(); },
  });
  state.workbench = { view: "requirements", scope: workbenchScope(state), tab: "github-issues",
    data: { items: [{ number: 23, title: "synthetic" }] } };
  click("ws97-requirement-convert", "23");
  submit("ws97-convert-form", { number: "23" }, { type: "architecture-violation", priority: "high" });
  assert.deepEqual(payload, { title: "需求 #23：synthetic", type: "architecture-violation",
    priority: "high", branch: "dev", issueBinding: { projectId: "A", repo: "org/A", number: 23 } });
  controller.reset();
  click("ws97-requirement-new");
  assert.equal(hooks.isCurrent(), false);
  hooks.onSuccess();
  hooks.onError(Error("old"));
  assert.deepEqual([navigation, toasts, state.workspace97.newOpen], [[], [], true]);
});

for (const [name, create, view, method] of [
  ["kr100", createKr100Controller, "radar", "readWorkbench"],
  ["rnd98", createRnd98Controller, "tests", "readAdvanced"],
  ["ops99", createOps99Controller, "metrics", "superagentAgents"],
  ["workspace97", createWorkspace97Controller, "overview", "superagentAgents"],
]) {
  test(name + ": current 401 clears cached UI and signals authentication, logout blocks reads", async () => {
    let calls = 0;
    const error = expired();
    const { state, controller, auth } = setup(create, view, {
      async [method]() { calls++; throw error; },
      async superagentRuns() { return { runs: [] }; },
    });
    const initial = structuredClone(state[name]);
    state.pendingAction = "session-logout";
    await controller.sync();
    assert.equal(calls, 0);
    state.pendingAction = "";
    await controller.sync();
    assert.deepEqual(auth, [error]);
    assert.deepEqual(state[name], initial);
    assert.equal(state.authRequired, true);
  });
}

test("ops99: optional config failure stays local, but 401 invalidates before other usage finishes", async () => {
  const slow = Promise.withResolvers();
  let expiredSession = false;
  const { controller, state, auth } = setup(createOps99Controller, "metrics", {
    async superagentAgents() { return { agents: [{ id: "a" }, { id: "b" }] }; },
    async superagentRuns() { return { runs: [] }; },
    async superagentUsage() { return expiredSession ? slow.promise : { usage: { costTotal: 2 } }; },
    async superagentModelConfig(id) {
      if (expiredSession) throw expired();
      if (id === "b") throw Error("offline");
      return { config: { model: "visible" } };
    },
  });
  await controller.sync();
  assert.equal(state.ops99.superState, "ready");
  assert.equal(state.ops99.configByAgent.a.model, "visible");
  assert.equal(state.ops99.usageByAgent.b.costTotal, 2);
  expiredSession = true;
  const refresh = controller.sync(true);
  await flush();
  assert.equal(auth.length, 1);
  assert.deepEqual(state.ops99.configByAgent, {});
  slow.resolve({ usage: {} });
  await refresh;
  assert.deepEqual(state.ops99.usageByAgent, {});
});

test("kr100: even when an evaluation fails first, a sibling 401 invalidates the whole controller", async () => {
  const history = Promise.withResolvers();
  const { controller, state, auth } = setup(createKr100Controller, "knowledge", {
    async readWorkbench(_, { kind }) {
      if (kind === "evaluation") throw Error("offline");
      return history.promise;
    },
  });
  await controller.sync();
  assert.equal(state.kr100.knowledgeState, "error");
  history.reject(expired());
  await flush();
  assert.equal(auth.length, 1);
  assert.equal(state.kr100.knowledgeState, "idle");
});

test("workspace97: stale issue form cannot use the next project's default branch", (t) => {
  forms(t);
  const calls = [];
  const { state, click, submit } = setup(createWorkspace97Controller, "requirements", {}, {
    runMutation(key) { calls.push(key); },
  });
  state.workbench = { view: "requirements", scope: workbenchScope(state), tab: "github-issues",
    data: { items: [{ number: 23, title: "old" }] } };
  click("ws97-requirement-convert", "23");
  state.snapshot = snapshot("B");
  submit("ws97-convert-form", { number: "23" }, { type: "doc-outdated" });
  assert.deepEqual(calls, []);
});

test("ops99: a pending model save cannot refresh or toast into the next login", async (t) => {
  forms(t);
  const saved = Promise.withResolvers();
  const writes = [];
  let reads = 0;
  const { state, controller, click, submit, toasts } = setup(createOps99Controller, "engines", {
    async superagentModelConfig() { return { config: { model: "one" } }; },
    async superagentUsage() { return { usage: {} }; },
    superagentPutModelConfig(id, body) { writes.push([id, body]); return saved.promise; },
    async superagentAgents() { reads++; return { agents: [] }; },
    async superagentRuns() { return { runs: [] }; },
  });
  click("ops99-config-open", "A");
  await flush();
  submit("ops99-config-form", { agent: "A" }, { provider: "stub", model: "two", budgetDaily: "7" });
  assert.deepEqual(writes, [["A", { provider: "stub", model: "two", budgetPerRun: null, budgetDaily: 7 }]]);
  state.authRequired = true;
  await controller.sync();
  state.authRequired = false;
  saved.resolve({});
  await flush();
  assert.deepEqual([reads, toasts, state.ops99.configAgent], [0, [], ""]);
});

test("ops99: findings follow the selected namespace and reject an unrelated project response", async () => {
  const calls = [];
  const { state, controller } = setup(createOps99Controller, "healing", {
    async superagentAgents() { return { agents: [] }; },
    async superagentRuns() { return { runs: [] }; },
    async readMonitoringFindings({ namespace, page }) {
      calls.push(namespace);
      return { namespace, page, pageSize: 15, items: [], total: 0, enabled: true,
        projectId: namespace === "ns-A" ? "A" : "other" };
    },
  });
  await controller.sync();
  assert.equal(state.ops99.findingsState, "ready");
  state.snapshot.monitoring.namespaces = ["second"];
  await controller.sync();
  assert.deepEqual(calls, ["ns-A", "second"]);
  assert.equal(state.ops99.findingsState, "error");
  assert.equal(state.ops99.findings, null);
});

test("ops99: a slower list refresh cannot overwrite a later drawer read for the same agent", async () => {
  const old = Promise.withResolvers(), started = Promise.withResolvers();
  let count = 0;
  const { state, controller, click } = setup(createOps99Controller, "engines", {
    async superagentAgents() { return { agents: [{ id: "A" }] }; },
    async superagentRuns() { return { runs: [] }; },
    async superagentUsage() { return { usage: {} }; },
    superagentModelConfig() {
      if (++count === 1) { started.resolve(); return old.promise; }
      return { config: { model: "new" } };
    },
  });
  const refresh = controller.sync();
  await started.promise;
  click("ops99-config-open", "A");
  await flush();
  old.resolve({ config: { model: "old" } });
  await refresh;
  assert.equal(state.ops99.configByAgent.A.model, "new");
});

test("the first render before sync must hide every previous session's data", async () => {
  const radar = setup(createKr100Controller, "radar", {
    async readWorkbench() { return { items: [record("old-radar")] }; },
  });
  const tests = setup(createRnd98Controller, "tests", {
    async readAdvanced() { return job("old-job"); },
  });
  const api = {
    async superagentAgents() { return { agents: [{ id: "a", name: "old-agent", costTotal: 99 }] }; },
    async superagentRuns() { return { runs: [] }; },
    async superagentUsage() { return { usage: {} }; },
    async superagentModelConfig() { return { config: {} }; },
  };
  const ops = setup(createOps99Controller, "engines", api);
  const overview = setup(createWorkspace97Controller, "overview", api);
  tests.click("rnd98-job", "old-job");
  await Promise.all([radar, ops, overview].map(({ controller }) => controller.sync()));
  const pages = [
    [radar.state, renderRadar100, "old-radar"],
    [tests.state, renderTests98, "old-job"],
    [ops.state, (s) => renderEngines99(s, () => ""), "old-agent"],
    [overview.state, renderOverview97, "old-agent"],
  ];
  for (const [s, render, marker] of pages) assert.ok(render(s).includes(marker), s.view);
  for (const change of [
    { snapshot: snapshot("B") },
    { snapshot: { ...snapshot(), csrfToken: "synthetic-next-session" } },
    { authRequired: true },
    { pendingAction: "session-logout" },
  ]) {
    assert.deepEqual(pages.filter(([s, render, marker]) => render({ ...s, ...change }).includes(marker))
      .map(([s]) => s.view), []);
  }
});

test("workspace97: reuse only a collaboration summary known to belong to this session", async () => {
  let calls = 0;
  const { state, controller } = setup(createWorkspace97Controller, "overview", {
    async superagentAgents() { calls++; return { agents: [{ name: "FreshAgent", costTotal: 50 }] }; },
    async superagentRuns() { return { runs: [] }; },
  });
  const source = state.snapshot;
  state.collab = { loaded: true, matchesSnapshot: (s) => s === source,
    agents: [{ name: "CurrentAgent", costTotal: 55 }], runs: [] };
  await controller.sync();
  assert.equal(calls, 0);
  assert.match(renderOverview97(state), /CurrentAgent/);
  state.snapshot = snapshot("B");
  await controller.sync();
  assert.equal(calls, 1);
  assert.match(renderOverview97(state), /FreshAgent/);
  assert.doesNotMatch(renderOverview97(state), /CurrentAgent/);
});

test("rnd98: a 401 still expires its own session when the selected job has changed", async () => {
  const first = Promise.withResolvers();
  const { state, auth, click } = setup(createRnd98Controller, "tests", {
    readAdvanced(_, { id }) { return id === "A" ? first.promise : job(id); },
  });
  click("rnd98-job", "A");
  click("rnd98-job", "B");
  await flush();
  assert.equal(state.rnd98.job.id, "B");
  first.reject(expired());
  await flush();
  assert.equal(auth.length, 1);
  assert.equal(state.rnd98.job, null);
});

test("workspace97: reset clears approval input and errors before the next login", () => {
  const { state, controller } = setup(createWorkspace97Controller, "requirements", {});
  state.approvalTaskId = state.snapshot.tasks.find(entry => entry.reviewState === "pending").task.id;
  state.approvalComment = "old-comment";
  state.approvalError = "old-error";
  assert.match(renderRequirements97(state), /old-comment/);
  controller.reset();
  assert.doesNotMatch(renderRequirements97(state), /old-comment|old-error/);
});

test("workspace97: a current new task preserves the title limit, priority and success navigation", (t) => {
  forms(t);
  let payload;
  const navigation = [];
  const { click, submit, state } = setup(createWorkspace97Controller, "requirements", {
    triggerTask(body) { payload = body; },
  }, {
    go: (view) => navigation.push(view),
    runMutation(key, request, callbacks) { request(); callbacks.onSuccess(); },
  });
  click("ws97-requirement-new");
  submit("ws97-new-form", {}, { title: "   " + "x".repeat(161), type: "architecture-violation", priority: "urgent" });
  assert.deepEqual(payload, { title: "x".repeat(160), type: "architecture-violation",
    priority: "urgent", branch: "dev" });
  assert.equal(state.workspace97.newOpen, false);
  assert.deepEqual(navigation, ["tasks"]);
});

test("kr100: normal radar decision preserves the payload and expected version, then refreshes", async (t) => {
  forms(t);
  const original = { title: "synthetic", sourceVersion: "v1", decision: "candidate" };
  let reads = 0;
  const writes = [];
  const { controller, click, submit, state } = setup(createKr100Controller, "radar", {
    async readWorkbench() { return { items: [{ key: "k", version: ++reads, payload: original }] }; },
    async saveWorkbenchRecord(body) { writes.push(body); return {}; },
  });
  await controller.sync();
  click("kr100-radar", "k");
  submit("kr100-decision-form", { key: "k" }, { decision: "adopt", issueNumber: "17", reason: "ok" });
  await flush();
  assert.deepEqual(writes, [{ kind: "radar", expectedVersion: 1,
    payload: { ...original, decision: "adopt", issueNumber: 17, reason: "ok" } }]);
  assert.equal(state.kr100.radar[0].version, 2);
  assert.equal(state.kr100.radarKey, "k");
});
