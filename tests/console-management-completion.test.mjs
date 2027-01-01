import assert from "node:assert/strict";
import test from "node:test";
import { createApiClient } from "../apps/console/public/api-client.js";
import { createV20Hub } from "./helpers/v20-hub.mjs";

async function fixture(t) {
  const hub = await createV20Hub(t);
  const { cookie, body } = await hub.login();
  const requests = [];
  const client = createApiClient({
    fetch: (path, init) => {
      requests.push({ path, ...init });
      return fetch(hub.base + path, {
        ...init, headers: { ...init.headers, Cookie: cookie, Origin: hub.base },
      });
    },
  });
  client.setSnapshot(body.snapshot);
  return { client, requests, snapshot: body.snapshot };
}

test("repair policy UI transport persists real proposals and rejects stale decisions", async t => {
  const { client, requests, snapshot } = await fixture(t);
  const { project, safety } = snapshot;
  assert.deepEqual(await client.readRepairPolicy(), { active: null, pending: null });
  const scope = { projectId: project.id, repo: project.repo };
  const proposal = { ...scope, branch: project.defaultBranch, expectedRevision: 0,
    checks: safety.requiredChecks.map((id, index) => ({ id, digest: String(index + 1).repeat(64) })),
    prepareDigest: null, writePaths: ["src/"], allowPublish: false, reason: "隔离接口验收" };
  const pending = await client.proposeRepairPolicy(proposal);
  assert.equal(typeof pending.id, "string");
  assert.equal((await client.readRepairPolicy()).pending.id, pending.id);
  const decision = { ...scope, id: pending.id, decision: "approve", reason: "确认当前待审策略" };
  await client.decideRepairPolicy(decision);
  const approved = await client.readRepairPolicy();
  assert.deepEqual(approved.active, pending.policy);
  assert.equal(approved.pending, null);
  await assert.rejects(client.decideRepairPolicy(decision), error => error.status === 409);
  await assert.rejects(client.proposeRepairPolicy({ ...proposal, repo: "other/project" }),
    error => error.code === "REPAIR_SCOPE_DENIED");
  assert.deepEqual(await client.readRepairPolicy(), approved);
  for (const request of requests.filter(r => r.method === "POST")) {
    assert.equal(request.credentials, "same-origin");
    assert.equal(request.headers["X-Heal-CSRF"], snapshot.csrfToken);
    assert.equal(request.headers.Authorization, undefined);
  }
});

test("advanced completion routes reach existing manager handlers and preserve disabled errors", async t => {
  const { client, requests } = await fixture(t);
  const writes = ["test-retention/policy", "test-retention/decision", "trace-quality/merged"];
  await assert.rejects(client.readAdvanced("test-retention", { id: "entry /?#" }),
    error => error.status === 403 && error.code === "ADVANCED_DISABLED");
  for (const kind of writes) {
    await assert.rejects(client.writeAdvanced(kind, {}),
      error => error.status >= 400 && error.code !== "INVALID_ACTION");
  }
  assert.deepEqual(requests.map(r => [r.method, r.path]), [
    ["GET", "/api/healing/advanced/test-retention?id=entry+%2F%3F%23"],
    ...writes.map(kind => ["POST", "/api/healing/advanced/" + kind]),
  ]);
});

test("completion transport keeps runner and unknown endpoints outside manager access", async t => {
  const { client, requests } = await fixture(t);
  for (const kind of ["runner/test-retention", "runner/claim", "../worker/claim", "otlp/v1/traces"]) {
    await assert.rejects(client.writeAdvanced(kind, {}), error => error.code === "INVALID_ACTION");
    await assert.rejects(client.readAdvanced(kind), error => error.code === "INVALID_ACTION");
  }
  assert.equal(requests.length, 0);
  client.clearSession();
  await assert.rejects(client.proposeRepairPolicy({}), error => error.code === "CSRF_REQUIRED");
  await assert.rejects(client.decideRepairPolicy({}), error => error.code === "CSRF_REQUIRED");
  await assert.rejects(client.writeAdvanced("trace-quality/merged", {}), error => error.code === "CSRF_REQUIRED");
  assert.equal(requests.length, 0);
});
