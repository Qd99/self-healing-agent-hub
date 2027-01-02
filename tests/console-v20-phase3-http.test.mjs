import test from "node:test";
import assert from "node:assert/strict";
import { createV20Hub } from "./helpers/v20-hub.mjs";

async function login(hub) {
  const session = await hub.login();
  return session;
}

function writeHeaders(hub, session) {
  return {
    Cookie: session.cookie,
    Origin: hub.base,
    "Content-Type": "application/json",
    "X-Heal-CSRF": session.csrf,
  };
}

test("Phase 3 live Hub persists trust ladder, budget policy and rejects stale revisions", async (t) => {
  const hub = await createV20Hub(t);
  const session = await login(hub);
  const trust = await hub.request("/api/healing/trust-ladder", { headers: { Cookie: session.cookie } });
  assert.equal(trust.status, 200);
  const current = await trust.json();
  assert.equal(current.enabled, false);
  assert.equal(current.note, "未启用自动放行策略");

  const saved = await hub.request("/api/healing/trust-ladder", {
    method: "PUT",
    headers: writeHeaders(hub, session),
    body: { enabled: true, expectedConfigRevision: current.configRevision },
  });
  assert.equal(saved.status, 200, await saved.clone().text());
  const stale = await hub.request("/api/healing/trust-ladder", {
    method: "PUT",
    headers: writeHeaders(hub, session),
    body: { enabled: false, expectedConfigRevision: current.configRevision },
  });
  assert.equal(stale.status, 409);

  const budget = await hub.request("/api/healing/budget/policy", { headers: { Cookie: session.cookie } });
  const policy = await budget.json();
  const budgetSaved = await hub.request("/api/healing/budget/policy", {
    method: "PUT",
    headers: writeHeaders(hub, session),
    body: { dailyLimitUsd: 12, expectedConfigRevision: policy.configRevision },
  });
  assert.equal(budgetSaved.status, 200, await budgetSaved.clone().text());
  const budgetStale = await hub.request("/api/healing/budget/policy", {
    method: "PUT",
    headers: writeHeaders(hub, session),
    body: { dailyLimitUsd: 3, expectedConfigRevision: policy.configRevision },
  });
  assert.equal(budgetStale.status, 409);

  const sim = await hub.request("/api/healing/engine/simulate", {
    method: "POST",
    headers: writeHeaders(hub, session),
    body: { taskType: "no-such-type" },
  });
  assert.equal(sim.status, 200);
  assert.equal((await sim.json()).message, "未命中任何规则（fallback 默认策略）");

  const ai = await hub.request("/api/healing/metrics/ai?window=24h", { headers: { Cookie: session.cookie } });
  assert.equal(ai.status, 200);
  const metrics = await ai.json();
  assert.equal(metrics.empty, true);
  assert.equal(metrics.note, "暂无模型调用遥测");

  const alerts = await hub.request("/api/healing/alerts/instances", { headers: { Cookie: session.cookie } });
  assert.equal(alerts.status, 200);
  const feed = await alerts.json();
  assert.equal(feed.configured, false);
  assert.equal(feed.items.length, 0);

  const ack = await hub.request("/api/healing/alerts/instances/demo-alert/ack", {
    method: "POST",
    headers: writeHeaders(hub, session),
    body: {},
  });
  assert.equal(ack.status, 200);
  const silenced = await hub.request("/api/healing/alerts/silences", {
    method: "POST",
    headers: writeHeaders(hub, session),
    body: { alertId: "demo-alert", match: "demo-alert", reason: "qa" },
  });
  assert.equal(silenced.status, 201);

  const monitoring = {
    expectedConfigRevision: 0,
    monitoring: {
      grafana: {
        baseUrl: "https://grafana.fixture.invalid",
        dashboardUid: "agent-hub",
        dashboardSlug: "agent-hub",
        namespaceVariable: "namespace",
        datasourceVariable: "datasource",
      },
      datasource: { type: "prometheus", uid: "fixture-source", name: "fixture" },
      namespaces: ["agent-hub"],
    },
  };
  const snap = await (await hub.request("/api/healing/snapshot", { headers: { Cookie: session.cookie } })).json();
  monitoring.expectedConfigRevision = snap.configRevisions.monitoring;
  const savedMonitor = await hub.request("/api/healing/monitoring", {
    method: "PUT",
    headers: writeHeaders(hub, session),
    body: monitoring,
  });
  assert.equal(savedMonitor.status, 200, await savedMonitor.clone().text());
  const conflict = await hub.request("/api/healing/monitoring", {
    method: "PUT",
    headers: writeHeaders(hub, session),
    body: monitoring,
  });
  assert.equal(conflict.status, 409);
});
