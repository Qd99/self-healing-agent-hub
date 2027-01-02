import test from "node:test";
import assert from "node:assert/strict";
import { createDemoSnapshot } from "../apps/console/public/data.js";
import { initialOps99State } from "../apps/console/public/ops99-model.js";
import { createOps99Controller } from "../apps/console/public/ops99-controller.js";
import { renderActivity99, renderEngines99, renderHealing99, renderMetrics99 } from "../apps/console/public/ops99-views.js";

const tick = () => new Promise(resolve => setImmediate(resolve));
const deferred = () => { let resolve, reject; const promise = new Promise((a, b) => { resolve = a; reject = b; }); return { promise, resolve, reject }; };
function setup(view = "healing", overrides = {}) {
  const snapshot = createDemoSnapshot(Date.now());
  snapshot.mode = "live";
  snapshot.csrfToken = "session-a";
  snapshot.monitoring.namespaces = ["test", "dev"];
  const state = { mode: "live", view, snapshot, authRequired: false, activityFilters: {}, activityPage: 1, activityPageSize: 20 };
  const calls = [];
  const api = {
    superagentAgents: async () => ({ agents: [] }), superagentRuns: async () => ({ runs: [] }),
    readMonitoringFindings: async ({ namespace, page }) => { calls.push(["findings", namespace, page]); return { projectId: snapshot.project.id, namespace, page, pageSize: 15, total: 0, enabled: true, items: [] }; },
    readWorkbench: async (kind, { namespace }) => { calls.push([kind, namespace]); return { namespace, items: [] }; },
    ...overrides,
  };
  const messages = [];
  const controller = createOps99Controller({ state, api, render() {}, toast: (...args) => messages.push(args) });
  const click = (action, value, id) => controller.handleClick({}, { dataset: { action, value, id } });
  return { state, api, calls, controller, click, messages };
}

test("prototype ops tabs expose live reads and disable unavailable alert writes", () => {
  const { state } = setup();
  state.ops99.healingTab = "alerts";
  state.ops99.alertState = "ready";
  state.ops99.alertRules = { namespace: "test", items: [{ name: "CPU <busy>", namespace: "test", expression: "up < 1", health: "ok", group: "nodes", durationSeconds: 60 }] };
  state.ops99.activeAlerts = { namespace: "test", items: [] };
  const html = renderHealing99(state, () => "原自愈");
  assert.match(html, /role="tablist"/);
  assert.match(html, /告警运营台/);
  assert.match(html, /CPU &lt;busy&gt;/);
  assert.match(html, /#121/);
  for (const label of ["新建规则", "编辑", "启停", "确认 ack", "静默", "通知路由", "测试通知"])
    assert.match(html, new RegExp(`<button[^>]*disabled[^>]*>${label}</button>`));
  assert.doesNotMatch(html, /data-action="toggle-rule"/);
});

test("monitoring remains reachable from metrics; unknown costs stay unknown", () => {
  const { state } = setup("metrics");
  const html = renderMetrics99(state);
  assert.match(html, /Prometheus \/ Grafana/);
  assert.match(html, /成本与预算/);
  assert.match(html, /完整性能监控/);
  state.ops99.metricsTab = "monitor";
  assert.match(renderMetrics99(state), /运行 PromQL/);
  state.view = "engines";
  state.ops99.enginesTab = "pool";
  state.ops99.agents = [{ id: "a", name: "A", status: "online" }];
  state.ops99.configAgent = "a"; state.ops99.configState = "ready";
  state.ops99.configByAgent.a = { provider: "p", model: "m" };
  assert.doesNotMatch(renderEngines99(state, () => ""), /0 \/ 0 · 0 个 Run/);
});

test("alert reads are independent of failing agent usage and bound to namespace", async () => {
  const { state, controller, calls } = setup("healing", { superagentAgents: async () => { throw new Error("agents unavailable"); } });
  state.ops99.healingTab = "alerts";
  await controller.sync();
  assert.equal(state.ops99.superState, "error");
  assert.equal(state.ops99.findingsState, "ready");
  assert.equal(state.ops99.alertState, "ready");
  assert.deepEqual(calls.filter(row => row[0] !== "findings"), [["alert-rules", "test"], ["alerts", "test"]]);
});

test("late findings cannot overwrite selected namespace or a new login", async () => {
  const pending = deferred();
  const s = setup("healing", { readMonitoringFindings: ({ namespace, page }) => namespace === "test" ? pending.promise : Promise.resolve({ projectId: s.state.snapshot.project.id, namespace, page, pageSize: 15, total: 0, enabled: true, items: [] }) });
  const first = s.controller.sync();
  await tick();
  s.click("ops99-namespace", "dev");
  await tick();
  pending.resolve({ projectId: s.state.snapshot.project.id, namespace: "test", page: 1, pageSize: 15, total: 0, enabled: true, items: [] });
  await first; await tick();
  assert.equal(s.state.ops99.findings.namespace, "dev");
  s.state.snapshot.csrfToken = "session-b";
  await s.controller.sync();
  assert.equal(s.state.ops99.namespace, "");
  assert.equal(s.state.ops99.findings.namespace, "test");
});

test("cross-namespace alert responses fail closed", async () => {
  const { state, controller } = setup("healing", { readWorkbench: async () => ({ namespace: "other", items: [] }) });
  state.ops99.healingTab = "alerts";
  await controller.sync();
  assert.equal(state.ops99.alertState, "error");
  assert.equal(state.ops99.alertRules, null);
  assert.equal(state.ops99.activeAlerts, null);
});

test("unconfigured namespaces remain unknown without inventing empty findings", async () => {
  const { state, controller } = setup();
  state.snapshot.monitoring.namespaces = [];
  await controller.sync();
  assert.equal(state.ops99.findingsState, "error");
  assert.equal(state.ops99.findings, null);
  assert.match(renderHealing99(state, () => ""), /<span>触发中<\/span><strong>未采集<\/strong>/);
});

test("activity renders audit messages and retains all existing filters", () => {
  const { state } = setup("activity");
  state.snapshot.activity = [{ id: "a", action: "approve", actor: "owner", level: "success", at: new Date().toISOString(), message: "实际审计消息 <safe>" }];
  state.ops99 = initialOps99State();
  const html = renderActivity99(state);
  assert.match(html, /实际审计消息 &lt;safe&gt;/);
  assert.match(html, /id="activity-search"/);
  assert.match(html, /id="activity-category"/);
  assert.match(html, /id="activity-level"/);
  assert.match(html, /id="activity-days"/);
});

test("an older namespace failure cannot clear a newer successful read after switching back", async () => {
  const pending = deferred();
  let count = 0;
  const s = setup("healing", { readMonitoringFindings: ({ namespace, page }) => ++count === 1 ? pending.promise : Promise.resolve({ projectId: s.state.snapshot.project.id, namespace, page, pageSize: 15, total: 0, enabled: true, items: [] }) });
  const first = s.controller.sync();
  await tick();
  s.click("ops99-namespace", "dev"); await tick();
  s.click("ops99-namespace", "test"); await tick();
  assert.equal(s.state.ops99.findingsState, "ready");
  pending.reject(new Error("older namespace failed"));
  await first;
  assert.equal(s.state.ops99.findingsState, "ready");
  assert.equal(s.state.ops99.findings.namespace, "test");
});

test("dispatch requires current firing finding, online agent, confirmation and a bound receipt", async t => {
  const previous = globalThis.FormData;
  globalThis.FormData = class { constructor(form) { this.values = new Map(Object.entries(form.values)); } get(key) { return this.values.get(key); } };
  t.after(() => { globalThis.FormData = previous; });
  const calls = [];
  const s = setup("healing", { superagentCreateRun: async body => { calls.push(body); return {}; } });
  const o = s.state.ops99;
  o.superState = "ready"; o.findingsState = "ready"; o.findingId = "f";
  o.agents = [{ id: "agent-a", name: "A", status: "online" }];
  const row = { id: "f", namespace: "test", status: "firing", taskId: null, alertName: "CPU", events: [] };
  o.findings = { items: [row] };
  const form = { id: "ops99-dispatch-form", dataset: { id: "f" }, values: { agentId: "agent-a" }, isConnected: true };
  const submit = () => s.controller.handleSubmit({ target: form, preventDefault() {} });
  submit(); await tick(); assert.equal(calls.length, 0);
  form.values.confirm = "on";
  row.status = "resolved"; submit(); await tick(); assert.equal(calls.length, 0);
  row.status = "firing"; row.taskId = "already-linked"; submit(); await tick(); assert.equal(calls.length, 0);
  row.taskId = null; submit(); await tick();
  assert.equal(calls.length, 1);
  assert.match(calls[0].task, /合并\/晋级\/部署须走审批/);
  assert.equal(s.messages.some(([, tone]) => tone === "success"), false, "empty receipt must never report success");
  s.api.superagentCreateRun = async ({ agentId }) => ({ run: { id: "diagnostic-run", agentId, status: "queued" } });
  submit(); await tick();
  assert.equal(s.messages.some(([, tone]) => tone === "success"), true);
  assert.match(o.dispatchNote, /不表示已关联修复或告警恢复/);
  assert.equal(row.taskId, null);
});
