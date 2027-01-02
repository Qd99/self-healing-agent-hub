import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, rename, rm, rmdir, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import test from "node:test";
import { createConsoleServer } from "../apps/healing-hub/src/console-server.mjs";
import { createHealingService } from "../apps/healing-hub/src/console-service.mjs";

const project = { id: "review-a", repo: "fixture/documents", defaultBranch: "main" };
const actor = "合成核对管理员", sourceId = "review-source", expectedRule = "文档诊断";
const worker = { id: "fixture-worker", name: "旧执行器", workerId: "fixture-worker" };
const instant = Date.parse("2026-12-27T00:00:00Z"), hour = 3600000, due = 48 * hour;
const iso = (offset = 0) => new Date(instant + offset).toISOString();
const scope = (id = project.id) => JSON.stringify([id, project.repo]);
const rule = (type, engine, action) => ({
  id: type, name: type, enabled: true, match: { taskType: type },
  processor: { engine, action, priority: "low" },
});
const body = (type = "doc-outdated") => ({
  type, title: "合成核对测试", description: "仅本地合成资料", priority: "low", requestId: randomUUID(),
});
const find = (state, id) => state.tasks.find((r) => r.task.id === id);
const warnings = (state) => state.activity.filter((e) => e.action === "autoloop-review-overdue");
const marker = (offset = 0, warned = null, basis = "first-required") => ({
  schemaVersion: 1, requiredSince: iso(offset), basis, warnedAt: warned === null ? null : iso(warned),
});
const withoutReminder = (row) => {
  const other = { ...row };
  delete other.documentReviewReminder;
  return other;
};
const partial = {
  success: false, action: "failed", logs: ["synthetic late document evidence"], evidence: {},
  changes: { files: ["fixture/example.txt"] },
  error: { code: "PARTIAL", message: "合成迟到事实", retriable: false },
};

function checkWarning(event, id, at, projectScope = scope()) {
  assert.equal(event.taskId, id);
  assert.equal(event.projectScope, projectScope);
  assert.equal(event.level, "warning");
  assert.equal(event.actor, "管理服务");
  assert.equal(event.at, iso(at));
  assert.match(event.message, /48|两天|二天/);
  assert.match(event.message, /核对/);
  assert.doesNotMatch(event.message, /synthetic late document evidence|fixture\/example.txt|合成迟到事实/);
}

async function waitFor(asyncPredicate, description, timeout = 2000) {
  const deadline = performance.now() + timeout;
  while (performance.now() < deadline) {
    if (await asyncPredicate()) return;
    await delay(10);
  }
  assert.fail(description);
}

async function fixture(t, { shared = false } = {}) {
  const rootDir = await mkdtemp(join(tmpdir(), "hub-review-reminder-qa-"));
  const publicDir = join(rootDir, "public"), dataDir = join(rootDir, "data"), statePath = join(dataDir, "console-state.json");
  await mkdir(join(rootDir, "configs")); await mkdir(publicDir);
  const config = {
    project: { ...project },
    engines: { fast: { type: "pull-worker" }, autoloop: { type: "report" } },
    safety: { maxFilesPerFix: 3, protectedPaths: ["deploy/"], requiredChecks: ["npm test"] },
    triggers: { manual: { enabled: true, requireAuth: true } },
  };
  const writeConfig = () => writeFile(join(rootDir, "configs/healing-config.json"), JSON.stringify(config));
  await writeConfig();
  await writeFile(join(rootDir, "configs/healing-rules.json"), JSON.stringify({
    version: "1", rules: [rule("doc-outdated", "autoloop", "report"), rule("lint-error", "fast", "create-pr")],
  }));
  const services = new Set(), servers = new Set(), posted = [], reads = [], attestations = [];
  let time = instant, service;
  const control = { post: () => { throw new Error("合成结果不确定"); } };
  const postEvent = async (event) => { posted.push(structuredClone(event)); return control.post(); };
  const options = {
    rootDir, dataDir, leaseMs: 60000, clock: () => new Date(time),
    integrationsEnv: shared ? { HEALING_SHARED_STATE: "1" } : {},
    integrationsFetch: async () => assert.fail("no external integration"),
    autoloopReport: { sourceId, expectedRule, postEvent },
  };
  const state = async () => JSON.parse(await readFile(statePath, "utf8"));
  const createService = () => {
    const s = createHealingService(options); services.add(s); return s;
  };
  const open = () => { service = createService(); };
  const close = async () => { if (service) { await service.close(); services.delete(service); service = undefined; } };
  open();
  t.after(async () => {
    try {
      await Promise.all([...servers].map((s) => s.shutdown().catch(() => {})));
      await Promise.all([...services].map((s) => s.close().catch(() => {})));
    } finally { await rm(rootDir, { recursive: true, force: true }); }
  });
  const trigger = async (type) => (await service.trigger(body(type), actor)).taskId;
  const claim = () => service.claim({ engineId: "fast", workerId: worker.workerId }, worker);
  async function legacy({ unknownScope = false } = {}) {
    const id = await trigger("lint-error"), claimed = await claim();
    assert.equal(claimed.task.task.id, id);
    await close();
    const old = await state(), row = find(old, id);
    row.task.type = "doc-outdated";
    row.routingRule = rule("doc-outdated", "fast", "auto-commit");
    if (unknownScope) delete row.projectScope;
    await writeFile(statePath, JSON.stringify(old));
    open(); await service.snapshot();
    const retired = find(await state(), id);
    assert.equal(retired.interruption, "owner-handoff");
    assert.equal(retired.terminalLease.id, claimed.lease.id);
    assert.equal(retired.reconciliation.status, "required");
    return { id, leaseId: claimed.lease.id };
  }
  async function startServer({ path = dataDir, observer = false } = {}) {
    await close();
    const binding = {
      projectScope: scope(config.project.id), sourceId, expectedRule, engineInstanceId: randomUUID(),
      generation: 1, ruleDigest: "b".repeat(64),
    };
    const server = createConsoleServer({
      ...options, dataDir: path, publicDir, consoleToken: randomUUID(), workerToken: randomUUID(),
      autoloopReport: observer ? { sourceId, expectedRule, postEvent, observe: {
        binding,
        attest: async () => { attestations.push(true); return { ...binding }; },
        read: async (route) => { reads.push(route); return { ok: true, commit: "a".repeat(40) }; },
      } } : undefined,
    });
    servers.add(server);
    server.listen(0, "127.0.0.1"); await once(server, "listening");
    return server;
  }
  return {
    rootDir, publicDir, dataDir, statePath, state, posted, reads, attestations, control,
    set: (offset) => { time = instant + offset; }, at: () => new Date(time).toISOString(),
    open, close, createService, trigger, claim, legacy, startServer,
    tick: () => service.reportObservation.tick(),
    snapshot: () => service.snapshot(),
    complete: (id, leaseId) => service.complete(id, { leaseId, result: partial }, worker),
    reconcile: async (id, outcome = "no-changes") => service.reconcile(id, {
      expectedRevision: find(await service.snapshot(), id).revision, outcome,
      note: "合成核对结论", requestId: randomUUID(),
    }, actor),
    retry: async (id) => service.taskAction(id, "retry", {
      expectedRevision: find(await service.snapshot(), id).revision, requestId: randomUUID(),
    }, actor),
    async switchProject(id) { config.project.id = id; await writeConfig(); },
  };
}

test("first required report warns at exactly 48 hours only once, even after rollback or restart", async (t) => {
  const f = await fixture(t), id = await f.trigger();
  const initial = await f.state(), before = find(initial, id);
  assert.equal(before.reconciliation.status, "required");
  assert.equal(before.engineDispatch.mappingStatus, "unknown");
  f.set(-1); await f.tick();
  f.set(due - 1); await f.tick();
  assert.deepEqual(warnings(await f.state()), []);
  f.set(due); await f.tick();
  const alerted = await f.state(), saved = find(alerted, id);
  assert.equal(warnings(alerted).length, 1, "a real unresolved report crosses the 48h audit boundary");
  assert.deepEqual(before.documentReviewReminder, marker());
  assert.deepEqual(saved.documentReviewReminder, marker(0, due));
  assert.deepEqual(withoutReminder(saved), withoutReminder(before));
  assert.equal(alerted.revision, initial.revision + 1);
  checkWarning(warnings(alerted)[0], id, due);
  const publicView = await f.snapshot();
  assert.equal(find(publicView, id).documentReviewReminder, undefined, "private timer marker is not a public task field");
  assert.deepEqual(warnings(publicView), warnings(alerted));
  f.set(due + 1000); await f.tick(); f.set(-1); await f.tick();
  await f.close(); f.open(); f.set(due * 2); await f.tick();
  assert.deepEqual(await f.state(), alerted);
  assert.equal(f.posted.length, 1);
  await assert.rejects(() => f.retry(id), { status: 409, code: "STATE_CONFLICT" });
  assert.deepEqual(await f.state(), alerted);
});

test("late old Worker facts in the same required episode cannot postpone the first 48-hour boundary", async (t) => {
  const f = await fixture(t), { id, leaseId } = await f.legacy();
  const first = find(await f.state(), id);
  f.set(24 * hour); await f.complete(id, leaseId);
  const later = find(await f.state(), id);
  assert.equal(later.reconciliation.status, "required");
  assert.equal(later.reconciliation.updatedAt, iso(24 * hour));
  assert.ok(later.receipts?.some((r) => r.result?.changes?.files.includes("fixture/example.txt")));
  f.set(due - 1); await f.tick();
  assert.equal(warnings(await f.state()).length, 0);
  f.set(due); await f.tick();
  const alerted = await f.state();
  assert.equal(warnings(alerted).length, 1, "fresh receipt time may not move the original deadline");
  assert.deepEqual(first.documentReviewReminder, marker());
  assert.deepEqual(later.documentReviewReminder, marker());
  assert.deepEqual(find(alerted, id).documentReviewReminder, marker(0, due));
  assert.deepEqual(withoutReminder(find(alerted, id)), withoutReminder(later));
  checkWarning(warnings(alerted)[0], id, due);
  assert.equal(f.posted.length, 0);
});

test("resolved episodes retain their marker; a genuinely new delayed fact starts a new deadline and replay cannot reset it", async (t) => {
  const f = await fixture(t), { id, leaseId } = await f.legacy();
  f.set(due); await f.tick();
  const previous = find(await f.state(), id);
  f.set(due + 1); await f.reconcile(id);
  const resolved = find(await f.state(), id);
  assert.equal(resolved.reconciliation.status, "resolved");
  f.set(due + hour); await f.tick();
  const whileResolved = warnings(await f.state()).length;
  f.set(due + 2 * hour); await f.complete(id, leaseId);
  const reopened = find(await f.state(), id), reopenedAt = due + 2 * hour;
  assert.equal(reopened.reconciliation.status, "required");
  assert.deepEqual(reopened.reconciliation.history, resolved.reconciliation.history);
  f.set(reopenedAt + hour); await f.complete(id, leaseId);
  assert.deepEqual(find(await f.state(), id), reopened, "exact old receipt replay cannot create another episode");
  f.set(reopenedAt + due - 1); await f.tick();
  const beforeSecond = warnings(await f.state()).length;
  f.set(reopenedAt + due); await f.tick();
  const final = await f.state();
  assert.equal(whileResolved, 1);
  assert.equal(beforeSecond, 1);
  assert.equal(warnings(final).length, 2);
  assert.deepEqual(previous.documentReviewReminder, marker(0, due));
  assert.deepEqual(resolved.documentReviewReminder, marker(0, due));
  assert.deepEqual(reopened.documentReviewReminder, marker(reopenedAt));
  assert.deepEqual(find(final, id).documentReviewReminder, marker(reopenedAt, reopenedAt + due));
  assert.deepEqual(warnings(final).map((e) => e.at), [iso(reopenedAt + due), iso(due)]);
  assert.deepEqual(withoutReminder(find(final, id)), withoutReminder(reopened));
  assert.equal(f.posted.length, 0);
});

test("legacy updatedAt is a conservative estimate; scope, rollback, future evidence and normal Worker controls remain separate", async (t) => {
  const f = await fixture(t);
  const old = await f.trigger(), future = await f.trigger();
  const { id: unscoped } = await f.legacy({ unknownScope: true });
  await f.switchProject("review-b"); const foreign = await f.trigger(); await f.switchProject(project.id);
  const ordinary = await f.trigger("lint-error"), claim = await f.claim();
  assert.equal(claim.task.task.id, ordinary);
  await f.complete(ordinary, claim.lease.id);
  f.control.post = () => ({ event: 1234, duplicate: false, routed: [expectedRule], paused: [] });
  const received = await f.trigger();
  const ordinaryActive = await f.trigger("lint-error"), activeLease = await f.claim();
  assert.equal(activeLease.task.task.id, ordinaryActive);

  await f.close();
  const disk = await f.state();
  for (const [id, at] of [[old, hour], [future, 3 * due]]) {
    const row = find(disk, id);
    delete row.documentReviewReminder;
    row.reconciliation.updatedAt = iso(at);
  }
  await writeFile(f.statePath, JSON.stringify(disk)); f.open();
  f.set(due); await f.tick();
  assert.equal(warnings(await f.state()).length, 0, "legacy creation time cannot substitute for later recorded requirement");
  f.set(due + hour); await f.tick();
  const current = await f.state(), events = warnings(current);
  assert.equal(events.length, 1);
  checkWarning(events[0], old, due + hour);
  assert.match(events[0].message, /首次.*(?:未知|未记录)|旧.*更新.*(?:估算|依据|基准)/);
  assert.deepEqual(find(current, old).documentReviewReminder, marker(hour, due + hour, "legacy-updated-at"));
  for (const id of [future, foreign, unscoped, ordinary, received])
    assert.equal(events.some((e) => e.taskId === id), false);
  for (const id of [unscoped, ordinary, received])
    assert.equal(find(current, id).documentReviewReminder, undefined);
  assert.deepEqual(find(current, ordinaryActive), find(disk, ordinaryActive), "local reminder tick cannot retire ordinary Worker leases");

  await f.switchProject("review-b"); await f.tick();
  const selected = await f.state();
  assert.deepEqual(warnings(selected).map((e) => e.taskId), [foreign, old]);
  checkWarning(warnings(selected)[0], foreign, due + hour, scope("review-b"));
  assert.deepEqual(warnings(await f.snapshot()).map((e) => e.taskId), [foreign]);
  await f.switchProject(project.id);
  assert.deepEqual(warnings(await f.snapshot()).map((e) => e.taskId), [old]);
  assert.equal(f.posted.length, 4);
});

test("a late receipt after a legacy load preserves the old anchor but clock rollback before that newer fact does not warn", async (t) => {
  const f = await fixture(t), { id, leaseId } = await f.legacy();
  await f.close();
  const old = await f.state(), row = find(old, id);
  delete row.documentReviewReminder;
  row.reconciliation.updatedAt = iso(hour);
  await writeFile(f.statePath, JSON.stringify(old)); f.open();
  f.set(3 * due); await f.complete(id, leaseId);
  const later = find(await f.state(), id);
  assert.equal(later.reconciliation.updatedAt, iso(3 * due));
  f.set(due + hour); await f.tick();
  assert.equal(warnings(await f.state()).length, 0, "the latest fact lies in the future after rollback");
  f.set(3 * due); await f.tick();
  const final = await f.state();
  assert.equal(warnings(final).length, 1);
  checkWarning(warnings(final)[0], id, 3 * due);
  assert.deepEqual(later.documentReviewReminder, marker(hour, null, "legacy-updated-at"));
  assert.deepEqual(find(final, id).documentReviewReminder, marker(hour, 3 * due, "legacy-updated-at"));
  assert.deepEqual(withoutReminder(find(final, id)), withoutReminder(later));
});

test("shared-store peers record only one local warning for the same required episode", async (t) => {
  const f = await fixture(t, { shared: true }), id = await f.trigger(), other = f.createService();
  const before = await f.state();
  f.set(due);
  await Promise.all([f.tick(), other.reportObservation.tick(), f.tick(), other.reportObservation.tick()]);
  const after = await f.state();
  assert.equal(warnings(after).length, 1);
  checkWarning(warnings(after)[0], id, due);
  assert.deepEqual(find(after, id).documentReviewReminder, marker(0, due));
  assert.equal(after.revision, before.revision + 1);
  assert.deepEqual(withoutReminder(find(after, id)), withoutReminder(find(before, id)));
  await Promise.all([f.tick(), other.reportObservation.tick()]);
  assert.deepEqual(await f.state(), after);
  assert.equal(f.posted.length, 1);
});

test("failed durable warning write preserves original task and allows exactly one later successful reminder", async (t) => {
  const f = await fixture(t), id = await f.trigger(), before = await f.state();
  const backup = f.statePath + ".backup";
  await rename(f.statePath, backup); await mkdir(f.statePath);
  f.set(due);
  try {
    await assert.rejects(() => f.tick(), { code: "STORE_WRITE_ERROR" });
    assert.deepEqual(JSON.parse(await readFile(backup, "utf8")), before);
  } finally {
    await rmdir(f.statePath); await rename(backup, f.statePath);
  }
  assert.deepEqual(await f.state(), before);
  await f.tick();
  const after = await f.state();
  assert.equal(warnings(after).length, 1);
  checkWarning(warnings(after)[0], id, due);
  assert.deepEqual(find(after, id).documentReviewReminder, marker(0, due));
  assert.deepEqual(withoutReminder(find(after, id)), withoutReminder(find(before, id)));
  await f.close(); f.open(); f.set(due + hour); await f.tick();
  assert.deepEqual(await f.state(), after);
  assert.equal(f.posted.length, 1);
});

test("idle HTTP lifecycle starts and periodically runs local review reminders without a source observer or UI request", async (t) => {
  const f = await fixture(t), first = await f.trigger();
  f.set(1000); const second = await f.trigger();
  f.set(2000); const third = await f.trigger();
  f.set(due);
  t.mock.timers.enable({ apis: ["setInterval"] });
  const server = await f.startServer();
  await waitFor(async () => warnings(await f.state()).some((e) => e.taskId === first), "startup must scan the local due episode");
  assert.deepEqual(warnings(await f.state()).map((e) => e.taskId), [first]);
  f.set(due + 1000); t.mock.timers.tick(59999);
  assert.deepEqual(warnings(await f.state()).map((e) => e.taskId), [first]);
  t.mock.timers.tick(1);
  await waitFor(async () => warnings(await f.state()).some((e) => e.taskId === second), "idle periodic tick must record the newly due episode");
  const beforeClose = await f.state();
  assert.deepEqual(warnings(beforeClose).map((e) => e.taskId), [second, first]);
  await server.shutdown();
  f.set(due + 2000); t.mock.timers.tick(120000); await delay(10);
  assert.deepEqual(await f.state(), beforeClose);
  assert.equal(find(beforeClose, third).reconciliation.status, "required");
  assert.equal(find(beforeClose, third).documentReviewReminder.warnedAt, null);
  assert.deepEqual(f.reads, []);
  assert.equal(f.posted.length, 3);
});

test("idle background scheduler never creates storage below the symlinked public ancestor", async (t) => {
  const f = await fixture(t);
  const publicAncestor = join(f.rootDir, "storage-parent");
  await symlink(f.publicDir, publicAncestor);
  const target = join(publicAncestor, "not-created", "state");
  t.mock.timers.enable({ apis: ["setInterval"] });
  for (const observer of [false, true]) {
    const server = await f.startServer({ path: target, observer });
    t.mock.timers.tick(60000); await delay(100);
    await server.shutdown();
    assert.deepEqual(f.reads, []);
    assert.deepEqual(f.attestations, []);
    await assert.rejects(() => stat(join(f.publicDir, "not-created")), { code: "ENOENT" });
  }
  assert.equal(f.posted.length, 0);
});

test("reconstructing a missing legacy reconciliation uses the latest recorded fact, not creation time", async (t) => {
  const f = await fixture(t), storedOld = await f.trigger();
  const { id, leaseId } = await f.legacy();
  const latest = 72 * hour;
  f.set(latest); await f.complete(id, leaseId);
  await f.close();
  const old = await f.state(), control = find(old, storedOld), restored = find(old, id);
  assert.equal(control.reconciliation.updatedAt, iso());
  assert.equal(restored.task.metadata.createdAt, iso());
  assert.equal(restored.result.timings.completedAt, iso(latest));
  assert.ok(restored.receipts.some((receipt) => receipt.receivedAt === iso(latest)));
  delete control.documentReviewReminder;
  delete restored.documentReviewReminder;
  delete restored.reconciliation;
  delete restored.status.completedAt;
  await writeFile(f.statePath, JSON.stringify(old)); f.open();
  const loaded = find(await f.snapshot(), id);
  assert.equal(loaded.reconciliation.status, "required");
  assert.equal(loaded.reconciliation.updatedAt, iso(), "retain existing generic migration's business timestamp");
  await f.tick();
  const early = await f.state(), restoredEarly = find(early, id);
  assert.deepEqual(warnings(early).map((event) => event.taskId), [storedOld],
    "a genuinely saved old timestamp may warn; a reconstructed newly received fact must not");
  assert.deepEqual(find(early, storedOld).documentReviewReminder, marker(0, latest, "legacy-updated-at"));
  assert.deepEqual(restoredEarly.documentReviewReminder, marker(latest, null, "legacy-inferred"));
  assert.equal(restoredEarly.reconciliation.updatedAt, iso());
  assert.deepEqual(restoredEarly.result, restored.result);
  assert.deepEqual(restoredEarly.receipts, restored.receipts);
  await f.close(); f.open(); f.set(latest + hour); await f.tick();
  assert.deepEqual(find(await f.state(), id), restoredEarly, "durable early anchor cannot move on restart");
  f.set(latest + due - 1); await f.tick();
  assert.deepEqual(warnings(await f.state()).map((event) => event.taskId), [storedOld]);
  f.set(latest + due); await f.tick();
  const final = await f.state();
  assert.deepEqual(warnings(final).map((event) => event.taskId), [id, storedOld]);
  const warning = warnings(final)[0];
  checkWarning(warning, id, latest + due);
  assert.notEqual(warning.message, warnings(final)[1].message, "reconstructed evidence is distinct from saved reconciliation time");
  assert.match(warning.message, /事实|回执|证据|结果/);
  assert.deepEqual(find(final, id).documentReviewReminder, marker(latest, latest + due, "legacy-inferred"));
  assert.deepEqual(withoutReminder(find(final, id)), withoutReminder(restoredEarly));
  assert.equal(f.posted.length, 1);
});

test("old unresolved history without a credible completion date uses first local observation and persists it before due", async (t) => {
  const f = await fixture(t), { id, leaseId } = await f.legacy();
  const firstObserved = 72 * hour;
  f.set(firstObserved); await f.complete(id, leaseId);
  await f.close();
  const old = await f.state(), row = find(old, id);
  assert.ok(row.result.changes.files.length > 0, "real recorded fixture side effect supports the old required-state migration");
  delete row.documentReviewReminder;
  delete row.reconciliation;
  delete row.status.completedAt;
  delete row.result.timings.completedAt;
  delete row.receipts;
  await writeFile(f.statePath, JSON.stringify(old)); f.open();
  const loaded = find(await f.snapshot(), id);
  assert.equal(loaded.reconciliation.status, "required");
  assert.equal(loaded.reconciliation.updatedAt, iso());
  f.set(firstObserved + hour); await f.tick();
  const early = await f.state(), saved = find(early, id);
  assert.deepEqual(warnings(early), [], "missing old evidence cannot be aged from creation time");
  assert.deepEqual(saved.documentReviewReminder, marker(firstObserved, null, "legacy-first-observed"));
  assert.deepEqual(saved.result, row.result);
  assert.equal(saved.status.completedAt, undefined);
  await f.close(); f.open(); f.set(firstObserved + 2 * hour); await f.tick();
  assert.deepEqual(find(await f.state(), id), saved);
  f.set(firstObserved + due - 1); await f.tick();
  assert.deepEqual(warnings(await f.state()), []);
  f.set(firstObserved + due); await f.tick();
  const final = await f.state();
  assert.equal(warnings(final).length, 1);
  const warning = warnings(final)[0];
  checkWarning(warning, id, firstObserved + due);
  assert.match(warning.message, /首次.*(?:观察|发现)|本地.*首次/);
  assert.deepEqual(find(final, id).documentReviewReminder, marker(firstObserved, firstObserved + due, "legacy-first-observed"));
  assert.deepEqual(withoutReminder(find(final, id)), withoutReminder(saved));
  assert.equal(f.posted.length, 0);
});

const gate = () => {
  let resolve;
  const promise = new Promise((r) => { resolve = r; });
  return { promise, resolve };
};

test("an awaited manual maintenance tick cannot skip a due reminder while scheduled observation is in progress", async (t) => {
  const f = await fixture(t), id = await f.trigger();
  await f.close(); f.set(due - 30000);
  const binding = { projectScope: scope(), sourceId, expectedRule, engineInstanceId: randomUUID(),
    generation: 1, ruleDigest: "c".repeat(64) };
  const entered = gate(), release = gate();
  let healthReads = 0, hold = false;
  const service = createHealingService({
    rootDir: f.rootDir, dataDir: f.dataDir, clock: () => new Date(f.at()), integrationsEnv: {},
    integrationsFetch: async () => assert.fail("no real integration"),
    autoloopReport: { sourceId, expectedRule, postEvent: async () => assert.fail("no POST"), observe: {
      binding, attest: async () => ({ ...binding }),
      read: async (path) => {
        assert.equal(path, "/healthz"); healthReads++;
        if (hold) { entered.resolve(); await release.promise; }
        return { ok: true, commit: "a".repeat(40) };
      },
    } },
  });
  try {
    t.mock.timers.enable({ apis: ["setInterval"] });
    service.reportObservation.start();
    await service.reportObservation.tick();
    assert.equal(healthReads, 1);
    assert.deepEqual(warnings(await f.state()), []);
    hold = true; f.set(due); t.mock.timers.tick(30000);
    await entered.promise;
    let manualSettled = false;
    const manual = service.reportObservation.tick().then(() => { manualSettled = true; });
    await delay(10);
    assert.equal(manualSettled, false);
    hold = false; release.resolve(); await manual;
    const afterManual = warnings(await f.state()).length, readsAfterManual = healthReads;
    f.set(due + 30000); t.mock.timers.tick(30000);
    await waitFor(async () => warnings(await f.state()).length === 1, "scheduled maintenance still completes normally");
    assert.equal(warnings(await f.state())[0].taskId, id);
    assert.equal(f.posted.length, 1);
    assert.equal(readsAfterManual, 2, "manual maintenance joins observation without repeating its reads");
    assert.equal(afterManual, 1, "awaited explicit tick must not skip its requested maintenance scan");
  } finally {
    release.resolve();
    await service.close();
  }
});

test("clock rollback pauses new warnings until the prior maintenance time is reached, then warns exactly once", async (t) => {
  const f = await fixture(t), id = await f.trigger();
  await f.switchProject("review-b");
  const last = due + hour; f.set(last); await f.tick();
  assert.deepEqual(warnings(await f.state()), []);
  await f.switchProject(project.id);
  f.set(due); await f.tick(); assert.deepEqual(warnings(await f.state()), []);
  f.set(last - 1); await f.tick(); assert.deepEqual(warnings(await f.state()), []);
  f.set(last); await f.tick();
  const after = await f.state();
  assert.equal(warnings(after).length, 1);
  checkWarning(warnings(after)[0], id, last);
  f.set(last + 1); await f.tick();
  assert.deepEqual(warnings(await f.state()), warnings(after));
});

for (const sharedState of [false, true]) {
  test("persisted-state check respects first-write queue and close guard, shared=" + sharedState, async (t) => {
    const { createConsoleStore } = await import("../apps/healing-hub/src/console-store.mjs");
    const root = await mkdtemp(join(tmpdir(), "review-store-queue-qa-")), dataDir = join(root, "new");
    const path = join(dataDir, "console-state.json"), backup = path + ".backup";
    const store = createConsoleStore({ dataDir, sharedState, initialState: { revision: 0, rows: [] },
      validate(v) { assert.ok(Array.isArray(v.rows)); } });
    const entered = gate(), release = gate();
    t.after(async () => {
      release.resolve();
      try { await store.close(); } finally { await rm(root, { recursive: true, force: true }); }
    });
    assert.equal(await store.hasPersistedState(), false);
    await assert.rejects(() => stat(dataDir), { code: "ENOENT" });
    const writing = store.transact(async (next) => {
      entered.resolve(); await release.promise;
      next.rows.push("local synthetic row"); return { changed: true };
    });
    await entered.promise;
    let settled = false;
    const query = store.hasPersistedState().then((value) => { settled = true; return { value }; },
      (error) => { settled = true; return { error: error.code }; });
    await delay(100);
    const settledEarly = settled;
    release.resolve(); await writing;
    const queuedResult = await query;
    assert.equal(await store.hasPersistedState(), true);
    await rename(path, backup);
    let missing;
    try { missing = await store.hasPersistedState().then((value) => ({ value }), (error) => ({ error: error.code })); }
    finally { await rename(backup, path); }
    assert.deepEqual(missing, { error: "STORE_READ_ERROR" }, "real initialized file loss remains an error");
    await store.close();
    const closed = await store.hasPersistedState().then((value) => ({ value }), (error) => ({ error: error.code }));
    assert.deepEqual({ settledEarly, queuedResult, closed },
      { settledEarly: false, queuedResult: { value: true }, closed: { error: "STORE_CLOSED" } });
  });
}

for (const failFirstWrite of [false, true]) {
  test("separate shared peer waits out the first initialization marker/rename window, fail=" + failFirstWrite, async () => {
    const { createConsoleStore } = await import("../apps/healing-hub/src/console-store.mjs");
    const { default: fs } = await import("node:fs/promises");
    const { syncBuiltinESMExports } = await import("node:module");
    const root = await mkdtemp(join(tmpdir(), "review-shared-marker-qa-")), dataDir = join(root, "state");
    const filename = join(dataDir, "console-state.json"), markerPath = join(dataDir, "console-state.initialized");
    const settings = { dataDir, sharedState: true, initialState: { revision: 0, rows: [] },
      validate(v) { assert.ok(Array.isArray(v.rows)); } };
    const writer = createConsoleStore(settings), peer = createConsoleStore(settings);
    const release = gate(), originalRename = fs.rename;
    let inRename = false, writing, checking;
    // Pause only this fixture's real final state-file rename, after the real marker and lock have been written.
    fs.rename = async (from, to) => {
      if (to === filename) {
        inRename = true;
        await release.promise;
        if (failFirstWrite) throw Object.assign(new Error("合成首次保存失败"), { code: "EIO" });
      }
      return originalRename(from, to);
    };
    syncBuiltinESMExports();
    try {
      assert.equal(await peer.hasPersistedState(), false);
      await assert.rejects(() => stat(dataDir), { code: "ENOENT" });
      writing = writer.transact((next) => {
        next.rows.push("local synthetic row"); return { changed: true };
      }).then(() => ({ committed: true }), (error) => ({ error: error.code }));
      await waitFor(() => inRename, "actual state writer must reach its first rename");
      assert.ok((await stat(markerPath)).isFile(), "actual initialization marker exists during the write");
      await assert.rejects(() => stat(filename), { code: "ENOENT" });
      let settled = false;
      checking = peer.hasPersistedState().then((value) => { settled = true; return { value }; },
        (error) => { settled = true; return { error: error.code }; });
      await delay(100);
      const settledEarly = settled;
      release.resolve();
      assert.deepEqual(await writing, failFirstWrite ? { error: "STORE_WRITE_ERROR" } : { committed: true });
      const result = await checking;
      if (failFirstWrite) {
        await assert.rejects(() => stat(markerPath), { code: "ENOENT" });
        assert.equal(await peer.hasPersistedState(), false);
      } else {
        assert.deepEqual(JSON.parse(await readFile(filename, "utf8")).rows, ["local synthetic row"]);
        assert.ok((await stat(markerPath)).isFile());
        assert.equal(await peer.hasPersistedState(), true);
      }
      assert.deepEqual({ settledEarly, result },
        { settledEarly: false, result: { value: !failFirstWrite } },
        "a separate store must resolve the actual first-save window rather than misreport data loss");
    } finally {
      release.resolve();
      await Promise.allSettled([writing, checking]);
      fs.rename = originalRename;
      syncBuiltinESMExports();
      try { await Promise.all([writer.close(), peer.close()]); }
      finally { await rm(root, { recursive: true, force: true }); }
    }
  });
}

test("explicit reminder requests coalesce before the scan and share one local follow-up after the scan", async (t) => {
  const { createReportObservation } = await import("../apps/healing-hub/src/autoloop-report-observation.mjs");
  const { scanDocumentReviewReminders } = await import("../apps/healing-hub/src/autoloop-dispatch.mjs");
  for (const phase of ["before-scan", "after-scan"]) {
    const id = randomUUID(), binding = { projectScope: scope(), sourceId, expectedRule,
      engineInstanceId: randomUUID(), generation: 1, ruleDigest: "a".repeat(64) };
    const entered = gate(), release = gate();
    let time = instant + due - 1, scans = 0, reads = 0;
    let state = { tasks: [{
      projectScope: scope(), task: { id, type: "doc-outdated", payload: { repo: project.repo } },
      status: { status: "failed" }, reconciliation: { status: "required", updatedAt: iso(), reason: "synthetic" },
      documentReviewReminder: marker(),
    }], activity: [] };
    const store = {
      async hasPersistedState() {
        if (phase === "before-scan" && scans === 0) { entered.resolve(); await release.promise; }
        return true;
      },
      async transact(operation) {
        const next = structuredClone(state), outcome = await operation(next);
        if (outcome.changed) state = next;
        return { value: outcome.value, state: structuredClone(state) };
      },
    };
    const scheduler = createReportObservation({
      binding, attest: async () => ({ ...binding }),
      read: async (path) => {
        assert.equal(path, "/healthz"); reads++;
        if (phase === "after-scan" && reads === 1) { entered.resolve(); await release.promise; }
        return { ok: true, commit: "a".repeat(40) };
      },
    }, {
      store, loadConfig: async () => ({ project }), now: () => new Date(time),
      audit: (s, action, message, identity, at, taskId, level) =>
        s.activity.unshift({ action, message, actor: identity.name, at, taskId, level }),
      scanDocumentReviewReminders(...args) { scans++; return scanDocumentReviewReminders(...args); },
    });
    try {
      const first = scheduler.tick();
      await entered.promise;
      assert.equal(scans, phase === "before-scan" ? 0 : 1);
      assert.deepEqual(warnings(state), []);
      time = instant + due;
      const manual = Array.from({ length: 2 }, () => scheduler.tick().then(() => warnings(state).length));
      release.resolve();
      const [, ...served] = await Promise.all([first, ...manual]);
      const actual = { scans, reads, served, warnings: warnings(state).length };
      t.diagnostic(phase + ": " + JSON.stringify(actual));
      assert.deepEqual(actual, {
        scans: phase === "before-scan" ? 1 : 2, reads: 1, served: [1, 1], warnings: 1,
      });
      checkWarning(warnings(state)[0], id, due);
      assert.deepEqual(find(state, id).documentReviewReminder, marker(0, due));
    } finally {
      release.resolve();
      await scheduler.close();
    }
  }
});
