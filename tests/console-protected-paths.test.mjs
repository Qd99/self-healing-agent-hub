import test from "node:test";
import assert from "node:assert/strict";
import { createDemoSnapshot } from "../apps/console/public/data.js";
import { createOps99Controller } from "../apps/console/public/ops99-controller.js";
import { renderEngines99, renderHealing99 } from "../apps/console/public/ops99-views.js";

const tick = () => new Promise(resolve => setImmediate(resolve));
const changeId = "a".repeat(64);
function setup(t) {
  const snapshot = createDemoSnapshot(Date.now());
  snapshot.mode = "live"; snapshot.csrfToken = "fixture-session";
  snapshot.storage = { status: "ready" }; snapshot.capabilities.approveProtectedPaths = true;
  snapshot.protectedPathChange = { changeId, previousPaths: ["deploy/"], protectedPaths: ["<infra>/"] };
  const state = { mode: "live", view: "engines", snapshot, pendingAction: "" };
  const calls = [], prompts = [], notices = [], mutations = [];
  let confirm = true;
  t.mock.method(globalThis, "FormData", function (form) { return new Map(Object.entries(form.values)); });
  const previousWindow = Object.getOwnPropertyDescriptor(globalThis, "window");
  Object.defineProperty(globalThis, "window", { configurable: true, value: { confirm: message => { prompts.push(message); return confirm; } } });
  t.after(() => previousWindow ? Object.defineProperty(globalThis, "window", previousWindow) : delete globalThis.window);
  const api = {
    callExisting: async (action, options) => {
      calls.push({ action, options });
      const next = structuredClone(snapshot);
      delete next.protectedPathChange; next.capabilities.approveProtectedPaths = false;
      next.safety.protectedPaths = [".git", "<infra>/"];
      return { snapshot: next, message: "已批准合成保护清单变更" };
    },
  };
  const runMutation = async (key, request, handlers) => {
    mutations.push(key); state.pendingAction = key;
    try {
      const result = await request();
      if (!handlers.isCurrent()) return null;
      state.snapshot = result.snapshot;
      handlers.onSuccess?.(result);
      return result;
    } catch (error) { if (handlers.isCurrent()) handlers.onError?.(error); }
    finally { state.pendingAction = ""; }
  };
  const controller = createOps99Controller({ state, api, render() {}, runMutation, toast: (...args) => notices.push(args) });
  state.ops99.enginesTab = "policy"; state.ops99.healingTab = "policy";
  const form = (values = {}, dataset = {}) => ({ id: "ops99-protected-paths-form", isConnected: true,
    dataset: { changeId: state.snapshot.protectedPathChange?.changeId, project: state.snapshot.project.id, repo: state.snapshot.project.repo,
      branch: state.snapshot.project.defaultBranch, session: state.ops99.protectedPathsToken, ...dataset },
    values: { reason: "已核对增加和移除的规则", confirm: "on", ...values } });
  const submit = async form => { assert.equal(controller.handleSubmit({ target: form, preventDefault() {} }), true); await tick(); };
  return { state, api, controller, calls, mutations, prompts, notices, form, submit, denyConfirm: () => { confirm = false; } };
}

test("prototype strategy pages expose the existing protected-path diff and exact version approval", t => {
  const s = setup(t);
  for (const renderer of [renderEngines99, renderHealing99]) {
    const html = renderer(s.state, () => "");
    assert.match(html, /待审批的保护清单/); assert.match(html, /新增规则/); assert.match(html, /移除规则/);
    assert.match(html, /&lt;infra&gt;/); assert.doesNotMatch(html, /<infra>/);
    assert.match(html, /ops99-protected-paths-form/); assert.ok(html.includes(changeId));
    assert.match(html, /后端不保存|不会保存/);
  }
});

test("protected-path approval reuses canonical command body and shared runMutation", async t => {
  const s = setup(t); await s.submit(s.form());
  assert.deepEqual(s.mutations, ["protected-paths-approve"]);
  assert.deepEqual(s.calls, [{ action: "protectedPathsApprove", options: { id: undefined, body: { changeId } } }]);
  assert.match(s.prompts[0], /内置保护始终生效/);
  assert.equal(s.state.snapshot.protectedPathChange, undefined);
  assert.ok(s.state.snapshot.safety.protectedPaths.includes(".git"));
});

test("missing confirmation or local reason and declined native confirmation never write", async t => {
  const s = setup(t);
  for (const fields of [{ confirm: "" }, { reason: " " }, { reason: "a".repeat(301) }]) await s.submit(s.form(fields));
  assert.equal(s.prompts.length, 0);
  s.denyConfirm(); await s.submit(s.form());
  assert.equal(s.prompts.length, 1); assert.equal(s.calls.length, 0);
});

test("protected-path capability is distinct from general approval and all readonly contexts deny writes", async t => {
  const s = setup(t);
  for (const [object, key, value] of [
    [s.state.snapshot.capabilities, "approveProtectedPaths", false], [s.state.snapshot.storage, "status", "read-only"],
    [s.state, "mode", "demo"], [s.state, "authRequired", true], [s.state, "pendingAction", "other-write"],
    [s.state, "error", "offline"], [s.state, "stale", true],
  ]) { const old = object[key]; object[key] = value; await s.submit(s.form()); object[key] = old; }
  assert.equal(s.calls.length, 0);
});

test("stale change fingerprint, detached DOM and project/repo/branch/session changes cannot write", async t => {
  const s = setup(t); const original = s.form();
  s.state.snapshot.protectedPathChange.changeId = "b".repeat(64);
  await s.submit(original);
  const detached = s.form(); detached.isConnected = false; await s.submit(detached);
  for (const key of ["project", "repo", "branch", "session"]) await s.submit(s.form({}, { [key]: "stale" }));
  assert.equal(s.calls.length, 0); assert.equal(s.prompts.length, 0);
});

test("no pending change never invents an approval form", t => {
  const s = setup(t); delete s.state.snapshot.protectedPathChange;
  assert.doesNotMatch(renderEngines99(s.state, () => ""), /ops99-protected-paths-form/);
});

test("backend conflict and lost receipt never report success or retry", async t => {
  const s = setup(t);
  for (const error of [Object.assign(new Error("保护清单已变化"), { status: 409 }), new Error("network offline")]) {
    s.api.callExisting = async () => { s.calls.push(error.message); throw error; };
    await s.submit(s.form());
  }
  assert.equal(s.calls.length, 2);
  assert.equal(s.notices.some(([, tone]) => tone === "success"), false);
});

test("late approval receipt or late 401 cannot affect the next project", async t => {
  const s = setup(t); let reject;
  s.api.callExisting = () => new Promise((resolve, no) => { reject = no; });
  await s.submit(s.form());
  s.state.snapshot = { ...s.state.snapshot, project: { ...s.state.snapshot.project, id: "next", repo: "other/repo" } };
  reject(Object.assign(new Error("old session expired"), { status: 401 })); await tick();
  assert.equal(Boolean(s.state.authRequired), false);
  assert.equal(s.state.snapshot.project.id, "next");
  assert.equal(s.notices.length, 0);
});
