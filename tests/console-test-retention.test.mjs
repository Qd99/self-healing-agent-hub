import test from "node:test";
import assert from "node:assert/strict";
import { setImmediate as flush } from "node:timers/promises";
import { createRnd98Controller } from "../apps/console/public/rnd98-controller.js";
import { renderTests98 } from "../apps/console/public/rnd98-views.js";

const policy = { version: 0, minNewCoverage: 1, minMutationPercent: 80, maxAddedMs: 30000 };
const nextPolicy = { version: 1, minNewCoverage: 2, minMutationPercent: 90, maxAddedMs: 100 };
const proposal = { id: "11111111-1111-4111-8111-111111111111", policy: nextPolicy, reason: "提高覆盖", actor: "管理员" };
function setup(t, overrides = {}) {
  t.mock.method(globalThis, "FormData", function(form) { return new Map(Object.entries(form.fields || {})); });
  const state = { mode: "live", view: "tests", pendingAction: "", snapshot: { project: { id: "p", repo: "org/p" }, csrfToken: "s", tasks: [] } };
  const reads = [], writes = [], notices = [];
  let ledger = { policy, pending: null, decisions: [{ id: "record", retained: false, test: { path: "tests/cart.mjs" }, reasons: ["NO_COVERAGE"] }] };
  const controller = createRnd98Controller({ state, render() {}, toast: (message, tone) => notices.push([message, tone]), api: {
    async readAdvanced(kind, query) {
      reads.push([kind, query]);
      if (kind === "test-retention") return query.id ? { ...ledger.decisions.find(row => row.id === query.id), metrics: { newLines: 0 } } : structuredClone(ledger);
      return kind === "profiles" ? { enabled: true, profiles: [] } : { items: [] };
    },
    async writeAdvanced(kind, body) { writes.push([kind, body]); return kind.endsWith("/policy") ? proposal : { id: body.id, decision: body.decision, policy: body.decision === "approve" ? nextPolicy : policy }; },
    ...overrides,
  }, async runMutation(key, request, options) {
    if (!options.isCurrent()) return;
    try { options.onSuccess?.(await request()); } catch (error) { options.onError?.(error); }
  } });
  const click = (action, id) => controller.handleClick(null, { dataset: { action, id } });
  const submit = (id, fields = {}, context = state.rnd98.retentionToken) => controller.handleSubmit({ preventDefault() {}, target: { id, dataset: { context }, fields, checkValidity: () => true } });
  const fields = () => ({ confirm: "on", expectedVersion: String(state.rnd98.retention?.policy.version), minNewCoverage: "2", minMutationPercent: "90", maxAddedMs: "100", reason: "已核样本" });
  return { state, controller, reads, writes, notices, click, submit, fields, setLedger(value) { ledger = value; } };
}

test("retention form fields cannot shadow the DOM form.id used by upstream delegates", async t => {
  const f = setup(t); f.setLedger({ policy, pending: proposal, decisions: [] }); await f.controller.sync();
  const html = renderTests98(f.state); assert.doesNotMatch(html, /<input[^>]*name="id"/);
  assert.match(html, /name="proposalId"/);
});

test("retention list and detail load through real manager resource and are visible", async t => {
  const f = setup(t); await f.controller.sync();
  assert.ok(f.reads.some(([kind]) => kind === "test-retention"));
  assert.match(renderTests98(f.state), /生成测试留存/);
  f.click("rnd98-retention-detail", "record"); await flush();
  assert.ok(f.reads.some(([kind, query]) => kind === "test-retention" && query.id === "record"));
  assert.match(renderTests98(f.state), /NO_COVERAGE/);
  assert.match(renderTests98(f.state), /未留存/);
});

test("proposal sends exact project and current version and stays pending", async t => {
  const f = setup(t); await f.controller.sync();
  f.submit("rnd98-retention-policy-form", f.fields()); await flush();
  assert.deepEqual(f.writes[0], ["test-retention/policy", { projectId: "p", repo: "org/p", expectedVersion: 0, minNewCoverage: 2, minMutationPercent: 90, maxAddedMs: 100, reason: "已核样本" }]);
  assert.ok(f.notices.some(([message, tone]) => tone === "success" && message.includes("待审批")));
  assert.equal(f.state.rnd98.retention.policy.version, 0);
});

for (const decision of ["approve", "reject"]) test("retention decision binds pending proposal: " + decision, async t => {
  const f = setup(t); f.setLedger({ policy, pending: proposal, decisions: [] }); await f.controller.sync();
  f.submit("rnd98-retention-decision-form", { confirm: "on", proposalId: proposal.id, decision, reason: "已核对" }); await flush();
  assert.deepEqual(f.writes[0], ["test-retention/decision", { projectId: "p", repo: "org/p", id: proposal.id, decision, reason: "已核对" }]);
});

test("missing confirmation, invalid thresholds, stale version and stale form cannot write", async t => {
  const f = setup(t); await f.controller.sync();
  const fields = f.fields(); delete fields.confirm; f.submit("rnd98-retention-policy-form", fields);
  for (const change of [{ minNewCoverage: "0" }, { minMutationPercent: "101" }, { maxAddedMs: "-1" }, { minNewCoverage: "1.5" }, { expectedVersion: "99" }, { reason: " " }])
    f.submit("rnd98-retention-policy-form", { ...f.fields(), ...change });
  f.submit("rnd98-retention-policy-form", f.fields(), "old-context");
  await flush(); assert.equal(f.writes.length, 0);
});

test("pending proposal blocks another proposal and mismatched approval", async t => {
  const f = setup(t); f.setLedger({ policy, pending: proposal, decisions: [] }); await f.controller.sync();
  f.submit("rnd98-retention-policy-form", f.fields());
  f.submit("rnd98-retention-decision-form", { confirm: "on", proposalId: "old", decision: "approve", reason: "已核" });
  await flush(); assert.equal(f.writes.length, 0);
});

test("backend rejection and malformed ACK never show success", async t => {
  const f = setup(t, { async writeAdvanced() { throw Object.assign(Error("策略提议已失效"), { status: 409, code: "CONFLICT" }); } });
  await f.controller.sync(); f.submit("rnd98-retention-policy-form", f.fields()); await flush();
  assert.match(renderTests98(f.state), /CONFLICT.*策略提议已失效/);
  assert.equal(f.notices.some(([, tone]) => tone === "success"), false);
});

test("cross-project late reads and stale connected forms cannot pollute new project", async t => {
  let resolve; const f = setup(t, { readAdvanced: async kind => kind === "test-retention" ? new Promise(done => { resolve = done; }) : { enabled: true, profiles: [], items: [] } });
  const running = f.controller.sync(); await flush();
  const old = f.state.rnd98; f.state.snapshot.project = { id: "q", repo: "org/q" }; f.controller.reset();
  resolve({ policy, pending: null, decisions: [] }); await running;
  assert.notEqual(f.state.rnd98, old); assert.equal(f.state.rnd98.retention, null);
  f.submit("rnd98-retention-policy-form", { ...f.fields(), expectedVersion: "0" }, old.retentionToken); await flush();
  assert.equal(f.writes.length, 0);
});

test("duplicate policy submit and refresh during pending write cannot race the confirmed policy", async t => {
  let resolve, writes = 0;
  const f = setup(t, { writeAdvanced() { writes++; return new Promise(done => { resolve = done; }); } });
  await f.controller.sync(); const reads = f.reads.filter(([kind]) => kind === "test-retention").length;
  f.submit("rnd98-retention-policy-form", f.fields()); f.submit("rnd98-retention-policy-form", f.fields());
  await f.controller.sync(true);
  assert.equal(writes, 1); assert.equal(f.reads.filter(([kind]) => kind === "test-retention").length, reads);
  resolve(proposal); await flush(); assert.equal(f.state.rnd98.retention.pending.id, proposal.id);
});

test("retention detail selection owns late responses within the same project", async t => {
  const pending = new Map(); const f = setup(t, { readAdvanced: async (kind, query) => {
    if (kind !== "test-retention") return { enabled: true, profiles: [], items: [] };
    if (query.id) return new Promise(done => pending.set(query.id, done));
    return { policy, pending: null, decisions: ["A", "B"].map(id => ({ id, retained: false, test: { path: id }, reasons: [] })) };
  } });
  await f.controller.sync(); f.click("rnd98-retention-detail", "A"); f.click("rnd98-retention-detail", "B");
  pending.get("B")({ id: "B", retained: false, test: { path: "B" }, reasons: [] }); await flush();
  pending.get("A")({ id: "A", retained: false, test: { path: "A" }, reasons: [] }); await flush();
  assert.equal(f.state.rnd98.retentionDetail.id, "B");
});

test("malformed policy receipt stays unconfirmed and expires the form", async t => {
  const f = setup(t, { async writeAdvanced() { return { ...proposal, policy: { ...nextPolicy, minNewCoverage: 99 } }; } });
  await f.controller.sync(); f.submit("rnd98-retention-policy-form", f.fields()); await flush();
  assert.equal(f.notices.some(([, tone]) => tone === "success"), false);
  assert.match(renderTests98(f.state), /回执.*待核/); assert.equal(f.state.rnd98.retentionToken, "");
});

test("late policy write after same-project session reset cannot report success", async t => {
  let resolve; const f = setup(t, { writeAdvanced: () => new Promise(done => { resolve = done; }) });
  await f.controller.sync(); f.submit("rnd98-retention-policy-form", f.fields());
  f.state.snapshot.csrfToken = "next-session"; f.controller.reset(); resolve(proposal); await flush();
  assert.equal(f.notices.some(([, tone]) => tone === "success"), false);
  assert.equal(f.state.rnd98.retention, null);
});

for (const blocked of ["demo", "auth", "readonly", "busy"]) test("retention cannot write in " + blocked, async t => {
  const f = setup(t); await f.controller.sync();
  if (blocked === "demo") f.state.mode = "demo";
  if (blocked === "auth") f.state.authRequired = true;
  if (blocked === "readonly") f.state.snapshot.storage = { status: "read-only" };
  if (blocked === "busy") f.state.pendingAction = "other";
  f.submit("rnd98-retention-policy-form", f.fields()); await flush(); assert.equal(f.writes.length, 0);
});
