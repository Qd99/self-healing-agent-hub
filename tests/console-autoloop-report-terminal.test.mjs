import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, rename, rm, rmdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import test from "node:test";
import { createHealingService } from "../apps/healing-hub/src/console-service.mjs";
import { renderWorkers } from "../apps/console/public/v20/domains/operations/index.js";

const sourceId = "terminal-source", expectedRule = "文档报告";
const project = { id: "terminal-project", repo: "fixture/docs", defaultBranch: "main" };
const scope = JSON.stringify([project.id, project.repo]);
const actor = "合成报告管理员";
const instant = Date.parse("2026-12-27T00:00:00Z");
const finishedAt = new Date(instant).toISOString();
const receiptType = "hub.doc-report.receipt.v1";
const sha256 = (s) => createHash("sha256").update(s).digest("hex");
const docs = [
  { documentIdSha256: "1".repeat(64), contentSha256: "a".repeat(64), outdated: true },
  { documentIdSha256: "2".repeat(64), contentSha256: "b".repeat(64), outdated: false },
];
const receiptId = (eventId, taskId) => "hub-report:" + sha256(JSON.stringify([eventId, taskId]));
const detailFor = (event, documents = docs, conclusion = documents.some((d) => d.outdated) ? "outdated" : "up-to-date") =>
  JSON.stringify({ schemaVersion: 1, eventId: event.id, taskId: event.subject, conclusion, documents });
const receipt = (event, documents = docs) => ({
  id: receiptId(event.id, event.subject), type: receiptType, subject: event.subject,
  summary: "报告已经生成", detail: detailFor(event, documents), link: "",
});
const run = (events = [], state = "done", id = 301) => ({
  run: id, rule: expectedRule, state, attempts: 0, error: null, finishedAt,
  summary: "仅这句话不是业务完成证据", events,
});
const outcome = (seq, runs = [run()]) => ({ event: seq, routed: [expectedRule], paused: [], runs });
const ack = (event) => ({ event, duplicate: false, routed: [expectedRule], paused: [] });
const request = () => ({ type: "doc-outdated", title: "合成文档检查", description: "禁止外部改动", priority: "low", requestId: randomUUID() });
const find = (data, id) => data.tasks.find((entry) => entry.task.id === id);
const reportFor = (snapshot, id) => snapshot.autoloopReportObservation?.reports.find((r) => r.taskId === id);
const deferred = () => { let resolve; const promise = new Promise((r) => { resolve = r; }); return { promise, resolve }; };
async function waitFor(predicate) {
  const end = performance.now() + 2000;
  while (!predicate() && performance.now() < end) await delay(10);
  assert.ok(predicate(), "expected fixture callback reached");
}

async function fixture(t, options = {}) {
  const rootDir = await mkdtemp(join(tmpdir(), "hub-terminal-qa-"));
  const dataDir = join(rootDir, "data"), statePath = join(dataDir, "console-state.json");
  await mkdir(join(rootDir, "configs"));
  await writeFile(join(rootDir, "configs/healing-config.json"), JSON.stringify({
    project, engines: { fast: { type: "pull-worker" }, autoloop: { type: "report" } },
    safety: { maxFilesPerFix: 3, protectedPaths: ["deploy/"], requiredChecks: ["npm test"] },
    triggers: { manual: { enabled: true, requireAuth: true } },
  }));
  await writeFile(join(rootDir, "configs/healing-rules.json"), JSON.stringify({
    version: "1", rules: [{
      id: "doc", name: "doc", enabled: true, match: { taskType: "doc-outdated" },
      processor: { engine: "autoloop", action: "report", priority: "low" },
    }],
  }));
  let service, time = instant;
  const services = new Set(), cleanup = [], posted = [], reads = [];
  const binding = { projectScope: scope, sourceId, expectedRule, engineInstanceId: randomUUID(), generation: 1, ruleDigest: "c".repeat(64) };
  const control = {
    identity: { ...binding },
    post: (_event, index) => ack(100 + index),
    read: (path) => path === "/healthz" ? { ok: true, commit: "a".repeat(40) } : outcome(Number(path.split("/").at(-1))),
  };
  const state = async () => JSON.parse(await readFile(statePath, "utf8"));
  const observe = {
    binding,
    attest: async () => structuredClone(control.identity),
    read: async (path, opts) => {
      reads.push({ path, method: opts.method });
      return control.read(path, opts);
    },
  };
  const openService = (withObserver) => {
    const s = createHealingService({
      rootDir, dataDir, clock: () => new Date(time),
      integrationsEnv: options.shared ? { HEALING_SHARED_STATE: "1" } : {},
      integrationsFetch: async () => assert.fail("non-fixture integration"),
      autoloopReport: {
        sourceId, expectedRule,
        postEvent: async (event) => { posted.push(structuredClone(event)); return control.post(event, posted.length); },
        ...(withObserver ? { observe } : {}),
      },
    });
    services.add(s); return s;
  };
  const close = async () => {
    if (!service) return;
    await service.close(); services.delete(service); service = undefined;
  };
  const open = (withObserver = true) => { service = openService(withObserver); };
  open(options.observer !== false);
  t.after(async () => {
    try { for (const fn of cleanup) fn(); await Promise.all([...services].map((s) => s.close())); }
    finally { await rm(rootDir, { recursive: true, force: true }); }
  });
  return {
    state, statePath, close, open, binding, posted, reads, control, cleanup,
    set: (ms) => { time = instant + ms; },
    at: () => new Date(time).toISOString(),
    trigger: (body = request()) => service.trigger(body, actor),
    snapshot: () => service.snapshot(),
    tick: () => service.reportObservation.tick(),
    reconcile: (id, body) => service.reconcile(id, body, actor),
    peer: () => openService(true),
    action: (id, action, body) => service.taskAction(id, action, body, actor),
  };
}

const expectBackpressure = (error) => error.status === 429 && error.code === "AUTOLOOP_BACKPRESSURE";
const keepPlainHealth = (f, response) => {
  f.control.read = (path) => path === "/healthz" ? { ok: true, commit: "a".repeat(40) } : response(Number(path.split("/").at(-1)));
};

test("only a canonical structured receipt completes a known received report and is immutable", async (t) => {
  const f = await fixture(t);
  const body = request(), { taskId } = await f.trigger(body), original = f.posted[0], seq = 101;
  await f.tick();
  const before = find(await f.state(), taskId);
  assert.equal(before.status.status, "pending", "plain upstream done is not completion");
  const receiptEvent = receipt(original);
  keepPlainHealth(f, (n) => outcome(n, [run([receiptEvent])]));
  f.set(10000); await f.tick();
  const saved = find(await f.state(), taskId), snapshot = await f.snapshot();
  const terminal = {
    schemaVersion: 1, receiptId: receiptEvent.id, sourceRunId: 301, sourceFinishedAt: finishedAt,
    conclusion: "outdated", checkedCount: 2, outdatedCount: 1,
    evidenceSha256: sha256(JSON.stringify(docs)), observedAt: f.at(),
  };
  assert.equal(saved.engineDispatch.schemaVersion, 2);
  assert.equal(saved.engineDispatch.mappingStatus, "completed");
  assert.deepEqual(saved.engineDispatch.terminal, terminal);
  assert.equal(saved.engineDispatch.sourceSeq, seq);
  assert.equal(saved.status.status, "completed");
  assert.equal(saved.status.progress, 100);
  assert.equal(saved.status.completedAt, terminal.observedAt);
  assert.equal(saved.executionPhase, "done");
  assert.equal(saved.revision, before.revision + 1);
  assert.equal(saved.result, undefined);
  assert.equal(saved.proposal, undefined);
  assert.deepEqual(reportFor(snapshot, taskId).receipt, terminal);
  assert.equal(find(snapshot, taskId).status.status, "completed");
  assert.equal(find(snapshot, taskId).result, undefined);
  const html = renderWorkers(snapshot, {});
  assert.match(html, /回执.*已核验|已核验.*回执|报告.*已核验|已核验.*报告|已验证.*报告/);
  const rawMarkers = ["documentIdSha256", "contentSha256",
    ...docs.flatMap(({ documentIdSha256, contentSha256 }) => [documentIdSha256, contentSha256])];
  const hasRawDocumentEvidence = (value) => rawMarkers.some((marker) => JSON.stringify(value).includes(marker));
  const escapedCanary = { detail: receiptEvent.detail };
  assert.equal(JSON.stringify(escapedCanary).includes(receiptEvent.detail), false, "old check misses escaped raw receipt");
  assert.equal(hasRawDocumentEvidence(escapedCanary), true);
  assert.equal(hasRawDocumentEvidence({ detail: JSON.parse(receiptEvent.detail) }), true);
  assert.equal(hasRawDocumentEvidence(terminal), false);
  for (const output of [await f.state(), snapshot, html])
    assert.equal(hasRawDocumentEvidence(output), false, "do not retain or render raw document receipt details");
  assert.ok(!JSON.stringify(await f.state()).includes(docs[0].contentSha256));
  assert.ok(!JSON.stringify(snapshot).includes(docs[0].documentIdSha256));

  const readCount = f.reads.filter((r) => r.path === "/v1/events/101").length;
  const replay = await f.trigger(body);
  assert.equal(replay.taskId, taskId);
  f.set(30000); await f.tick();
  await f.close(); f.open();
  f.set(60000); await f.tick();
  assert.equal(f.reads.filter((r) => r.path === "/v1/events/101").length, readCount, "verified terminal stops further event reads");
  assert.deepEqual(find(await f.state(), taskId), saved, "terminal proof and revision are immutable");
  assert.equal(f.posted.length, 1);
  const rejected = { status: 409, code: "STATE_CONFLICT", message: "只读报告已核验，不可重派或撤回。" };
  for (const action of ["retry", "cancel"]) {
    await assert.rejects(() => f.action(taskId, action, { expectedRevision: saved.revision, requestId: randomUUID() }), rejected);
    await assert.rejects(() => f.action(taskId, action, { expectedRevision: saved.revision - 1, requestId: randomUUID() }),
      { status: 409, code: "STATE_CONFLICT", message: "任务已更新，请刷新后重试。" });
  }
  const unrelatedError = () => Promise.reject(new TypeError("合成无关错误"));
  await assert.rejects(unrelatedError);
  await assert.rejects(() => assert.rejects(unrelatedError, rejected), { name: "AssertionError" });
  assert.deepEqual(find(await f.state(), taskId), saved);
});

test("ordinary run states, wrong routing or invalid structured receipt never become completion", async (t) => {
  const f = await fixture(t);
  const { taskId } = await f.trigger(), event = f.posted[0];
  const valid = receipt(event), detail = JSON.parse(valid.detail);
  const invalidDetails = [
    JSON.stringify({ ...detail, eventId: "other" }),
    JSON.stringify({ ...detail, taskId: randomUUID() }),
    JSON.stringify({ ...detail, schemaVersion: 2 }),
    JSON.stringify({ ...detail, extra: true }),
    JSON.stringify({ ...detail, conclusion: "up-to-date" }),
    JSON.stringify({ ...detail, documents: [] }),
    JSON.stringify({ ...detail, documents: [docs[1], docs[0]] }),
    JSON.stringify({ ...detail, documents: [docs[0], docs[0]] }),
    JSON.stringify({ ...detail, documents: [{ ...docs[0], contentSha256: "A".repeat(64) }] }),
    JSON.stringify({ ...detail, documents: [{ ...docs[0], outdated: "true" }] }),
    JSON.stringify({ ...detail, documents: [{ ...docs[0], path: "fixture.md" }] }),
    JSON.stringify({ ...detail, documents: Array.from({ length: 45 }, (_, i) => ({
      documentIdSha256: i.toString(16).padStart(64, "0"), contentSha256: "a".repeat(64), outdated: true,
    })) }),
    JSON.stringify(detail, null, 2),
    "unstructured text",
  ];
  const invalidOutcomes = [
    outcome(101),
    outcome(101, [run([valid], "nothing")]),
    outcome(101, [run([valid], "claimed")]),
    outcome(101, [run(null)]),
    outcome(101, [run([valid]), run([], "done", 302)]),
    outcome(102, [run([valid])]),
    { ...outcome(101, [run([valid])]), routed: ["other"] },
    { ...outcome(101, [run([valid])]), paused: [expectedRule] },
    outcome(101, [{ ...run([valid]), rule: "other" }]),
    outcome(101, [{ ...run([valid]), error: "未结束" }]),
    outcome(101, [{ ...run([valid]), finishedAt: "not-a-date" }]),
    outcome(101, [run([{ ...valid, id: "other" }])]),
    outcome(101, [run([{ ...valid, subject: randomUUID() }])]),
    outcome(101, [run([{ ...valid, type: "other" }])]),
    outcome(101, [run([valid, valid])]),
    ...invalidDetails.map((detailText) => outcome(101, [run([{ ...valid, detail: detailText }])])),
  ];
  for (const [i, value] of invalidOutcomes.entries()) {
    keepPlainHealth(f, () => value);
    f.set(i * 10000); await f.tick();
    const saved = find(await f.state(), taskId);
    assert.equal(saved.status.status, "pending", "invalid case " + i);
    assert.equal(saved.engineDispatch.terminal, undefined);
    assert.equal(reportFor(await f.snapshot(), taskId).receipt, undefined);
  }
  // A valid all-current document set verifies up-to-date without inventing a change.
  const current = [{ ...docs[1], outdated: false }];
  keepPlainHealth(f, () => outcome(101, [run([receipt(event, current)])]));
  f.set(invalidOutcomes.length * 10000); await f.tick();
  const saved = find(await f.state(), taskId);
  assert.equal(saved.status.status, "completed");
  assert.equal(saved.engineDispatch.terminal.conclusion, "up-to-date");
  assert.equal(saved.engineDispatch.terminal.outdatedCount, 0);
  assert.equal(f.posted.length, 1);
});

test("old v1 and already unknown receipts do not become terminal or release capacity", async (t) => {
  const f = await fixture(t, { observer: false });
  const v1 = (await f.trigger()).taskId, old = find(await f.state(), v1).engineDispatch;
  assert.equal(old.schemaVersion, 1);
  await f.close(); f.open();
  f.control.post = (_event, n) => ({ ...ack(100 + n), routed: ["other-rule"] });
  const unknown = (await f.trigger()).taskId;
  let saved = find(await f.state(), unknown);
  assert.equal(saved.engineDispatch.mappingStatus, "unknown");
  assert.equal(saved.engineDispatch.sourceSeq, 102);
  const body = { expectedRevision: saved.revision, outcome: "no-changes", note: "仅记录人工事实", requestId: randomUUID() };
  await f.reconcile(unknown, body);
  keepPlainHealth(f, (seq) => outcome(seq, [run([receipt(f.posted[seq - 101])])]));
  await f.tick();
  assert.deepEqual(find(await f.state(), v1).engineDispatch, old);
  saved = find(await f.state(), unknown);
  assert.equal(saved.engineDispatch.mappingStatus, "unknown");
  assert.equal(saved.status.status, "failed");
  assert.equal(saved.reconciliation.status, "resolved");
  assert.equal(saved.engineDispatch.terminal, undefined);
  assert.equal(reportFor(await f.snapshot(), unknown).receipt, undefined);
  assert.equal(f.posted.length, 2);
  assert.ok(!f.reads.some((r) => r.path === "/v1/events/101"));
});

test("one verified report releases one of fifty active slots while retaining history", { timeout: 60000 }, async (t) => {
  const f = await fixture(t);
  const first = (await f.trigger()).taskId;
  for (let i = 1; i < 50; i++) await f.trigger();
  await assert.rejects(f.trigger, expectBackpressure);
  assert.equal(f.posted.length, 50);
  keepPlainHealth(f, (seq) => outcome(seq, [run(seq === 101 ? [receipt(f.posted[0])] : [], "done", seq + 1000)]));
  await f.tick();
  const state = await f.state();
  assert.equal(find(state, first).engineDispatch.mappingStatus, "completed");
  assert.equal(state.tasks.length, 50);
  assert.equal(state.tasks.filter((e) => e.engineDispatch.mappingStatus !== "completed").length, 49);
  const responses = await Promise.allSettled([f.trigger(), f.trigger()]);
  assert.equal(responses.filter((r) => r.status === "fulfilled").length, 1);
  assert.ok(expectBackpressure(responses.find((r) => r.status === "rejected").reason));
  const final = await f.state();
  assert.equal(final.tasks.length, 51);
  assert.equal(final.tasks.filter((e) => e.engineDispatch.mappingStatus !== "completed").length, 50);
  assert.equal(f.posted.length, 51);
});

async function completeOne(f) {
  const id = (await f.trigger()).taskId;
  keepPlainHealth(f, (seq) => outcome(seq, [run([receipt(f.posted[0])])]));
  await f.tick();
  const done = find(await f.state(), id);
  assert.equal(done.engineDispatch.mappingStatus, "completed");
  return done;
}

function historicCopy(template, index) {
  const row = structuredClone(template);
  const id = randomUUID(), dispatchId = randomUUID(), seq = 1000 + index, m = row.engineDispatch;
  row.task.id = id; row.status.taskId = id;
  m.taskId = id; m.dispatchId = dispatchId; m.eventId = "hub:" + project.id + ":" + dispatchId;
  m.sourceSeq = seq; m.lastAck.event = seq;
  m.terminal.receiptId = receiptId(m.eventId, id);
  m.terminal.sourceRunId = 10000 + index;
  if (m.observation) {
    m.observation.attempt.id = randomUUID();
    if (m.observation.result) m.observation.result.id = m.observation.attempt.id;
  }
  return row;
}

test("two thousand distinct stored mappings is a total history cap separate from fifty inflight", { timeout: 60000 }, async (t) => {
  const f = await fixture(t);
  const sample = await completeOne(f);
  await f.close();
  const seed = await f.state();
  // Only one real fixture completion is copied into distinct synthetic valid
  // stored history rows; this does not claim 1,999 external executions.
  seed.tasks = [sample, ...Array.from({ length: 1998 }, (_, n) => historicCopy(sample, n))];
  await writeFile(f.statePath, JSON.stringify(seed));
  f.open();
  const loaded = await f.snapshot();
  assert.equal(loaded.tasks.length, 1999, "real store validator loads the synthetic history");
  assert.equal((await f.state()).tasks.filter((r) => r.engineDispatch.mappingStatus !== "completed").length, 0);
  await f.trigger();
  const before = await f.state();
  assert.equal(before.tasks.length, 2000);
  assert.equal(before.tasks.filter((r) => r.engineDispatch.mappingStatus !== "completed").length, 1);
  await assert.rejects(f.trigger, expectBackpressure);
  assert.deepEqual(await f.state(), before);
  assert.equal(f.posted.length, 2);
});

test("invalid terminal records and conflicting completed source runs cannot validate as success", async (t) => {
  const f = await fixture(t);
  const first = await completeOne(f);
  await f.close();
  const stored = await f.state();
  const mutations = [
    (row) => { delete row.engineDispatch.terminal; },
    (row) => { row.engineDispatch.terminal.receiptId = "incorrect"; },
    (row) => { row.engineDispatch.terminal.evidenceSha256 = "invalid"; },
    (row) => { row.engineDispatch.terminal.outdatedCount = row.engineDispatch.terminal.checkedCount + 1; },
    (row) => { row.engineDispatch.terminal.conclusion = "up-to-date"; },
    (row) => { row.status.status = "pending"; },
    (row, state) => {
      const dup = historicCopy(row, 1);
      dup.engineDispatch.terminal.sourceRunId = row.engineDispatch.terminal.sourceRunId;
      state.tasks.push(dup);
    },
  ];
  for (const mutate of mutations) {
    const corrupted = structuredClone(stored);
    mutate(find(corrupted, first.task.id), corrupted);
    await writeFile(f.statePath, JSON.stringify(corrupted));
    f.open();
    try {
      await assert.rejects(f.snapshot, (e) => e.status === 503 && e.code === "STORE_INVALID");
    } finally { await f.close(); }
  }
  await writeFile(f.statePath, JSON.stringify(stored)); f.open();
  assert.equal(find(await f.snapshot(), first.task.id).status.status, "completed");
  assert.equal(f.posted.length, 1);
});

test("one source run cannot create two completed report receipts", async (t) => {
  const f = await fixture(t);
  const one = (await f.trigger()).taskId;
  keepPlainHealth(f, (seq) => outcome(seq, [run([receipt(f.posted[0])], "done", 778)]));
  await f.tick();
  const first = find(await f.state(), one);
  assert.equal(first.engineDispatch.mappingStatus, "completed");
  const two = (await f.trigger()).taskId;
  f.set(10000);
  keepPlainHealth(f, (seq) => outcome(seq, [run([receipt(f.posted[1])], "done", 778)]));
  await f.tick();
  const stored = await f.state();
  assert.equal(stored.tasks.filter((r) => r.engineDispatch.mappingStatus === "completed").length, 1);
  assert.equal(find(stored, two).status.status, "pending");
  assert.deepEqual(find(stored, one), first);
  assert.equal(f.posted.length, 2);
});

test("coalesced native events sharing the same run and receipt only complete the matching task", { timeout: 60000 }, async (t) => {
  const f = await fixture(t);
  const oneBody = request(), twoBody = request();
  const one = (await f.trigger(oneBody)).taskId, two = (await f.trigger(twoBody)).taskId;
  // A coalesced native run can appear in both event outcomes, with the very same Result.events receipt.
  const nativeRun = run([receipt(f.posted[0])], "done", 778);
  keepPlainHealth(f, (seq) => outcome(seq, [nativeRun]));
  await f.tick();
  const first = find(await f.state(), one);
  assert.equal(first.engineDispatch.mappingStatus, "completed");
  assert.equal(first.engineDispatch.terminal.receiptId, nativeRun.events[0].id);
  const assertOnlyOneComplete = async () => {
    const state = await f.state(), second = find(state, two);
    assert.deepEqual(find(state, one), first);
    assert.equal(second.status.status, "pending");
    assert.equal(second.engineDispatch.mappingStatus, "received");
    assert.equal(second.engineDispatch.terminal, undefined);
    assert.equal(reportFor(await f.snapshot(), two).receipt, undefined);
    assert.equal(state.tasks.filter((r) => r.engineDispatch.mappingStatus === "completed").length, 1);
  };
  await assertOnlyOneComplete();
  for (const [body, taskId] of [[oneBody, one], [twoBody, two]])
    assert.equal((await f.trigger(body)).taskId, taskId);
  f.set(10000); await f.tick();
  await assertOnlyOneComplete();
  assert.equal(f.reads.filter((r) => r.path === "/v1/events/101").length, 1);
  assert.equal(f.reads.filter((r) => r.path === "/v1/events/102").length, 2);
  assert.equal(f.posted.length, 2);
  // Retain the unresolved second task's slot until trustworthy matching evidence; it cannot be released by another receipt.
  for (let i = 0; i < 49; i++) await f.trigger();
  assert.equal((await f.state()).tasks.filter((r) => r.engineDispatch.mappingStatus !== "completed").length, 50);
  await assert.rejects(f.trigger, expectBackpressure);
  assert.equal(f.posted.length, 51);
  await assertOnlyOneComplete();
});

test("report completion cannot be visible before the terminal transaction commits", async (t) => {
  const f = await fixture(t);
  const id = (await f.trigger()).taskId;
  let entering = false;
  const entered = deferred(), release = deferred();
  f.cleanup.push(release.resolve);
  keepPlainHealth(f, async (seq) => {
    entering = true; entered.resolve(); await release.promise;
    return outcome(seq, [run([receipt(f.posted[0])])]);
  });
  const pending = f.tick();
  await waitFor(() => entering); await entered.promise;
  const prior = find(await f.state(), id);
  assert.equal(prior.status.status, "pending");
  const backup = f.statePath + ".qa-backup";
  await rename(f.statePath, backup); await mkdir(f.statePath);
  try { release.resolve(); await Promise.allSettled([pending]); }
  finally { await rmdir(f.statePath); await rename(backup, f.statePath); }
  const notCommitted = find(await f.state(), id);
  assert.equal(notCommitted.status.status, "pending");
  assert.equal(notCommitted.engineDispatch.terminal, undefined);
  await f.close(); f.open();
  f.set(10000);
  keepPlainHealth(f, (seq) => outcome(seq, [run([receipt(f.posted[0])])]));
  await f.tick();
  const persisted = find(await f.state(), id);
  assert.equal(persisted.status.status, "completed");
  assert.equal(persisted.engineDispatch.terminal.receiptId, receipt(f.posted[0]).id);
  assert.equal(f.posted.length, 1);
});

test("a delayed observation cannot finalize after a newer reservation has superseded it", async (t) => {
  const f = await fixture(t, { shared: true });
  const id = (await f.trigger()).taskId;
  const entered = deferred(), release = deferred();
  f.cleanup.push(release.resolve);
  let waiting = false;
  keepPlainHealth(f, async (seq) => {
    waiting = true; entered.resolve(); await release.promise;
    return outcome(seq, [run([receipt(f.posted[0])])]);
  });
  const old = f.tick();
  await waitFor(() => waiting); await entered.promise;
  const peer = f.peer();
  f.set(10000);
  keepPlainHealth(f, (seq) => outcome(seq));
  await peer.reportObservation.tick();
  release.resolve(); await old;
  const after = find(await f.state(), id);
  assert.equal(after.status.status, "pending");
  assert.equal(after.engineDispatch.terminal, undefined);
  f.set(20000);
  keepPlainHealth(f, (seq) => outcome(seq, [run([receipt(f.posted[0])])]));
  await peer.reportObservation.tick();
  assert.equal(find(await f.state(), id).status.status, "completed");
  assert.equal(f.posted.length, 1);
});
