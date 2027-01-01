import test from "node:test";
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { createApiClient } from "../apps/console/public/api-client.js";
import { createRnd98Controller } from "../apps/console/public/rnd98-controller.js";
import { renderTests98 } from "../apps/console/public/rnd98-views.js";
import { createV20Hub } from "./helpers/v20-hub.mjs";

async function fixture(t) {
  t.mock.method(globalThis, "FormData", function(form) { return new Map(Object.entries(form.fields || {})); });
  const qaToken = randomUUID();
  const hub = await createV20Hub(t, { integrationsEnv: { HUB_ADVANCED_ENABLED: "1", HUB_QA_RUNNER_TOKEN: qaToken } });
  const { cookie, body } = await hub.login();
  const requests = [], notices = [];
  const api = createApiClient({ fetch: (path, init) => {
    requests.push([init.method, path]);
    return fetch(hub.base + path, { ...init, headers: { ...init.headers, Cookie: cookie, Origin: hub.base } });
  } });
  api.setSnapshot(body.snapshot);
  const state = { mode: "live", view: "tests", snapshot: body.snapshot, pendingAction: "" };
  let pending;
  const controller = createRnd98Controller({ state, api, render() {}, toast: (message, tone) => notices.push([message, tone]),
    runMutation(key, request, options) {
      pending = (async () => {
        if (!options.isCurrent()) return;
        try { options.onSuccess?.(await request()); } catch (error) { options.onError?.(error); }
      })(); return pending;
    } });
  async function submit(id, fields) {
    const result = controller.handleSubmit({ preventDefault() {}, target: { id, fields, dataset: { context: state.rnd98.retentionToken }, checkValidity: () => true } });
    assert.equal(result, true); await pending;
  }
  return { hub, qaToken, api, state, controller, submit, requests, notices };
}

test("real HTTP retention UI proposes, approves, reads source detail and persists audited records", async t => {
  const f = await fixture(t);
  const { id: projectId, repo } = f.state.snapshot.project;
  const content = "test('isolated retained source', () => {});\n";
  const baseline = { passed: true, durationMs: 10, coveredLines: ["src/cart.js:1"], coveredBranches: [], killedMutants: ["m1"], survivedMutants: ["m2"] };
  const response = await f.hub.request("/api/healing/advanced/runner/test-retention", { method: "POST", headers: { Authorization: "Bearer " + f.qaToken }, body: {
    projectId, repo, requestId: "isolated-report", baselineSha: "a".repeat(40), policyVersion: 0,
    test: { path: "tests/cart.test.mjs", content, sha256: createHash("sha256").update(content).digest("hex") },
    baseline, candidate: { ...baseline, coveredLines: [...baseline.coveredLines, "src/cart.js:2"], killedMutants: ["m1", "m2"], survivedMutants: [] },
  } });
  assert.equal(response.status, 200); const receipt = await response.json();
  await f.controller.sync();
  assert.equal(f.state.rnd98.retention.decisions[0].retained, true);
  assert.equal(f.state.rnd98.retention.decisions[0].test.content, undefined);
  f.controller.handleClick(null, { dataset: { action: "rnd98-retention-detail", id: receipt.id } });
  for (let i = 0; i < 100 && f.state.rnd98.retentionDetailState === "loading"; i++) await new Promise(resolve => setTimeout(resolve, 5));
  assert.equal(f.state.rnd98.retentionDetailState, "ready");
  assert.equal(f.state.rnd98.retentionDetail.test.content, content);
  assert.match(renderTests98(f.state), /isolated retained source/);
  await f.submit("rnd98-retention-policy-form", { expectedVersion: "0", minNewCoverage: "2", minMutationPercent: "90", maxAddedMs: "100", reason: "隔离提议", confirm: "on" });
  const pending = f.state.rnd98.retention.pending; assert.ok(pending?.id);
  assert.equal((await f.api.readAdvanced("test-retention")).policy.version, 0);
  await f.submit("rnd98-retention-decision-form", { proposalId: pending.id, decision: "approve", reason: "隔离审批", confirm: "on" });
  const result = await f.api.readAdvanced("test-retention");
  assert.equal(result.policy.version, 1); assert.equal(result.pending, null);
  const persisted = JSON.parse(await readFile(join(f.hub.rootDir, "data/test-retention/console-state.json"), "utf8"));
  assert.deepEqual(persisted.testRetention.map(row => row.type), ["report", "proposal", "approve"]);
  assert.equal(persisted.activity.length, 3);
  await assert.rejects(f.api.writeAdvanced("test-retention/decision", { projectId, repo, id: pending.id, decision: "approve", reason: "重放" }), error => error.status === 409);
  await assert.rejects(f.api.writeAdvanced("test-retention/policy", { projectId: "other", repo, expectedVersion: 1, minNewCoverage: 2, minMutationPercent: 90, maxAddedMs: 100, reason: "跨项目" }), error => error.status === 409);
  assert.deepEqual(await f.api.readAdvanced("test-retention"), result);
  assert.equal(f.requests.some(([, path]) => path.includes("/runner/")), false);
});

test("real HTTP backend stale policy conflict remains visible with no success", async t => {
  const f = await fixture(t); await f.controller.sync();
  const { id: projectId, repo } = f.state.snapshot.project;
  await f.api.writeAdvanced("test-retention/policy", { projectId, repo, expectedVersion: 0, minNewCoverage: 3, minMutationPercent: 95, maxAddedMs: 100, reason: "另一页面先提交" });
  await f.submit("rnd98-retention-policy-form", { expectedVersion: "0", minNewCoverage: "2", minMutationPercent: "90", maxAddedMs: "100", reason: "旧页面提交", confirm: "on" });
  assert.match(renderTests98(f.state), /CONFLICT.*策略已更新或存在待审批/);
  assert.equal(f.notices.some(([, tone]) => tone === "success"), false);
});
