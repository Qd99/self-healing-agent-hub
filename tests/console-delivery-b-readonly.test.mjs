import assert from "node:assert/strict";
import { readFile, readdir, writeFile } from "node:fs/promises";
import { Session } from "node:inspector";
import { join } from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import { validateStoredState } from "../apps/healing-hub/src/console-domain.mjs";
import { createTraceQuality } from "../apps/healing-hub/src/trace-quality.mjs";
import { operations } from "../packages/contract/src/console-p1.mjs";
import { bindingFor, buildPair, createdAt, delivered, facts, generatedAt, project, scope, sha256, task, uuid } from "./fixtures/delivery-b-evidence.mjs";
import { openHub } from "./fixtures/delivery-b-http.mjs";

async function pendingHub(t) {
  // Shared primary permits a peer's committed state to become visible AFTER real login.
  // Otherwise login's own snapshot can settle the very maintenance facts under test.
  const h = await openHub(t, { shared: true });
  const state = await h.state();
  const leased = task(2);
  leased.status.status = "running";
  leased.lease = { id: uuid(202), workerId: "fixture-worker", actorId: "agent",
    phase: "diagnose", claimedAt: createdAt, expiresAt: "2026-05-01T08:59:00.000Z" };
  const recovery = task(3);
  recovery.task.type = "doc-outdated";
  recovery.status.status = "failed";
  recovery.status.completedAt = createdAt;
  recovery.executionPhase = "done";
  recovery.reconciliation = { status: "required", reason: "fixture recovery", updatedAt: createdAt };
  recovery.documentReviewReminder = { schemaVersion: 1, requiredSince: createdAt,
    basis: "legacy-inferred-pending", warnedAt: null };
  state.tasks.push(leased, recovery);
  state.activity.push({ id: uuid(300), taskId: leased.task.id, at: createdAt, actor: "fixture", action: "running", message: "fixture claim" });
  const trace = createTraceQuality({ dataDir: h.dataDir, enabled: true, env: {}, clock: () => Date.parse(createdAt) });
  const input = { scope: scope(project), taskId: recovery.task.id, taskType: recovery.task.type,
    workerId: "fixture-worker", phase: "diagnose", leaseId: uuid(301), retryCount: 0, result: "failed",
    qualityTrace: { version: 1, model: null, steps: [{ stage: "checkout", state: "error" }], usage: null, truncated: false } };
  try {
    await trace.record(input);
    trace.enqueue(state, { ...input, leaseId: uuid(302) });
  } finally { await trace.close(); }
  state.revision++;
  validateStoredState(state);
  await writeFile(h.statePath, JSON.stringify(state));
  h.input = facts(buildPair(bindingFor(delivered())));
  h.ledger = async () => JSON.parse(await readFile(join(h.dataDir, "trace-quality", "console-state.json"), "utf8"));
  const [queued] = state.pendingTraceScores.runs;
  assert.equal(queued.score, 0);
  assert.ok(state.pendingTraceScores.policies[queued.policyId]);
  assert.equal((await h.ledger()).runs.length, 1);
  assert.notEqual((await h.ledger()).runs[0].id, queued.id);
  assert.ok(Date.parse(leased.lease.expiresAt) < Date.parse(generatedAt));
  return h;
}

async function fileHashes(dir) {
  const entries = await readdir(dir, { withFileTypes: true });
  const result = {};
  for (const entry of entries) {
    const path = join(dir, entry.name);
    result[entry.name] = entry.isDirectory() ? await fileHashes(path) : sha256(await readFile(path));
  }
  return result;
}

// V8's in-process counter also sees a transaction whose callback reports changed:false.
// No inspector listener, timing heuristic, product injection or patch to the store.
async function counted(fn) {
  const inspector = new Session();
  inspector.connect();
  const post = promisify(inspector.post.bind(inspector));
  try {
    await post("Profiler.enable");
    await post("Profiler.startPreciseCoverage", { callCount: true, detailed: false });
    await fn();
    const { result } = await post("Profiler.takePreciseCoverage");
    const count = (file, name) => result.filter((s) => s.url.endsWith("/" + file))
      .flatMap((s) => s.functions).filter((f) => f.functionName === name)
      .reduce((total, f) => total + f.ranges[0].count, 0);
    return {
      transactions: count("console-store.mjs", "transact"),
      durableWrites: count("console-store.mjs", "persist"),
      verifications: count("ci-verification-service.mjs", "verifyResult"),
    };
  } finally { inspector.disconnect(); }
}

test("control: ordinary reads consume the real pending trace, retire the lease and settle the recovery reminder", async (t) => {
  const h = await pendingHub(t);
  const before = await h.state();
  const queued = before.pendingTraceScores.runs[0].id;
  const counters = await counted(async () => {
    assert.equal((await h.get(operations.snapshotRead.path)).status, 200);
    const trace = await h.get("/api/healing/advanced/trace-quality");
    assert.equal(trace.status, 200);
    assert.ok(trace.body.runs.some((run) => run.id === queued));
  });
  assert.ok(counters.transactions >= 3, JSON.stringify(counters));
  assert.ok(counters.durableWrites >= 3, JSON.stringify(counters));
  const after = await h.state();
  assert.ok(after.revision > before.revision);
  assert.equal(after.tasks.find((x) => x.task.id === uuid(2)).result.error.code, "LEASE_EXPIRED");
  assert.equal(after.tasks.find((x) => x.task.id === uuid(3)).documentReviewReminder.basis, "legacy-inferred");
  assert.ok(!after.pendingTraceScores);
  assert.ok((await h.ledger()).runs.some((run) => run.id === queued));
  assert.deepEqual(h.outbound, []);
});

test("delivery GET and repeated refresh preserve primary and durable ledger bytes without transactions", async (t) => {
  const h = await pendingHub(t);
  const before = await h.state(), ledger = await h.ledger(), files = await fileHashes(h.dataDir);
  const counters = await counted(async () => {
    for (let read = 0; read < 3; read++) {
      const result = await h.read();
      assert.equal(result.revision, before.revision);
      assert.equal(result.tasks.find((row) => row.task.id === uuid(1)).deliveryEvidence.artifacts[0].runtimeSha256.length, 64);
      assert.deepEqual(await h.state(), before, "lease, recovery, activity, pending trace and revision");
      assert.deepEqual(await h.ledger(), ledger);
      assert.deepEqual(await fileHashes(h.dataDir), files);
    }
  });
  assert.deepEqual(counters, { transactions: 0, durableWrites: 0, verifications: 0 });
  assert.deepEqual(h.calls, Array.from({ length: 3 }, () => bindingFor(delivered())));
  assert.deepEqual(h.outbound, []);
});
