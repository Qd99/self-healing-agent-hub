import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, rename, rm, rmdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import test from "node:test";
import { createConsoleServer } from "../apps/healing-hub/src/console-server.mjs";
import { createHealingService } from "../apps/healing-hub/src/console-service.mjs";
import { renderWorkers } from "../apps/console/public/v20/domains/operations/index.js";

const project = { id: "project-a", repo: "owner/repo", defaultBranch: "main" };
const actor = "观察测试管理员";
const sourceId = "fixture-source", expectedRule = "文档报告";
const states = ["queued", "claimed", "unknown", "done", "nothing", "cancelled"];
const instant = Date.parse("2026-12-27T00:00:00Z");
const commit = "a".repeat(40), marker = "SYNTHETIC_PRIVATE_UPSTREAM_VALUE";
const scope = (p) => JSON.stringify([p.id, p.repo]);
const initialBinding = {
  projectScope: scope(project), sourceId, expectedRule,
  engineInstanceId: randomUUID(), generation: 1, ruleDigest: "b".repeat(64),
};
const request = (type = "doc-outdated") => ({
  type, title: "合成报告", description: "仅诊断", priority: "low", requestId: randomUUID(),
});
const run = (state, id = 101) => ({
  run: id, rule: expectedRule, state, attempts: 0, error: null,
  finishedAt: ["done", "nothing", "cancelled"].includes(state) ? new Date(instant).toISOString() : null,
  summary: null, events: null,
});
const outcome = (event, runs = [run("done")]) => ({ event, routed: [expectedRule], paused: [], runs });
const ack = (event) => ({ event, duplicate: false, routed: [expectedRule], paused: [] });
const find = (state, id) => state.tasks.find((r) => r.task.id === id);
const view = (snapshot) => snapshot.autoloopReportObservation;
const reportFor = (snapshot, id) => view(snapshot)?.reports.find((r) => r.taskId === id);
const countReads = (f, path) => f.reads.filter((r) => r.path === path).length;
const countEvents = (f) => f.reads.filter((r) => r.path.startsWith("/v1/events/")).length;
const deferred = () => { let resolve; const promise = new Promise((r) => { resolve = r; }); return { promise, resolve }; };
const rule = (taskType, engine, action) => ({
  id: taskType, name: taskType, enabled: true, match: { taskType },
  processor: { engine, action, priority: "low" },
});
async function waitFor(predicate, timeout = 2000) {
  const deadline = performance.now() + timeout;
  while (!predicate() && performance.now() < deadline) await delay(10);
  assert.ok(predicate(), "expected production callback to be reached");
}

async function fixture(t, options = {}) {
  const rootDir = await mkdtemp(join(tmpdir(), "hub-report-observation-qa-"));
  const dataDir = join(rootDir, "data"), statePath = join(dataDir, "console-state.json");
  await mkdir(join(rootDir, "configs")); await mkdir(join(rootDir, "public"));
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
  let time = instant, service, server, base, headers;
  const state = async () => JSON.parse(await readFile(statePath, "utf8"));
  const posted = [], reads = [], attestations = [], services = new Set(), cleanup = [];
  const binding = { ...initialBinding, ...options.binding };
  const control = {
    identity: { ...binding },
    read: (path) => path === "/healthz" ? { ok: true, commit } : outcome(Number(path.split("/").at(-1))),
    post: (_event, index) => ack(index + 100),
  };
  const postEvent = async (event, opts) => {
    posted.push(structuredClone(event));
    return control.post(event, posted.length, opts);
  };
  const observe = {
    binding: { ...binding },
    attest: async ({ signal }) => {
      attestations.push({ at: time, signal });
      return structuredClone(control.identity);
    },
    read: async (path, opts) => {
      reads.push({ path, method: opts?.method, signal: opts?.signal, at: time });
      return control.read(path, opts);
    },
  };
  const serviceOptions = (withObserver) => ({
    rootDir, dataDir, clock: () => new Date(time),
    integrationsEnv: options.shared ? { HEALING_SHARED_STATE: "1" } : {},
    integrationsFetch: async () => assert.fail("non-fixture integration"),
    ...(options.configured === false ? {} : {
      autoloopReport: { sourceId, expectedRule, postEvent, ...(withObserver ? { observe } : {}) },
    }),
  });
  function createService(withObserver) {
    const current = createHealingService(serviceOptions(withObserver));
    services.add(current);
    return current;
  }
  async function close() {
    if (server) { await server.shutdown(); server = undefined; }
    if (service) {
      await service.close();
      services.delete(service);
      service = undefined;
    }
  }
  async function open(withObserver = true) {
    if (!options.http) { service = createService(withObserver); return; }
    const consoleToken = randomUUID(), workerToken = randomUUID();
    server = createConsoleServer({
      ...serviceOptions(withObserver),
      publicDir: join(rootDir, "public"), consoleToken, workerToken,
    });
    server.listen(0, "127.0.0.1"); await once(server, "listening");
    base = "http://127.0.0.1:" + server.address().port;
    const login = await fetch(base + "/api/healing/session", {
      method: "POST", headers: { Authorization: "Bearer " + consoleToken, Origin: base },
    });
    assert.equal(login.status, 200);
    const session = await login.json();
    headers = { Cookie: login.headers.get("set-cookie").split(";")[0], Origin: base,
      "X-Heal-CSRF": session.snapshot.csrfToken };
  }
  t.after(async () => {
    try {
      for (const fn of cleanup) fn();
      await close();
      await Promise.all([...services].map((item) => item.close()));
    } finally { await rm(rootDir, { recursive: true, force: true }); }
  });
  await open(options.observer !== false);
  async function call(path, body) {
    const r = await fetch(base + "/api/healing" + path, {
      method: body === undefined ? "GET" : "POST",
      headers: { ...headers, ...(body === undefined ? {} : { "Content-Type": "application/json" }) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      signal: AbortSignal.timeout(12000),
    });
    return { status: r.status, body: await r.json() };
  }
  return {
    state, statePath, binding, control, reads, posted, attestations, cleanup, close, open,
    set: (ms) => { time = instant + ms; },
    at: () => new Date(time).toISOString(),
    peer: () => createService(true),
    // The old service has no observation lifecycle; preserve a behavior-based
    // comparison (no outbound GET) rather than failing solely at member lookup.
    tick: () => service.reportObservation?.tick?.(),
    trigger: (body = request()) => service.trigger(body, actor),
    reconcile: (id, body) => service.reconcile(id, body, actor),
    snapshot: () => service.snapshot(),
    call,
    async switchProject(id) { config.project.id = id; await writeConfig(); },
  };
}

test("explicit new binding fences the report POST before and after the source callback", async (t) => {
  const foreign = await fixture(t, { binding: { projectScope: scope({ ...project, id: "project-b" }) } });
  const rejection = await foreign.trigger().then(() => 201, (error) => error.status);
  const badBefore = await fixture(t);
  badBefore.control.identity.engineInstanceId = randomUUID();
  const before = await badBefore.trigger();
  const prior = find(await badBefore.state(), before.taskId);
  const badAfter = await fixture(t);
  badAfter.control.post = (_event, index) => {
    badAfter.control.identity.ruleDigest = "c".repeat(64);
    return ack(index + 100);
  };
  const after = await badAfter.trigger();
  const later = find(await badAfter.state(), after.taskId);

  assert.equal(rejection, 422);
  assert.equal(foreign.posted.length, 0);
  assert.ok(!(await foreign.state()).tasks.some((row) => row.engineDispatch));
  assert.equal(badBefore.posted.length, 0);
  assert.equal(badAfter.posted.length, 1);
  for (const row of [prior, later]) {
    assert.equal(row.engineDispatch.schemaVersion, 2);
    assert.equal(row.engineDispatch.mappingStatus, "unknown");
    assert.equal(row.engineDispatch.sourceSeq, null);
    assert.equal(row.reconciliation.status, "required");
  }
});

test("only verified v2 report retains bounded local read-only observations, not a business terminal result", async (t) => {
  const f = await fixture(t);
  let beforePost;
  f.control.post = async (_event, index) => {
    beforePost = (await f.state()).tasks.at(-1).engineDispatch;
    return ack(index + 100);
  };
  const result = await f.trigger(), id = result.taskId;
  f.control.read = (path) => {
    if (path === "/healthz") return { ok: true, commit };
    return outcome(101, states.map((s, n) => ({
      ...run(s, 300 + n), ...(s === "done" ? { summary: marker, events: [] } : {}),
    })));
  };
  await f.tick();
  const snapshot = await f.snapshot(), report = reportFor(snapshot, id);
  const stored = find(await f.state(), id);
  assert.equal(beforePost.schemaVersion, 2);
  assert.equal(beforePost.engineInstanceId, f.binding.engineInstanceId);
  assert.equal(beforePost.ruleDigest, f.binding.ruleDigest);
  assert.equal(beforePost.generation, f.binding.generation);
  assert.equal(beforePost.mappingStatus, "intent");
  assert.equal(beforePost.sourceSeq, null);
  assert.equal(stored.engineDispatch.sourceSeq, 101);
  assert.equal(countReads(f, "/healthz"), 1);
  assert.equal(countReads(f, "/v1/events/101"), 1);
  assert.ok(f.reads.every((r) => r.method === "GET" && r.signal instanceof AbortSignal));
  assert.ok(f.attestations.length >= 4, "pre/post dispatch and pre/post observation verify actual binding");
  assert.equal(view(snapshot).configured, true);
  assert.equal(view(snapshot).health.status, "online");
  assert.equal(view(snapshot).health.commit, commit);
  assert.equal(report.status, "observed");
  assert.equal(report.lastObservedAt, f.at());
  assert.deepEqual(report.runs, Object.fromEntries(states.map((s) => [s, 1])));
  assert.equal(stored.status.status, "pending");
  assert.equal(stored.result, undefined);
  assert.equal(stored.engineDispatch.mappingStatus, "received");
  assert.equal(stored.engineDispatch.cursor, null);
  assert.ok(!JSON.stringify(await f.state()).includes(marker));
  assert.ok(!JSON.stringify(snapshot).includes(marker));
  assert.ok(!JSON.stringify(view(snapshot)).includes(f.binding.engineInstanceId));
  assert.ok(!JSON.stringify(view(snapshot)).includes(f.binding.ruleDigest));
  const html = renderWorkers(snapshot, {});
  assert.match(html, /Autoloop 只读报告观察/);
  assert.match(html, /不代表任务完成/);
  assert.ok(html.includes(commit));

  const reads = f.reads.length;
  await f.snapshot(); await f.snapshot(); await f.tick();
  f.set(9999); await f.tick();
  assert.equal(f.reads.length, reads, "snapshot and early ticks do not independently call the source");
  for (const ms of [10000, 20000, 30000]) { f.set(ms); await f.tick(); }
  assert.equal(countReads(f, "/v1/events/101"), 4);
  assert.equal(countReads(f, "/healthz"), 2);
  assert.equal(f.posted.length, 1);
  assert.equal(find(await f.state(), id).status.status, "pending");
});

test("legacy v1 cannot acquire a fresh identity and a new unknown dispatch without source sequence is never polled", async (t) => {
  const f = await fixture(t, { observer: false });
  const old = await f.trigger(), id = old.taskId;
  const v1 = find(await f.state(), id).engineDispatch;
  assert.equal(v1.schemaVersion, 1);
  await f.tick();
  assert.equal(f.reads.length, 0);
  await f.close(); await f.open();
  f.control.post = () => { throw new Error(marker); };
  const next = await f.trigger();
  await f.tick();
  const snapshot = await f.snapshot(), current = find(await f.state(), next.taskId);
  assert.deepEqual(find(await f.state(), id).engineDispatch, v1);
  assert.equal(current.engineDispatch.schemaVersion, 2);
  assert.equal(current.engineDispatch.sourceSeq, null);
  assert.equal(current.engineDispatch.mappingStatus, "unknown");
  assert.equal(reportFor(snapshot, id).status, "unbound");
  assert.equal(reportFor(snapshot, id).runs, null);
  assert.notEqual(reportFor(snapshot, next.taskId).status, "observed");
  assert.equal(countEvents(f), 0);
  assert.equal(f.posted.length, 2);
});

test("health is based on valid success, exact age thresholds, failed reads and clock rollback", async (t) => {
  const f = await fixture(t);
  assert.equal(view(await f.snapshot())?.health.status ?? "unknown", "unknown");
  await f.tick();
  assert.equal(countReads(f, "/healthz"), 1);
  assert.equal(view(await f.snapshot()).health.status, "online");
  const success = view(await f.snapshot()).health.lastSuccessAt;
  f.control.read = () => { throw new Error(marker); };
  f.set(29999); await f.tick();
  assert.equal(countReads(f, "/healthz"), 1);
  f.set(30000); await f.tick();
  assert.equal(countReads(f, "/healthz"), 2);
  for (const [time, expected] of [[30000, "unknown"], [89999, "unknown"], [90000, "stale"], [299999, "stale"], [300000, "unavailable"]]) {
    f.set(time);
    const snapshot = await f.snapshot(), health = view(snapshot).health;
    assert.equal(health.status, expected, "clock at " + time);
    assert.equal(health.lastSuccessAt, success);
    assert.equal(health.commit, commit);
    assert.ok(!JSON.stringify(snapshot).includes(marker));
  }
  f.control.read = () => ({ ok: true, commit });
  await f.tick();
  assert.equal(view(await f.snapshot()).health.status, "online");
  assert.equal(view(await f.snapshot()).health.lastSuccessAt, f.at());
  f.set(299999); await f.tick();
  assert.equal(view(await f.snapshot()).health.status, "unknown");
  assert.equal(countReads(f, "/healthz"), 3, "clock rollback must not reserve another read");
});

test("invalid event responses and read failure preserve prior trustworthy observation without pretending completion", async (t) => {
  const f = await fixture(t);
  const id = (await f.trigger()).taskId;
  await f.tick();
  const prior = reportFor(await f.snapshot(), id);
  assert.equal(prior?.status, "observed");
  const invalid = [
    () => outcome(102),
    () => ({ ...outcome(101), routed: ["wrong-rule"] }),
    () => ({ ...outcome(101), routed: [expectedRule, "other"] }),
    () => ({ ...outcome(101), paused: [expectedRule] }),
    () => outcome(101, [run("success")]),
    () => outcome(101, [run("done", 300), run("queued", 300)]),
    () => outcome(101, [run("done", -1)]),
    () => outcome(101, [{ ...run("done"), rule: "foreign-rule" }]),
    () => { throw Object.assign(new Error(marker), { status: 404 }); },
    () => { throw Object.assign(new Error(marker), { status: 401 }); },
  ];
  for (const [n, bad] of invalid.entries()) {
    f.control.read = (path) => path === "/healthz" ? { ok: true, commit } : bad();
    f.set((n + 1) * 10000); await f.tick();
    const snapshot = await f.snapshot(), row = reportFor(snapshot, id);
    assert.ok(["unavailable", "unverified"].includes(row.status));
    assert.equal(row.lastObservedAt, prior.lastObservedAt);
    assert.deepEqual(row.runs, prior.runs);
    assert.ok(row.reason);
    assert.equal(find(await f.state(), id).status.status, "pending");
    assert.ok(!JSON.stringify(snapshot).includes(marker));
  }
  assert.equal(countEvents(f), invalid.length + 1);
  assert.equal(f.posted.length, 1);
});

test("durable per-event reservation precedes read, concurrent ticks and project change cannot adopt late observation", async (t) => {
  const f = await fixture(t, { shared: true });
  const id = (await f.trigger()).taskId;
  const entered = deferred(), release = deferred();
  f.cleanup.push(release.resolve);
  let reservation, reached = false;
  f.control.read = async (path) => {
    if (path === "/healthz") return { ok: true, commit };
    reservation = find(await f.state(), id).engineDispatch.observation?.attempt;
    reached = true; entered.resolve();
    await release.promise;
    return outcome(101);
  };
  const first = f.tick();
  await waitFor(() => reached);
  await entered.promise;
  assert.ok(reservation?.id, "reservation token must already be durable at the source read");
  assert.equal(reservation.at, f.at());
  const peer = f.peer(), second = peer.reportObservation?.tick?.(), third = f.tick();
  // The report GET must not hold the Hub JSON transaction open.
  const ordinary = await Promise.race([
    f.trigger(request("lint-error")),
    delay(1800).then(() => assert.fail("unrelated Hub write was blocked by report observation")),
  ]);
  assert.equal(find(await f.state(), ordinary.taskId).task.type, "lint-error");
  await f.switchProject("project-b");
  const other = await f.snapshot();
  assert.equal(other.project.id, "project-b");
  assert.equal(reportFor(other, id), undefined, "foreign report never projected");
  release.resolve();
  await Promise.all([first, second, third]);
  await f.switchProject(project.id);
  const snapshot = await f.snapshot(), saved = reportFor(snapshot, id);
  assert.equal(countReads(f, "/v1/events/101"), 1);
  assert.equal(saved.lastObservedAt, null);
  assert.notEqual(saved.status, "observed");
  assert.equal(find(await f.state(), id).status.status, "pending");
  assert.equal(f.posted.length, 1);
});

test("source identity changed during a read cannot commit new observation or re-sign the saved binding", async (t) => {
  const f = await fixture(t);
  const id = (await f.trigger()).taskId;
  await f.tick();
  const prior = reportFor(await f.snapshot(), id);
  assert.equal(prior?.status, "observed");
  f.set(10000);
  f.control.read = (path) => {
    if (path === "/healthz") return { ok: true, commit };
    f.control.identity.engineInstanceId = randomUUID();
    f.control.identity.generation += 1;
    return outcome(101, [run("cancelled")]);
  };
  await f.tick();
  const saved = find(await f.state(), id);
  assert.equal(saved.engineDispatch.engineInstanceId, f.binding.engineInstanceId);
  assert.equal(saved.engineDispatch.generation, f.binding.generation);
  assert.equal(saved.engineDispatch.mappingStatus, "received");
  assert.equal(saved.status.status, "pending");
  const observation = reportFor(await f.snapshot(), id);
  assert.notEqual(observation?.status, "observed");
  assert.notEqual(observation?.lastObservedAt, f.at());
  f.set(20000); await f.tick();
  assert.equal(countEvents(f), 2, "new identity must not query the old event number");
  assert.equal(f.posted.length, 1);
});

test("failed durable reservation does not reach source GET; repaired store enables safe read only", async (t) => {
  const f = await fixture(t);
  const id = (await f.trigger()).taskId;
  const backup = f.statePath + ".qa-backup";
  await rename(f.statePath, backup); await mkdir(f.statePath);
  try { await Promise.allSettled([f.tick()]); }
  finally { await rmdir(f.statePath); await rename(backup, f.statePath); }
  assert.equal(countEvents(f), 0);
  await f.tick();
  assert.equal(countEvents(f), 1);
  assert.equal(reportFor(await f.snapshot(), id)?.status, "observed");
  assert.equal(f.posted.length, 1);
});

test("server lifecycle starts observation, periodic tick reads known sequence, snapshot is not a network trigger", { timeout: 20000 }, async (t) => {
  const f = await fixture(t, { http: true });
  await waitFor(() => countReads(f, "/healthz") === 1);
  const r = await f.call("/trigger", request());
  assert.equal(r.status, 201);
  const id = r.body.taskId;
  const first = f.reads.length;
  for (let n = 0; n < 3; n++) assert.equal((await f.call("/snapshot")).status, 200);
  assert.equal(f.reads.length, first);
  f.set(10000);
  await waitFor(() => countReads(f, "/v1/events/101") === 1, 12000);
  let last;
  const deadline = performance.now() + 2000;
  do { last = await f.call("/snapshot"); if (reportFor(last.body, id)?.status === "observed") break; await delay(10); }
  while (performance.now() < deadline);
  assert.equal(last.status, 200);
  assert.equal(reportFor(last.body, id)?.status, "observed");
  assert.equal(find(last.body, id).status.status, "pending");
  assert.equal(f.posted.length, 1);
  assert.match(renderWorkers(last.body, {}), /Autoloop 只读报告观察/);
  await f.close();
});

test("observed done and manual resolution of an unknown report do not release active capacity", { timeout: 60000 }, async (t) => {
  const f = await fixture(t);
  f.control.post = (_event, index) => index === 2
    ? { ...ack(index + 100), routed: ["unexpected-rule"] }
    : ack(index + 100);
  const done = (await f.trigger()).taskId;
  const unknown = (await f.trigger()).taskId;
  const before = find(await f.state(), unknown);
  assert.equal(before.engineDispatch.mappingStatus, "unknown");
  assert.equal(before.engineDispatch.sourceSeq, 102);
  await f.tick();
  const snapshot = await f.snapshot();
  assert.equal(reportFor(snapshot, done)?.status, "observed");
  assert.equal(reportFor(snapshot, done).runs.done, 1);
  const current = find(await f.state(), unknown);
  assert.equal(find(await f.state(), done).status.status, "pending");
  assert.equal(current.engineDispatch.mappingStatus, "unknown");
  assert.equal(current.reconciliation.status, "required");
  assert.equal(current.status.status, "failed");
  // Neither a source's "done" response nor a human fact record proves stopping.
  // Exercise the actual service reconcile operation through its standard actor.
  await f.reconcile(unknown, {
    expectedRevision: current.revision, outcome: "no-changes", note: "合成记录，未确认外部停止", requestId: randomUUID(),
  });
  const manuallyRecorded = find(await f.state(), unknown);
  assert.equal(manuallyRecorded.reconciliation.status, "resolved");
  assert.equal(manuallyRecorded.engineDispatch.mappingStatus, "unknown");
  for (let n = 2; n < 50; n++) await f.trigger();
  const stateBefore = await f.state();
  assert.equal(stateBefore.tasks.filter((r) => r.engineDispatch).length, 50);
  await assert.rejects(() => f.trigger(), (error) => error.status === 429 && error.code === "AUTOLOOP_BACKPRESSURE");
  assert.equal(f.posted.length, 50);
  assert.deepEqual(await f.state(), stateBefore);
});

test("closing observation aborts an in-flight read without resending or waiting indefinitely", async (t) => {
  const f = await fixture(t);
  await f.trigger();
  let entered = false, signal;
  f.control.read = (path, opts) => {
    if (path === "/healthz") return { ok: true, commit };
    signal = opts.signal; entered = true;
    return new Promise((_resolve, reject) => {
      if (signal.aborted) reject(new Error("aborted"));
      else signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
    });
  };
  const pending = f.tick();
  await waitFor(() => entered);
  await Promise.race([
    f.close(),
    delay(2000).then(() => assert.fail("service close did not drain or abort observation")),
  ]);
  await Promise.allSettled([pending]);
  assert.equal(signal.aborted, true);
  assert.equal(f.posted.length, 1);
});

function observationReplica(f, binding, attest, read, postEvent = () => ack(101)) {
  return createHealingService({
    rootDir: join(f.statePath, "../.."), dataDir: join(f.statePath, ".."),
    clock: () => new Date(f.at()), integrationsEnv: { HEALING_SHARED_STATE: "1" },
    integrationsFetch: async () => assert.fail("non-fixture integration"),
    autoloopReport: { sourceId, expectedRule, postEvent, observe: { binding, attest, read } },
  });
}

test("a current successful scheduler generation is not replaced by a stale or differently configured replica", async (t) => {
  const old = await fixture(t, { shared: true });
  await old.tick();
  assert.equal(view(await old.snapshot()).health.status, "online");
  const nextBinding = { ...old.binding, engineInstanceId: randomUUID(), generation: 2, ruleDigest: "c".repeat(64) };
  old.control.identity = { ...nextBinding };
  const currentReads = [], otherReads = [];
  const current = observationReplica(old, nextBinding, async () => structuredClone(nextBinding), async (path) => {
    currentReads.push(path); return { ok: true, commit };
  });
  const different = observationReplica(old, { ...nextBinding, ruleDigest: "d".repeat(64) },
    async () => structuredClone(nextBinding), async (path) => {
      otherReads.push(path); return { ok: true, commit };
    });
  try {
    old.set(30000); await current.reportObservation.tick();
    const beforeOld = (await old.state()).autoloopReportHealth;
    assert.equal(beforeOld.binding.generation, 2);
    assert.equal(view(await current.snapshot()).health.status, "online");
    const oldReads = old.reads.length;
    old.set(31000); await old.tick();
    const afterOld = (await old.state()).autoloopReportHealth;
    const visibleAfterOld = view(await current.snapshot()).health;

    old.set(60000); await current.reportObservation.tick();
    const beforeDifferent = (await old.state()).autoloopReportHealth;
    assert.equal(beforeDifferent.binding.generation, 2);
    assert.equal(view(await current.snapshot()).health.status, "online");
    old.set(61000); await different.reportObservation.tick();
    const afterDifferent = (await old.state()).autoloopReportHealth;
    const visibleAfterDifferent = view(await current.snapshot()).health;

    assert.deepEqual(currentReads, ["/healthz", "/healthz"]);
    assert.equal(old.reads.length, oldReads);
    assert.deepEqual(otherReads, []);
    assert.equal(old.posted.length, 0);
    assert.deepEqual(afterOld, beforeOld, "lower generation cannot replace current health");
    assert.equal(visibleAfterOld.status, "online");
    assert.deepEqual(afterDifferent, beforeDifferent, "a differing binding at the same generation cannot replace current health");
    assert.equal(visibleAfterDifferent.status, "online");
  } finally {
    await Promise.all([current.close(), different.close()]);
  }
});

test("switching selection while waiting for a scheduler callback skips later reads; returning allows normal refresh", async (t) => {
  const f = await fixture(t, { observer: false, shared: true });
  await f.close();
  const entered = deferred(), release = deferred();
  let waiting = false, hold = false, selected = project.id, posted = 0;
  const reads = [];
  const service = observationReplica(f, f.binding, async () => {
    if (hold) {
      waiting = true; entered.resolve();
      await release.promise;
    }
    return structuredClone(f.binding);
  }, async (path) => {
    reads.push({ path, selected });
    return path === "/healthz" ? { ok: true, commit } : outcome(101);
  }, () => { posted++; return ack(101); });
  try {
    const { taskId } = await service.trigger(request(), actor);
    hold = true;
    const pending = service.reportObservation.tick();
    await waitFor(() => waiting);
    await entered.promise;
    const reserved = await f.state();
    await f.switchProject("project-b"); selected = "project-b";
    hold = false; release.resolve();
    await pending;
    const after = await f.state(), other = await service.snapshot();
    const duringSwitch = structuredClone(reads);
    assert.equal(other.project.id, "project-b");
    assert.equal(reportFor(other, taskId), undefined);
    assert.equal(find(after, taskId).engineDispatch.observation?.lastSuccess ?? null, null);
    assert.equal(after.autoloopReportHealth?.observation.lastSuccess ?? null, null);
    assert.deepEqual(find(after, taskId).engineDispatch.observation,
      find(reserved, taskId).engineDispatch.observation);
    assert.deepEqual(after.autoloopReportHealth, reserved.autoloopReportHealth);

    await f.switchProject(project.id); selected = project.id;
    f.set(30000); await service.reportObservation.tick();
    const snapshot = await service.snapshot();
    assert.equal(view(snapshot).health.status, "online");
    assert.equal(reportFor(snapshot, taskId).status, "observed");
    assert.deepEqual(reads.slice(duringSwitch.length).map((r) => r.path).sort(), ["/healthz", "/v1/events/101"]);
    assert.ok(reads.slice(duringSwitch.length).every((r) => r.selected === project.id));
    assert.equal(posted, 1);
    assert.deepEqual(duringSwitch, [], "a completed callback must not trigger reads for a project no longer selected");
  } finally {
    release.resolve();
    await service.close();
  }
});

test("a previous scheduler instance displays historical reports as unverified after a valid generation change", async (t) => {
  const old = await fixture(t, { shared: true });
  const id = (await old.trigger()).taskId;
  await old.tick();
  const initial = reportFor(await old.snapshot(), id);
  assert.equal(initial.status, "observed");
  assert.equal(initial.runs.done, 1);
  const history = structuredClone(find(await old.state(), id).engineDispatch.observation);
  const nextBinding = { ...old.binding, engineInstanceId: randomUUID(), generation: 2, ruleDigest: "c".repeat(64) };
  old.control.identity = { ...nextBinding };
  const currentReads = [], otherReads = [];
  const current = observationReplica(old, nextBinding, async () => structuredClone(nextBinding), async (path) => {
    currentReads.push(path); return { ok: true, commit };
  });
  const otherBinding = { ...old.binding, projectScope: scope({ ...project, id: "project-b" }), engineInstanceId: randomUUID() };
  const other = observationReplica(old, otherBinding, async () => structuredClone(otherBinding), async (path) => {
    otherReads.push(path); return { ok: true, commit };
  });
  try {
    old.set(30000); await current.reportObservation.tick();
    assert.equal(view(await current.snapshot()).health.status, "online");
    const previousReads = old.reads.length;
    old.set(31000); await old.tick();
    const persisted = await old.state();
    assert.equal(persisted.autoloopReportHealth.binding.generation, 2);
    assert.equal(old.reads.length, previousReads);
    assert.deepEqual(find(persisted, id).engineDispatch.observation, history);
    const fromOld = reportFor(await old.snapshot(), id);
    const fromCurrent = reportFor(await current.snapshot(), id);
    assert.equal(fromCurrent.status, "unverified");
    assert.equal(fromCurrent.runs, null);

    // A valid binding in another chosen project remains usable. The old report
    // is not projected there, nor is its persisted historical fact discarded.
    await old.switchProject("project-b");
    old.set(32000); await other.reportObservation.tick();
    const projectB = await other.snapshot();
    assert.equal(projectB.project.id, "project-b");
    assert.equal(view(projectB).health.status, "online");
    assert.equal(reportFor(projectB, id), undefined);
    assert.deepEqual(currentReads, ["/healthz"]);
    assert.deepEqual(otherReads, ["/healthz"]);
    const saved = find(await old.state(), id);
    assert.deepEqual(saved.engineDispatch.observation, history);
    assert.equal(saved.status.status, "pending");
    assert.equal(old.posted.length, 1);

    assert.equal(fromOld.status, "unverified", "an outdated replica must not project old counts as current");
    assert.equal(fromOld.runs, null);
  } finally {
    await Promise.all([current.close(), other.close()]);
  }
});
