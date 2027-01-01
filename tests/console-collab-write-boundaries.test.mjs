import assert from "node:assert/strict";
import test from "node:test";
import { mkdir, mkdtemp, rename, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createV20Hub } from "./helpers/v20-hub.mjs";
import { createApiClient } from "../apps/console/public/api-client.js";
import { createCollabController } from "../apps/console/public/collab-controller.js";
import { createSuperagentService } from "../apps/healing-hub/src/superagent-service.mjs";

async function fixture(t) {
  const hub = await createV20Hub(t);
  const session = await hub.login();
  let losePath = "";
  const requests = [];
  const client = createApiClient({ fetch: async (path, init) => {
    const response = await fetch(hub.base + path, { ...init,
      headers: { ...init.headers, Cookie: session.cookie, Origin: hub.base } });
    requests.push({ path, method: init.method, body: init.body && JSON.parse(init.body) });
    if (losePath === path && init.method === "POST" && response.ok) {
      losePath = ""; await response.arrayBuffer(); throw Error("lost persisted ACK");
    }
    return response;
  } });
  client.setSnapshot(session.body.snapshot);
  const pairing = await client.superagentPairingCode({});
  const registered = await hub.request("/api/healing/superagent/register", { method: "POST",
    body: { pairingCode: pairing.pairingCode, machineName: "isolated-test", agentName: "fixture", clis: [] } });
  assert.equal(registered.status, 201);
  const { agent } = await registered.json();
  return { hub, client, agent, requests, snapshot: session.body.snapshot, lose(path) { losePath = path; } };
}

for (const action of ["run", "message", "plan", "room"]) {
  test("lost " + action + " acknowledgement can be retried without duplicating persisted effects", async t => {
    const f = await fixture(t);
    const room = (await f.client.superagentRooms()).rooms[0];
    const base = "/api/healing/superagent/";
    const operations = {
      run: { path: base + "runs", write: () => f.client.superagentCreateRun({ agentId: f.agent.id, task: "once" }),
        read: async () => (await f.client.superagentRuns()).runs.filter(r => r.task === "once") },
      message: { path: base + "rooms/" + room.id + "/messages",
        write: () => f.client.superagentPostMessage(room.id, { text: "once", mentions: [f.agent.id] }),
        read: async () => (await f.client.superagentMessages(room.id)).messages.filter(m => m.text === "once") },
      plan: { path: base + "plans", write: () => f.client.superagentCreatePlan({ roomId: room.id, goal: "once", template: "default" }),
        read: async () => (await f.client.superagentPlans()).plans.filter(p => p.goal === "once") },
      room: { path: base + "rooms", write: () => f.client.superagentCreateRoom({ type: "task", name: "once" }),
        read: async () => (await f.client.superagentRooms()).rooms.filter(r => r.name === "once") },
    };
    const operation = operations[action];
    f.lose(operation.path);
    await assert.rejects(operation.write(), error => error.code === "NETWORK_ERROR");
    assert.equal((await operation.read()).length, 1);
    const beforeRuns = (await f.client.superagentRuns()).runs.length;
    await operation.write();
    assert.equal((await operation.read()).length, 1);
    assert.equal((await f.client.superagentRuns()).runs.length, beforeRuns);
    const posts = f.requests.filter(r => r.path === operation.path && r.method === "POST");
    assert.equal(posts.length, 2);
    assert.equal(typeof posts[0].body.requestId, "string");
    assert.equal(posts[0].body.requestId, posts[1].body.requestId);
    await operation.write();
    assert.equal((await operation.read()).length, 2, "a confirmed new user intent stays possible");
  });
}

test("the same request ID binds its actor, command and content", async t => {
  const f = await fixture(t);
  const body = { requestId: crypto.randomUUID(), agentId: f.agent.id, task: "original" };
  const one = await f.client.superagentCreateRun(body);
  assert.equal((await f.client.superagentCreateRun(body)).run.id, one.run.id);
  await assert.rejects(f.client.superagentCreateRun({ ...body, task: "changed" }),
    error => error.status === 409 && error.code === "IDEMPOTENCY_CONFLICT");
  await assert.rejects(f.client.superagentCreateRoom({ requestId: body.requestId, type: "task", name: "changed-command" }),
    error => error.status === 409 && error.code === "IDEMPOTENCY_CONFLICT");
  assert.equal((await f.client.superagentRuns()).runs.length, 1);
});

test("collaboration replay survives restart, keeps actor isolation and emits each effect once", async t => {
  const dataDir = await mkdtemp(join(tmpdir(), "collab-replay-"));
  let service = createSuperagentService({ dataDir });
  t.after(async () => { await service.close(); await rm(dataDir, { recursive: true, force: true }); });
  const pairing = await service.createPairingCode({}, "one");
  const { agent } = await service.registerRuntime({ pairingCode: pairing.pairingCode,
    machineName: "isolated", agentName: "fixture", clis: [] });
  const body = { requestId: crypto.randomUUID(), agentId: agent.id, task: "restart-once" };
  const first = await service.createRun(body, "one");
  const before = await service.listEvents();
  await service.close(); service = createSuperagentService({ dataDir });
  const replay = await service.createRun({ task: body.task, agentId: body.agentId, requestId: body.requestId }, "one");
  assert.deepEqual(replay, first, "field order does not change intent identity");
  assert.deepEqual(await service.listEvents(), before, "replay emits no duplicate event");
  assert.equal((await service.listRuns()).runs.length, 1);
  const other = await service.createRun(body, "two");
  assert.notEqual(other.run.id, first.run.id, "a different actor owns a different intent");
  const concurrent = { ...body, requestId: crypto.randomUUID(), task: "concurrent-once" };
  const results = await Promise.all(Array.from({ length: 5 }, () => service.createRun(concurrent, "one")));
  assert.equal(new Set(results.map(result => result.run.id)).size, 1);
  assert.equal((await service.listRuns()).runs.length, 3);
});

test("a real read-only manager snapshot blocks collaboration writes in UI and at HTTP boundary", async t => {
  const f = await fixture(t);
  await f.client.readRepairPolicy();
  const file = join(f.hub.rootDir, "data/console-state.json");
  await rename(file, file + ".backup"); await mkdir(file);
  try {
    const project = f.snapshot.project;
    await assert.rejects(f.client.proposeRepairPolicy({ projectId: project.id, repo: project.repo,
      branch: project.defaultBranch, expectedRevision: 0, checks: [{ id: "unit", digest: "a".repeat(64) }],
      prepareDigest: null, writePaths: ["src/"], allowPublish: false, reason: "isolated write fault" }),
    error => error.status === 503);
    const state = { mode: "live", view: "agents", pendingAction: "", snapshot: await f.client.getSnapshot() };
    assert.equal(state.snapshot.storage.status, "read-only");
    t.mock.method(globalThis, "FormData", function(form) { return new Map(Object.entries(form.fields)); });
    t.mock.method(globalThis, "setInterval", () => 0);
    const controller = createCollabController({ state, api: f.client, render() {}, toast() {}, go() {} });
    t.after(controller.reset);
    state.collab.agents = [f.agent]; state.collab.selectedAgent = f.agent.id;
    const before = f.requests.filter(r => r.method !== "GET").length;
    controller.handleSubmit({ preventDefault() {}, target: { id: "collab-run-form",
      dataset: { agent: f.agent.id }, fields: { task: "forbidden", estimatedCost: "1" } } });
    await new Promise(resolve => setTimeout(resolve, 50));
    assert.equal(f.requests.filter(r => r.method !== "GET").length, before);
    await assert.rejects(f.client.superagentCreateRun({ agentId: f.agent.id, task: "forbidden-direct" }),
      error => error.status === 503 && error.code === "STORE_READ_ONLY");
    assert.equal((await f.client.superagentRuns()).runs.length, 0);
  } finally { await rm(file, { recursive: true }); await rename(file + ".backup", file); }
});
