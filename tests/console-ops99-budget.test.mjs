import test from "node:test";
import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";
import { createV20Hub } from "./helpers/v20-hub.mjs";
import { createApiClient } from "../apps/console/public/api-client.js";
import { createOps99Controller } from "../apps/console/public/ops99-controller.js";
import { renderEngines99 } from "../apps/console/public/ops99-views.js";

const config = {
  provider: "openai", model: "fixture-model", budgetPerRun: 2, budgetDaily: 5, freeTier: true,
  params: { temperature: 0.4, contextLimit: 32000, toolPermissions: ["read", "git"] },
};

async function until(check) {
  for (let i = 0; i < 500; i++) {
    if (check()) return;
    await delay(5);
  }
  assert.fail("model-pool controller did not settle");
}

async function fixture(t, initial = config) {
  const hub = await createV20Hub(t, { integrationsEnv: { SUPERAGENT_MASTER_KEY: "isolated-budget-test-key" } });
  const session = await hub.login();
  const writes = [], notices = [];
  const api = createApiClient({ fetch: (path, init) => {
    if (init.method === "PUT") writes.push({ path, body: JSON.parse(init.body) });
    return fetch(hub.base + path, { ...init,
      headers: { ...init.headers, Cookie: session.cookie, Origin: hub.base } });
  } });
  api.setSnapshot(session.body.snapshot);
  const { pairingCode } = await api.superagentPairingCode({});
  const registered = await hub.request("/api/healing/superagent/register", { method: "POST",
    body: { pairingCode, machineName: "isolated-budget-test", clis: [] } });
  assert.equal(registered.status, 201);
  const { agent } = await registered.json();
  if (initial) await api.superagentPutModelConfig(agent.id, initial);
  const read = () => api.superagentModelConfig(agent.id).then(result => result.config);
  const state = { mode: "live", view: "engines", snapshot: session.body.snapshot, pendingAction: "", ruleFilters: {} };
  // Node has no browser form elements; only the FormData boundary is substituted.
  t.mock.method(globalThis, "FormData", function(form) { return new Map(Object.entries(form.fields)); });
  const controller = createOps99Controller({ state, api, render() {}, toast: (...args) => notices.push(args) });
  await controller.sync();
  const click = (action, id = agent.id) => controller.handleClick({}, { dataset: { action, id } });
  const form = (fields = {}) => {
    const html = renderEngines99(state, () => "");
    const tag = html.match(/<form id="ops99-config-form"[^>]*>/)?.[0];
    assert.ok(tag, "the current drawer exposes the real model form");
    const dataset = Object.fromEntries([...tag.matchAll(/data-([a-z]+)="([^"]*)"/g)].map(match => [match[1], match[2]]));
    return { id: "ops99-config-form", isConnected: true, dataset, fields: {
      provider: "openai", model: "fixture-model", budgetPerRun: "3", budgetDaily: "5", apiKey: "", ...fields,
    } };
  };
  const submit = async target => {
    assert.equal(controller.handleSubmit({ preventDefault() {}, target }), true);
    await until(() => !state.ops99.busy);
  };
  const open = async () => {
    click("ops99-config-open");
    await until(() => state.ops99.configState !== "loading");
  };
  return { hub, api, agent, state, controller, writes, notices, read, click, form, submit, open };
}

for (const initial of [
  config,
  { ...config, freeTier: false, params: { temperature: 0, contextLimit: null, toolPermissions: [] } },
  { ...config, params: { temperature: null, contextLimit: 1, toolPermissions: ["read"] } },
  { ...config, params: { ...config.params, toolPermissions: ["read,git", "工具，权限"] } },
]) {
  test(`model pool budget-only save preserves unedited params and freeTier: ${JSON.stringify(initial.params)}`, async t => {
    const f = await fixture(t, initial);
    const before = await f.read();
    await f.open();
    await f.submit(f.form());
    const after = await f.read();
    assert.equal(after.budgetPerRun, 3, "normal control: budget reaches the real HTTP service");
    assert.equal(after.budgetDaily, before.budgetDaily);
    assert.deepEqual(after.params, before.params, "unoffered parameters must survive a full-replacement PUT");
    assert.equal(after.freeTier, before.freeTier);
    assert.equal(after.provider, before.provider);
    assert.equal(after.model, before.model);
    assert.equal(Object.hasOwn(f.writes.at(-1).body, "apiKey"), false);
    assert.ok(f.notices.some(([, tone]) => tone === "success"));
  });
}

test("model pool keeps normal budget clearing, provider/model edits and optional key updates usable", async t => {
  const f = await fixture(t, { ...config, apiKey: "synthetic-original-1234" });
  const before = await f.read();
  await f.open();
  await f.submit(f.form({ provider: "other", model: "other-model", budgetPerRun: "0", budgetDaily: "" }));
  const budget = await f.read();
  assert.equal(budget.budgetPerRun, 0);
  assert.equal(budget.budgetDaily, null);
  assert.equal(budget.provider, "other");
  assert.equal(budget.model, "other-model");
  assert.equal(budget.keyFingerprint, before.keyFingerprint, "blank key leaves the stored key unchanged");
  await f.submit(f.form({ budgetPerRun: "4.5", apiKey: "  synthetic-replacement-5678  " }));
  const after = await f.read();
  assert.equal(after.budgetPerRun, 4.5);
  assert.equal(after.keyStatus, "active");
  assert.equal(after.keyMasked, "••••5678");
  assert.notEqual(after.keyFingerprint, before.keyFingerprint);
  assert.deepEqual(after.params, before.params);
  assert.equal(after.freeTier, before.freeTier);
  assert.equal(f.writes.at(-1).body.apiKey, "synthetic-replacement-5678");
});

test("model pool refuses to create configuration from a budget form when no full configuration exists", async t => {
  const f = await fixture(t, null);
  await f.open();
  const writes = f.writes.length;
  await f.submit(f.form());
  assert.equal(f.writes.length, writes, "missing configuration must refuse before HTTP PUT");
  assert.equal(await f.read(), null);
  assert.equal(f.notices.some(([, tone]) => tone === "success"), false);
});

for (const missing of ["provider", "model", "budgetPerRun", "budgetDaily", "freeTier", "params",
  "params.temperature", "params.contextLimit", "params.toolPermissions", "agentId"]) {
  test("model pool refuses an incomplete configuration read: " + missing, async t => {
    const f = await fixture(t);
    const before = await f.read();
    const realRead = f.api.superagentModelConfig;
    // Fault injection at the HTTP response boundary; the write path and persistence stay real.
    f.api.superagentModelConfig = async id => {
      const response = structuredClone(await realRead(id));
      const keys = missing.split(".");
      const owner = keys.length === 2 ? response.config.params : response.config;
      delete owner[keys.at(-1)];
      return response;
    };
    await f.open();
    f.api.superagentModelConfig = realRead;
    const writes = f.writes.length;
    await f.submit(f.form());
    assert.equal(f.writes.length, writes, "partial read must not cause a full-replacement write");
    assert.deepEqual(await f.read(), before);
  });
}

for (const [name, change] of [
  ["project", s => { s.snapshot.project.id += "-next"; }],
  ["repository", s => { s.snapshot.project.repo = "fixture/next"; }],
  ["session", s => { s.snapshot.csrfToken = "next-session"; }],
  ["branch", s => { s.snapshot.project.defaultBranch = "next"; }],
  ["namespace", s => { s.snapshot.monitoring.namespaces = ["next"]; }],
  ["reset", (_s, controller) => controller.reset()],
]) {
  test("model pool refuses a still-connected old form after changing " + name, async t => {
    const f = await fixture(t);
    await f.open();
    const old = f.form({ budgetPerRun: "99", apiKey: "synthetic-stale-key" });
    change(f.state, f.controller);
    await f.controller.sync();
    await f.open();
    const before = await f.read(), writes = f.writes.length;
    await f.submit(old);
    assert.equal(f.writes.length, writes, "matching agent ID must not authorize a previous context's form");
    assert.deepEqual(await f.read(), before);
    await f.submit(f.form());
    assert.equal(f.writes.length, writes + 1, "the new context's normal budget form remains usable");
    assert.equal((await f.read()).budgetPerRun, 3);
  });
}

test("model pool refuses a form from a previous opening of the same drawer", async t => {
  const f = await fixture(t);
  await f.open();
  const old = f.form({ budgetPerRun: "99" });
  f.click("ops99-config-close");
  await f.open();
  const writes = f.writes.length;
  await f.submit(old);
  assert.equal(f.writes.length, writes);
  await f.submit(f.form());
  assert.equal((await f.read()).budgetPerRun, 3);
});

test("model pool refuses loading, failed, disconnected and read-only budget forms", async t => {
  const f = await fixture(t);
  await f.open();
  const form = f.form();
  const before = await f.read(), writes = f.writes.length;
  for (const status of ["loading", "error"]) {
    f.state.ops99.configState = status;
    await f.submit(form);
  }
  f.state.ops99.configState = "ready";
  form.isConnected = false;
  await f.submit(form);
  form.isConnected = true;
  f.state.snapshot.storage = { status: "read-only" };
  await f.submit(form);
  assert.equal(f.writes.length, writes);
  assert.deepEqual(await f.read(), before);
});
