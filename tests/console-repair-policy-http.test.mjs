import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createV20Hub } from "./helpers/v20-hub.mjs";
import { createApiClient } from "../apps/console/public/api-client.js";
import { createOps99Controller } from "../apps/console/public/ops99-controller.js";
import { renderEngines99 } from "../apps/console/public/ops99-views.js";

async function until(check) {
  for (let i = 0; i < 500; i++) {
    if (check()) return;
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  assert.fail("隔离 HTTP 等待超时");
}

async function fixture(t) {
  const hub = await createV20Hub(t, { integrationsEnv: {}, integrationsConfig: {} });
  const session = await hub.login();
  const calls = [], notices = [], persisted = [];
  const client = createApiClient({ fetch: async (path, init) => {
    const response = await fetch(hub.base + path, { ...init, headers: { ...init.headers, Cookie: session.cookie, Origin: hub.base } });
    if (path.includes("/repair-policy")) calls.push({ path, method: init.method, status: response.status,
      body: init.body ? JSON.parse(init.body) : null, response: await response.clone().json(),
      csrf: init.method === "GET" || init.headers["X-Heal-CSRF"] === session.csrf,
      noBearer: !init.headers.Authorization, sameOrigin: init.credentials === "same-origin" });
    return response;
  } });
  client.setSnapshot(session.body.snapshot);
  const state = { mode: "live", view: "engines", snapshot: session.body.snapshot, pendingAction: "" };
  t.mock.method(globalThis, "FormData", function (form) { return new Map(Object.entries(form.values)); });
  const runMutation = async (key, request, handlers) => {
    state.pendingAction = key;
    try {
      const result = await request();
      if (handlers.isCurrent()) await handlers.onSuccess(result);
    } catch (error) { if (handlers.isCurrent()) handlers.onError(error); }
    finally { state.pendingAction = ""; }
  };
  const controller = createOps99Controller({ state, api: client, render() {}, runMutation, toast: (...args) => notices.push(args) });
  const file = join(hub.rootDir, "data/console-state.json");
  const scope = { projectId: state.snapshot.project.id, repo: state.snapshot.project.repo };
  const policyFields = { checks: [{ id: "unit", digest: "a".repeat(64) }], prepareDigest: null, writePaths: ["src/"], allowPublish: false };
  const proposal = revision => ({ ...scope, branch: state.snapshot.project.defaultBranch, expectedRevision: revision, ...policyFields, reason: "外部并发合成提议" });
  const decision = (id, value = "approve") => ({ ...scope, id, decision: value, reason: "外部并发合成审批" });
  const form = (kind, fields = {}, dataset = {}) => {
    const p = state.ops99.repairPolicy;
    return { id: `ops99-repair-${kind}-form`, isConnected: true,
      dataset: { token: p.token, revision: String(p.data?.active?.revision ?? 0), id: p.data?.pending?.id || "", ...dataset },
      values: { reason: "隔离 UI 用户路径核验", confirm: "on", ...fields } };
  };
  const propose = (fields = {}) => form("propose", { checks: JSON.stringify(policyFields.checks), prepareDigest: "", writePaths: "src/", ...fields });
  const submit = async form => {
    assert.equal(controller.handleSubmit({ target: form, preventDefault() {} }), true);
    await until(() => !state.ops99.repairPolicy.busy && !state.pendingAction && state.ops99.repairPolicy.status !== "loading");
  };
  const capture = async label => {
    const stored = JSON.parse(await readFile(file, "utf8"));
    const rows = stored.repairPolicies || [];
    persisted.push({ label, rows: structuredClone(rows) });
    return rows;
  };
  t.after(async () => {
    if (!process.env.REPAIR_POLICY_PROOF_DIR) return;
    await mkdir(process.env.REPAIR_POLICY_PROOF_DIR, { recursive: true });
    await writeFile(join(process.env.REPAIR_POLICY_PROOF_DIR, t.name.includes("storage") ? "http-storage.json" : "http-persistence.json"),
      JSON.stringify({ scope: "real loopback HTTP, synthetic session and isolated temporary persistence; no external services", calls, persisted, notices }, null, 2));
  });
  await controller.sync();
  return { hub, state, controller, client, calls, notices, file, scope, policyFields, proposal, decision, form, propose, submit, capture };
}

test("repair policy UI persists propose/approve/reject and rejects real stale revision/pending id/scope", async t => {
  const s = await fixture(t);
  assert.deepEqual(s.state.ops99.repairPolicy.data, { active: null, pending: null });
  await s.capture("initial");
  await s.submit(s.propose({ confirm: "" }));
  assert.equal(s.calls.filter(c => c.method === "POST").length, 0);
  await s.submit(s.propose({ writePaths: "../forbidden" }));
  assert.equal(s.calls.at(-1).status, 400);
  assert.match(s.state.ops99.repairPolicy.error, new RegExp(s.calls.at(-1).response.error.message));
  assert.deepEqual(await s.capture("invalid-path-rejected"), []);
  await s.controller.sync(true);
  await s.submit(s.propose());
  const pending = s.state.ops99.repairPolicy.data.pending;
  assert.ok(pending.id);
  let rows = await s.capture("proposed");
  assert.deepEqual(rows[0].pending, pending); assert.equal(rows[0].active, null);
  assert.match(renderEngines99(s.state, () => ""), new RegExp(pending.id));
  await s.submit(s.form("decision", { decision: "approve", confirm: "" }));
  assert.deepEqual((await s.capture("unconfirmed-unchanged"))[0].pending, pending);
  await s.submit(s.form("decision", { decision: "approve" }));
  rows = await s.capture("approved-v1");
  assert.deepEqual(rows[0].active, pending.policy); assert.equal(rows[0].pending, null);
  await s.submit(s.propose({ allowPublish: "on", confirmPublish: "on" }));
  assert.equal(s.state.ops99.repairPolicy.data.pending.policy.allowPublish, true);
  const beforeDenied = s.calls.length;
  await s.submit(s.form("decision", { decision: "approve" }));
  assert.equal(s.calls.length, beforeDenied);
  await s.submit(s.form("decision", { decision: "reject" }));
  rows = await s.capture("rejected-preserves-v1");
  assert.deepEqual(rows[0].active, pending.policy); assert.equal(rows[0].pending, null);

  const external = await s.client.proposeRepairPolicy(s.proposal(1));
  await s.client.decideRepairPolicy(s.decision(external.id));
  await s.submit(s.propose());
  assert.equal(s.calls.at(-1).status, 409);
  assert.equal(s.calls.at(-1).response.error.code, "STATE_CONFLICT");
  assert.equal((await s.capture("stale-revision-unchanged"))[0].active.revision, 2);
  await s.controller.sync(true);
  await s.submit(s.propose());
  const oldId = s.state.ops99.repairPolicy.data.pending.id;
  await s.client.decideRepairPolicy(s.decision(oldId, "reject"));
  const replacement = await s.client.proposeRepairPolicy(s.proposal(2));
  await s.submit(s.form("decision", { decision: "approve" }));
  assert.equal(s.calls.at(-1).status, 409);
  assert.equal((await s.capture("stale-pending-unchanged"))[0].pending.id, replacement.id);
  await s.controller.sync(true);
  await s.submit(s.form("decision", { decision: "reject" }));
  const config = JSON.parse(await readFile(join(s.hub.rootDir, "configs/healing-config.example.json"), "utf8"));
  await writeFile(join(s.hub.rootDir, "configs/healing-config.json"), JSON.stringify({ ...config, project: { ...config.project, id: "other-project" } }));
  await s.submit(s.propose());
  assert.equal(s.calls.at(-1).status, 403);
  assert.equal(s.calls.at(-1).response.error.code, "REPAIR_SCOPE_DENIED");
  rows = await s.capture("server-project-change-denied");
  assert.equal(rows.length, 1); assert.equal(rows[0].projectId, s.scope.projectId);
  assert.equal(rows[0].active.revision, 2); assert.equal(rows[0].pending, null);
  assert.ok(s.calls.every(c => c.csrf && c.noBearer && c.sameOrigin));
  assert.deepEqual(s.calls.filter(c => c.method === "POST" && c.status >= 400).map(c => c.status), [400, 409, 409, 403]);
});

test("repair policy UI storage failure preserves disk and readonly snapshot prevents further writes", async t => {
  const s = await fixture(t);
  await s.submit(s.propose());
  await s.submit(s.form("decision", { decision: "approve" }));
  const committed = await readFile(s.file, "utf8");
  await rename(s.file, s.file + ".backup");
  await mkdir(s.file);
  try {
    await s.submit(s.propose());
    assert.equal(s.calls.at(-1).status, 503);
    assert.equal(s.calls.at(-1).response.error.code, "STORE_WRITE_ERROR");
    assert.equal(s.state.ops99.repairPolicy.status, "error");
    assert.equal(await readFile(s.file + ".backup", "utf8"), committed);
    s.state.snapshot = await s.client.getSnapshot();
    assert.equal(s.state.snapshot.storage.status, "read-only");
    await s.controller.sync(true);
    const count = s.calls.length;
    await s.submit(s.propose());
    assert.equal(s.calls.length, count);
    assert.equal(await readFile(s.file + ".backup", "utf8"), committed);
  } finally {
    await rm(s.file, { recursive: true });
    await rename(s.file + ".backup", s.file);
  }
  await s.capture("storage-failure-preserves-active");
});
