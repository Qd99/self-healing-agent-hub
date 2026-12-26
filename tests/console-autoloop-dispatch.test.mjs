// Safety regression: one durable doc report owner, not two dispatchers.
// Exercise production management HTTP and persisted JSON; only Autoloop source POST is injected.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, rename, rm, rmdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createConsoleServer } from "../apps/healing-hub/src/console-server.mjs";
import { taskTypes } from "../packages/contract/src/console-p1.mjs";

const project = { id: "dispatch-fixture", repo: "owner/dispatch", defaultBranch: "main" };
const expectedRule = "文档报告";
const sourceId = "fixture-source";
const report = { engine: "autoloop", action: "report", priority: "low" };
const legacy = { engine: "fast", action: "auto-commit", priority: "low" };
const ordinaryTypes = Object.keys(taskTypes).filter((type) => type !== "doc-outdated");
const workerRoutes = {
  "lint-error": ["fast", "create-pr"], "format-error": ["fast", "auto-commit"],
  "type-error": ["fast", "auto-commit"], "unit-test-failure": ["complex", "auto-commit"],
  "e2e-test-failure": ["complex", "auto-commit"], "architecture-violation": ["complex", "create-issue"],
  "security-issue": ["complex", "create-issue"], "ci-failure": ["fast", "retry"],
  "dependency-issue": ["complex", "create-pr"], "performance-regression": ["complex", "create-issue"],
};
const rule = (type, processor) => ({
  id: "rule-" + (type ?? "generic"), name: type ?? "generic", enabled: true,
  match: type === undefined ? {} : { taskType: type }, processor,
});
const rules = (extra = [rule("doc-outdated", report)]) => ({
  version: "1", rules: [
    ...extra,
    ...ordinaryTypes.map((type) => rule(type, { engine: workerRoutes[type][0], action: workerRoutes[type][1], priority: "medium" })),
  ],
});
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const request = (overrides = {}) => ({
  type: "doc-outdated", title: "检查过期文档", description: "只读报告，不改文件",
  priority: "low", requestId: randomUUID(), ...overrides,
});
const ack = (event = 34, fields = {}) => ({ event, duplicate: false, routed: [expectedRule], paused: [], ...fields });
const gate = () => { let resolve; const promise = new Promise((r) => { resolve = r; }); return { promise, resolve }; };
const find = (value, id) => value.tasks.find((entry) => entry.task.id === id);
const requireCreated = (response) => {
  assert.equal(response.status, 201, JSON.stringify(response.body));
  assert.ok(uuid.test(response.body.taskId), "created task id");
  return response.body.taskId;
};

async function fixture(t, options = {}) {
  const rootDir = await mkdtemp(join(tmpdir(), "hub-autoloop-report-qa-"));
  const dataDir = join(rootDir, "data"), statePath = join(dataDir, "console-state.json");
  await mkdir(join(rootDir, "configs"));
  await mkdir(join(rootDir, "public"));
  const config = {
    project: { ...project, id: options.projectId ?? project.id },
    engines: { fast: { type: "pull-worker" }, complex: { type: "pull-worker" }, autoloop: { type: "report" } },
    safety: { maxFilesPerFix: 3, protectedPaths: ["deploy/"], requiredChecks: ["npm test"] },
    triggers: { manual: { enabled: true, requireAuth: true } },
  };
  const writeConfig = () => writeFile(join(rootDir, "configs/healing-config.json"), JSON.stringify(config));
  await writeConfig();
  await writeFile(join(rootDir, "configs/healing-rules.json"), JSON.stringify(rules(options.rules)));
  const consoleToken = randomUUID(), workerToken = randomUUID(), posted = [];
  const servers = new Set();
  const now = () => new Date("2026-12-27T00:00:00.000Z");
  let server, base, headers;
  const state = async () => JSON.parse(await readFile(statePath, "utf8"));
  const postEvent = async (event, opts) => {
    const observation = { event: structuredClone(event), signal: opts?.signal };
    posted.push(observation);
    return options.postEvent ? options.postEvent(observation, posted.length) : ack(posted.length);
  };
  async function call(path, body, worker = false) {
    const res = await fetch(base + "/api/healing" + path, {
      method: body === undefined ? "GET" : "POST",
      headers: {
        ...(worker ? { Authorization: "Bearer " + workerToken } : headers),
        ...(body === undefined ? {} : { "Content-Type": "application/json" }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      signal: AbortSignal.timeout(12000),
    });
    return { status: res.status, body: await res.json() };
  }
  async function open({ allowInvalid = false } = {}) {
    server = createConsoleServer({
      rootDir, dataDir, publicDir: join(rootDir, "public"),
      consoleToken, workerToken, clock: now, leaseMs: 60000,
      integrationsEnv: {},
      integrationsFetch: async () => { assert.fail("unapproved integration request"); },
      ...(options.configured === false ? {} : { autoloopReport: { sourceId, expectedRule, postEvent } }),
    });
    servers.add(server);
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    base = "http://127.0.0.1:" + server.address().port;
    const response = await fetch(base + "/api/healing/session", {
      method: "POST", headers: { Authorization: "Bearer " + consoleToken, Origin: base },
    });
    const session = await response.json();
    if (allowInvalid && response.status !== 200) return { status: response.status, body: session };
    assert.equal(response.status, 200);
    headers = {
      Cookie: response.headers.get("set-cookie").split(";")[0],
      Origin: base, "X-Heal-CSRF": session.snapshot.csrfToken,
    };
    return { status: response.status, body: session };
  }
  async function close() {
    if (!server) return;
    await server.shutdown();
    servers.delete(server);
    server = undefined;
  }
  t.after(async () => {
    options.release?.();
    try { await Promise.all([...servers].map((item) => item.shutdown().catch(() => {}))); }
    finally { await rm(rootDir, { recursive: true, force: true }); }
  });
  await open();
  return {
    rootDir, dataDir, statePath, posted, state, open, close, call,
    trigger: (body) => call("/trigger", body),
    snapshot: async () => {
      const r = await call("/snapshot");
      assert.equal(r.status, 200, JSON.stringify(r.body));
      return r.body;
    },
    claim: (engineId, workerId = "worker-fixture") => call("/worker/claim", { engineId, workerId }, true),
    async switchProject(id) { config.project.id = id; await writeConfig(); },
  };
}

test("all ten ordinary types remain owned by configured workers, even with the report adapter present", async (t) => {
  assert.equal(ordinaryTypes.length, 10);
  const h = await fixture(t);
  const ids = new Map();
  for (const type of ordinaryTypes) {
    const id = requireCreated(await h.trigger(request({ type, requestId: undefined })));
    ids.set(id, type);
  }
  const received = new Set();
  for (const engine of ["fast", "complex"]) {
    const count = ordinaryTypes.filter((type) => workerRoutes[type][0] === engine).length;
    for (let i = 0; i < count; i++) {
      const claim = await h.claim(engine, "worker-" + engine + "-" + i);
      assert.equal(claim.status, 200);
      const id = claim.body.task?.task.id;
      const type = ids.get(id);
      assert.ok(type && !received.has(id), "ordinary worker claims unique tasks");
      assert.equal(claim.body.context.rule.processor.action, workerRoutes[type][1]);
      received.add(id);
    }
  }
  assert.equal(received.size, 10);
  assert.equal(h.posted.length, 0);
});

for (const [name, options, input] of [
  ["old doc auto-commit rule", { rules: [rule("doc-outdated", legacy)] }, {}],
  ["no doc route", { rules: [] }, {}],
  ["generic report rule", { rules: [rule(undefined, report)] }, {}],
  ["adapter disabled", { configured: false }, {}],
  ["requestId missing", {}, { requestId: undefined }],
  ["report on non-doc", { rules: [rule("lint-error", report)] }, { type: "lint-error" }],
  ["wire event id would exceed source limit", { projectId: "p".repeat(180) }, {}],
]) {
  test("report preflight refuses " + name + " without durable dispatch or outbound call", async (t) => {
    const h = await fixture(t, options);
    const r = await h.trigger(request(input));
    assert.equal(r.status, 422, JSON.stringify(r.body));
    assert.equal(h.posted.length, 0);
    assert.ok(!(await h.state()).tasks.some((entry) => entry.engineDispatch), "no dispatch on rejection");
  });
}

test("persist intent before sending exactly once; no Worker claim or automatic retry, even during concurrent replay and restart", async (t) => {
  const entered = gate(), release = gate();
  let h, durable;
  h = await fixture(t, {
    release: () => release.resolve(),
    async postEvent(observation) {
      durable = await readFile(h.statePath, "utf8");
      entered.resolve(observation);
      await release.promise;
      return ack();
    },
  });
  const body = request();
  const first = h.trigger(body);
  const race = await Promise.race([entered.promise.then((observation) => ({ observation })), first.then((response) => ({ response }))]);
  assert.ok(race.observation, "valid report trigger must reach the real source boundary: " + JSON.stringify(race.response));
  const state = JSON.parse(durable);
  const entry = state.tasks.find((row) => row.task.type === "doc-outdated");
  const mapping = entry.engineDispatch;
  assert.ok(uuid.test(mapping.dispatchId));
  assert.equal(mapping.schemaVersion, 1);
  assert.equal(mapping.projectScope, JSON.stringify([project.id, project.repo]));
  assert.equal(mapping.projectId, project.id);
  assert.equal(mapping.taskId, entry.task.id);
  assert.ok(Number.isSafeInteger(mapping.attempt) && mapping.attempt >= 0);
  assert.equal(mapping.engine, "autoloop");
  assert.equal(mapping.action, "report");
  assert.equal(mapping.sourceId, sourceId);
  assert.equal(mapping.expectedRule, expectedRule);
  assert.equal(mapping.generation, 1);
  assert.equal(mapping.engineInstanceId, null);
  for (const key of ["sourceSeq", "lastAck", "cursor"]) assert.equal(mapping[key], null);
  assert.equal(mapping.mappingStatus, "intent");
  assert.ok(Number.isFinite(Date.parse(mapping.createdAt)));
  assert.equal(mapping.eventId, "hub:" + project.id + ":" + mapping.dispatchId);
  const { event, signal } = race.observation;
  assert.deepEqual(event, {
    id: mapping.eventId, type: "doc-outdated", subject: entry.task.id,
    summary: body.title, detail: body.description,
  });
  assert.ok(signal instanceof AbortSignal);
  const concurrent = h.trigger(body);
  const beforeAck = await h.snapshot();
  assert.ok(find(beforeAck, entry.task.id), "snapshot remains readable while external ACK awaits");
  const normalId = requireCreated(await h.trigger(request({ type: "lint-error" })));
  const workerClaim = await h.claim("fast");
  assert.equal(workerClaim.status, 200);
  assert.equal(workerClaim.body.task?.task.id, normalId);
  for (const engine of ["complex", "autoloop"]) {
    const attempt = await h.claim(engine, "worker-other");
    assert.ok(attempt.status >= 400 || !attempt.body.task, "Worker must not claim report");
  }
  release.resolve();
  const id = requireCreated(await first);
  assert.equal(id, entry.task.id);
  assert.equal(requireCreated(await concurrent), id);
  assert.equal(h.posted.length, 1);
  const stored = find(await h.state(), id);
  assert.equal(stored.engineDispatch.sourceSeq, 34);
  assert.equal(stored.engineDispatch.dispatchId, mapping.dispatchId);
  assert.equal(stored.status.status, "pending", "source acceptance is not execution completion");
  assert.notEqual(stored.result?.success, true);
  for (const action of ["cancel", "retry"]) {
    const row = find(await h.snapshot(), id);
    const blocked = await h.call("/tasks/" + id + "/" + action, { expectedRevision: row.revision, requestId: randomUUID() });
    assert.equal(blocked.status, 409, JSON.stringify(blocked.body));
  }
  await h.close(); await h.open();
  assert.equal(requireCreated(await h.trigger(body)), id);
  assert.equal(h.posted.length, 1);
  assert.equal((await h.trigger({ ...body, title: "different content" })).status, 409);
  // Simulate a crash between committed intent and acknowledgement using the
  // real captured on-disk bytes, rather than a product-only crash hook.
  await h.close(); await writeFile(h.statePath, durable); await h.open();
  const crashReplay = await h.trigger(body);
  assert.ok(crashReplay.status === 201 || crashReplay.status === 409, JSON.stringify(crashReplay.body));
  if (crashReplay.status === 201) assert.equal(crashReplay.body.taskId, id);
  assert.equal(h.posted.length, 1, "a recovered durable intent must not issue a second POST");
  const recovered = find(await h.state(), id);
  assert.equal(recovered.reconciliation?.status, "required");
  assert.notEqual(recovered.result?.success, true);
});

test("transport rejection/unknown ACKs are durable and never retried or treated as successful", async (t) => {
  const outcomes = [
    ["network", () => { throw new Error("synthetic-network-error"); }],
    ["timeout", () => { throw new DOMException("synthetic-timeout", "AbortError"); }],
    ["invalid seq", () => ack(0)],
    ["unsafe seq", () => ack(Number.MAX_SAFE_INTEGER + 1)],
    ["bad duplicate", () => ack(17, { duplicate: "false" })],
    ["unrouted", () => ack(18, { routed: [] })],
    ["other rule", () => ack(19, { routed: ["unexpected-rule"] })],
    ["multiple rules", () => ack(20, { routed: [expectedRule, "other-rule"] })],
    ["malformed body", () => ({ arbitrary: "untrusted-body-marker" })],
  ];
  for (const [name, outcome] of outcomes) {
    const h = await fixture(t, { postEvent: outcome });
    const body = request({ title: "故障 " + name });
    const response = await h.trigger(body);
    const rows = (await h.state()).tasks.filter((entry) => entry.title === body.title);
    assert.equal(rows.length, 1, name + ": intent must be durable, response " + JSON.stringify(response.body));
    const entry = rows[0], id = entry.task.id;
    assert.ok(entry.engineDispatch, name);
    assert.equal(entry.reconciliation?.status, "required", name);
    assert.notEqual(entry.result?.success, true, name);
    assert.notEqual(entry.status.status, "completed", name);
    assert.ok(!JSON.stringify(entry).includes("untrusted-body-marker"), "do not persist arbitrary upstream payload");
    assert.equal(h.posted.length, 1, name);
    const publicEntry = find(await h.snapshot(), id);
    assert.equal(publicEntry.reconciliation?.status, "required", "administrator can see unknown outcome");
    const blocked = await h.call("/tasks/" + id + "/retry", { expectedRevision: publicEntry.revision, requestId: randomUUID() });
    assert.equal(blocked.status, 409, name);
    await h.close(); await h.open();
    const replay = await h.trigger(body);
    assert.ok(replay.status === 201 || replay.status === 409, name);
    if (replay.status === 201) assert.equal(replay.body.taskId, id, name);
    assert.equal(h.posted.length, 1, name + ": recovery must not resend");
    assert.equal(find(await h.state(), id).reconciliation?.status, "required", name);
    await h.close();
  }
});

test("same source sequence cannot be bound twice, and replay from another project cannot recover another task", async (t) => {
  const h = await fixture(t, { postEvent: (_observation, i) => ack(42, { duplicate: i > 1 }) });
  const first = request(), second = request();
  const a = requireCreated(await h.trigger(first));
  const r = await h.trigger(second);
  const entries = (await h.state()).tasks;
  const b = entries.find((row) => row.task.type === "doc-outdated" && row.task.id !== a);
  assert.ok(b?.engineDispatch, JSON.stringify(r.body));
  assert.equal(find({ tasks: entries }, a).engineDispatch.sourceSeq, 42);
  assert.notEqual(b.engineDispatch.sourceSeq, 42, "same source/event sequence cannot bind twice");
  assert.equal(b.reconciliation?.status, "required");
  assert.equal(h.posted.length, 2);
  await h.close(); await h.switchProject("other-project"); await h.open();
  const replay = await h.trigger(first);
  assert.notEqual(replay.body.taskId, a, "foreign project request replay must not return prior scoped task");
  if (replay.status === 201) {
    const c = find(await h.state(), replay.body.taskId);
    assert.equal(c.engineDispatch.projectScope, JSON.stringify(["other-project", project.repo]));
    assert.notEqual(c.engineDispatch.dispatchId, find(await h.state(), a).engineDispatch.dispatchId);
  } else assert.ok(replay.status >= 400 && replay.status < 500);
  const foreignCancel = await h.call("/tasks/" + a + "/cancel", {
    expectedRevision: find(await h.state(), a).revision, requestId: randomUUID(),
  });
  assert.ok(foreignCancel.status >= 400 && foreignCancel.status < 500);
});

test("a state write failure before intent creation cannot send report", async (t) => {
  const h = await fixture(t);
  // This is the private temporary fixture's file, not a product worktree/store.
  const saved = h.statePath + ".qa-backup";
  await rename(h.statePath, saved);
  await mkdir(h.statePath);
  try {
    const response = await h.trigger(request());
    assert.equal(response.status, 503, JSON.stringify(response.body));
    assert.equal(response.body.error?.code, "STORE_WRITE_ERROR");
    assert.equal(h.posted.length, 0);
  } finally {
    await rmdir(h.statePath);
    await rename(saved, h.statePath);
  }
});

test("50 unverified source receipts are a hard capacity; the 51st cannot send", { timeout: 60000 }, async (t) => {
  const h = await fixture(t);
  for (let i = 0; i < 49; i++) requireCreated(await h.trigger(request({ title: "报告 " + i })));
  const responses = await Promise.all([h.trigger(request({ title: "最后甲" })), h.trigger(request({ title: "最后乙" }))]);
  assert.equal(responses.filter((r) => r.status === 201).length, 1);
  assert.equal(h.posted.length, 50);
  assert.equal((await h.state()).tasks.filter((entry) => entry.engineDispatch).length, 50);
  const oneMore = await h.trigger(request({ title: "超额" }));
  assert.ok(oneMore.status >= 400, JSON.stringify(oneMore.body));
  assert.equal(h.posted.length, 50, "capacity cannot discard unresolved records and send again");
});

test("legacy pending doc and already leased work do not become report or new Worker claims; late true receipt remains recorded", async (t) => {
  const h = await fixture(t);
  // Make real, validated Worker records through HTTP; then adapt only their
  // type/routing to the exact old persisted doc rule to simulate an upgrade.
  const active = requireCreated(await h.trigger(request({ type: "lint-error", title: "原已领取文档" })));
  const lease = await h.claim("fast", "old-worker");
  assert.equal(lease.body.task.task.id, active);
  const pending = requireCreated(await h.trigger(request({ type: "lint-error", title: "原排队文档" })));
  await h.close();
  const old = await h.state();
  for (const id of [active, pending]) {
    const row = find(old, id);
    row.task.type = "doc-outdated";
    row.routingRule = rule("doc-outdated", legacy);
  }
  await writeFile(h.statePath, JSON.stringify(old));
  await h.open();
  const migrated = find(await h.state(), active);
  assert.equal(migrated.status.status, "failed", "old live lease must not coexist with new owner");
  assert.equal(migrated.reconciliation?.status, "required");
  assert.equal(migrated.terminalLease?.id, lease.body.lease.id);
  assert.equal(migrated.lease, undefined);
  assert.equal(migrated.cancellationRequested, false, "do not fabricate cancellation acknowledgement");
  assert.ok(!find(await h.state(), pending).engineDispatch);
  const newClaim = await h.claim("fast", "new-worker");
  assert.equal(newClaim.status, 200);
  assert.equal(newClaim.body.task, null, "old pending doc must be quarantined from Worker");
  const late = await h.call("/worker/tasks/" + active + "/complete", {
    leaseId: lease.body.lease.id,
    result: { success: false, action: "failed", logs: ["late-fixture-evidence"], evidence: {},
      error: { code: "LATE", message: "真实旧结果", retriable: false } },
  }, true);
  assert.equal(late.status, 200, JSON.stringify(late.body));
  const retained = find(await h.state(), active);
  assert.equal(retained.status.status, "failed");
  assert.equal(retained.reconciliation?.status, "required");
  assert.ok(retained.receipts?.some((receipt) => receipt.result?.logs?.includes("late-fixture-evidence")));
  assert.equal(h.posted.length, 0);
});


test("legacy doc approval and rejected resubmit cannot grant a fresh Worker execution", async (t) => {
  const h = await fixture(t);
  const ids = [];
  for (const rejected of [false, true]) {
    const id = requireCreated(await h.trigger(request({ type: "lint-error", title: rejected ? "原拒绝方案" : "原待审批方案" })));
    const claim = await h.claim("fast", "prior-worker-" + rejected);
    assert.equal(claim.body.task.task.id, id);
    const proposal = await h.call("/worker/tasks/" + id + "/proposal", {
      leaseId: claim.body.lease.id, summary: "旧文档候选",
      diff: [{ path: "docs/guide.md", additions: 1, deletions: 0, lines: [{ type: "add", content: "note" }] }],
      evidence: { testsRun: ["npm test"], checksPass: ["npm test"], checksFail: [] },
    }, true);
    assert.equal(proposal.status, 200, JSON.stringify(proposal.body));
    if (rejected) {
      const row = find(await h.snapshot(), id);
      const denial = await h.call("/approvals/" + id + "/decision", {
        decision: "reject", nodeId: "code-review", round: row.approvalFlow.round,
        expectedRevision: row.revision, comment: "拒绝旧文档修改",
      });
      assert.equal(denial.status, 200, JSON.stringify(denial.body));
    }
    ids.push({ id, rejected });
  }
  await h.close();
  const old = await h.state();
  for (const { id } of ids) {
    const row = find(old, id);
    row.task.type = "doc-outdated";
    row.routingRule = rule("doc-outdated", legacy);
  }
  await writeFile(h.statePath, JSON.stringify(old));
  await h.open();
  for (const { id, rejected } of ids) {
    const row = find(await h.snapshot(), id);
    const response = await h.call("/approvals/" + id + "/decision", {
      decision: rejected ? "resubmit" : "approve", nodeId: "code-review",
      round: row.approvalFlow.round, expectedRevision: row.revision,
      comment: "旧方案不能授权执行",
    });
    assert.ok(response.status >= 400 && response.status < 500, "old doc approval must be closed");
    assert.notEqual(find(await h.state(), id).reviewState, "approved");
  }
  const claim = await h.claim("fast", "new-worker");
  assert.equal(claim.body.task, null);
  assert.equal(h.posted.length, 0);
});

test("stored dispatch identity and version corruption fail closed before any new external call", async (t) => {
  const h = await fixture(t);
  const id = requireCreated(await h.trigger(request()));
  await h.close();
  const valid = await h.state();
  for (const [field, value] of [
    ["schemaVersion", 2], ["taskId", randomUUID()],
    ["projectScope", JSON.stringify(["other", project.repo])],
    ["attempt", find(valid, id).engineDispatch.attempt + 1],
    ["generation", 0], ["sourceSeq", -1],
  ]) {
    const broken = structuredClone(valid);
    find(broken, id).engineDispatch[field] = value;
    await writeFile(h.statePath, JSON.stringify(broken));
    const reply = await h.open({ allowInvalid: true });
    assert.equal(reply.status, 503, "invalid mapping " + field + " must stop loading");
    assert.equal(reply.body.error?.code, "STORE_INVALID", field);
    assert.equal(h.posted.length, 1);
    await h.close();
  }
  await writeFile(h.statePath, JSON.stringify(valid));
  await h.open();
  assert.equal(find(await h.state(), id).engineDispatch.sourceSeq, 1);
  assert.equal(h.posted.length, 1);
});

test("legacy pending doc visibly explains that it cannot be claimed without changing the queued facts", async (t) => {
  const h = await fixture(t);
  const legacyId = requireCreated(await h.trigger(request({ type: "lint-error", title: "原排队文档" })));
  const ordinaryId = requireCreated(await h.trigger(request({ type: "unit-test-failure", title: "普通等待执行任务" })));
  const before = await h.snapshot();
  const ordinaryMessage = find(before, ordinaryId).status.message;
  await h.close();
  const old = await h.state();
  const legacyEntry = find(old, legacyId);
  legacyEntry.task.type = "doc-outdated";
  legacyEntry.routingRule = rule("doc-outdated", legacy);
  const originalPhase = legacyEntry.executionPhase;
  await writeFile(h.statePath, JSON.stringify(old));
  await h.open();

  const first = await h.snapshot();
  const firstState = await h.state();
  const second = await h.snapshot();
  const secondState = await h.state();
  const row = find(second, legacyId);
  assert.equal(row.status.status, "pending");
  assert.equal(find(secondState, legacyId).executionPhase, originalPhase);
  assert.equal(find(secondState, legacyId).engineDispatch, undefined);
  assert.equal(find(secondState, legacyId).cancellationRequested, false);
  assert.equal(find(secondState, legacyId).reconciliation, undefined);
  assert.equal(find(second, ordinaryId).status.message, ordinaryMessage);
  assert.equal(second.revision, first.revision, "snapshot refresh must not repeatedly write revision");
  assert.equal(secondState.revision, firstState.revision);
  assert.equal(find(secondState, legacyId).revision, find(firstState, legacyId).revision);
  const forbidden = await h.claim("fast", "new-worker");
  assert.equal(forbidden.status, 200);
  assert.equal(forbidden.body.task, null, "old queued doc is never returned to the Worker");
  assert.equal(h.posted.length, 0);

  assert.doesNotMatch(row.status.message, /等待.*执行器.*领取/, "the visible snapshot must not imply a Worker can claim an old doc");
  assert.match(row.status.message, /旧|历史|停用|不再|人工/, "explain the legacy blocked state to the user");
});

function reconcileBody(row, note = "合成管理员记录核对结果") {
  return { expectedRevision: row.revision, outcome: "no-changes", note, requestId: randomUUID() };
}

test("report reconciliation preserves the manual record without promising retry, including legacy successful request replay", async (t) => {
  const h = await fixture(t, { postEvent: () => { throw new Error("synthetic unknown outcome"); } });
  const id = requireCreated(await h.trigger(request()));
  const body = reconcileBody(find(await h.snapshot(), id));
  const same = await h.call("/tasks/" + id + "/reconcile", body);
  assert.equal(same.status, 200);
  const saved = find(await h.state(), id);
  assert.equal(saved.reconciliation.status, "resolved");
  assert.equal(saved.engineDispatch.mappingStatus, "unknown");
  assert.equal(saved.result, undefined);
  const blocked = await h.call("/tasks/" + id + "/retry", { expectedRevision: saved.revision, requestId: randomUUID() });
  assert.equal(blocked.status, 409);
  assert.equal(h.posted.length, 1);

  // A report reconciliation request stored by the old implementation lacks a
  // scope replay key and cached the generic Worker retry message.
  await h.close();
  const disk = await h.state();
  const cached = disk.requests.find((item) => item.id === body.requestId && item.command === "reconcile:" + id);
  assert.ok(cached);
  delete cached.replayKey;
  cached.result.message = "核对结论已保存，可按实际情况重新尝试。";
  await writeFile(h.statePath, JSON.stringify(disk));
  await h.open();
  const beforeReplay = await h.state();
  const replay = await h.call("/tasks/" + id + "/reconcile", body);
  assert.equal(replay.status, 200, "same-scope legacy replay remains idempotent");
  assert.equal(replay.body.taskId, id);
  const afterReplay = await h.state();
  assert.equal(afterReplay.revision, beforeReplay.revision);
  assert.deepEqual(find(afterReplay, id), find(beforeReplay, id), "replay must not append a new reconciliation record");
  assert.equal(h.posted.length, 1);
  for (const response of [same, replay]) {
    assert.doesNotMatch(response.body.message, /可按实际情况重新尝试|可以重新(?:派发|尝试|重试)/);
    assert.match(response.body.message, /(?:不(?:可|能|会|得|允许)|不得|禁止|不能|仍无|尚无).*(?:重派|重试|重新派发|重新尝试)/,
      "report reconciliation records facts, it does not permit re-dispatch");
  }
});

test("ordinary Worker reconciliation keeps its existing recorded-result feedback", async (t) => {
  const h = await fixture(t);
  const id = requireCreated(await h.trigger(request({ type: "lint-error", title: "普通Worker部分失败" })));
  const claim = await h.claim("fast");
  assert.equal(claim.body.task.task.id, id);
  const receipt = await h.call("/worker/tasks/" + id + "/complete", {
    leaseId: claim.body.lease.id,
    result: { success: false, action: "failed", logs: ["synthetic partial work"], evidence: {},
      changes: { files: ["src/example.js"] }, error: { code: "PARTIAL", message: "合成部分变更", retriable: false } },
  }, true);
  assert.equal(receipt.status, 200, JSON.stringify(receipt.body.error));
  const row = find(await h.snapshot(), id);
  assert.equal(row.reconciliation.status, "required");
  const response = await h.call("/tasks/" + id + "/reconcile", {
    ...reconcileBody(row), outcome: "changes-recorded",
  });
  assert.equal(response.status, 200, JSON.stringify(response.body.error));
  assert.equal(response.body.message, "核对结论已保存，可按实际情况重新尝试。");
  assert.equal(find(await h.state(), id).reconciliation.status, "resolved");
  assert.equal(h.posted.length, 0);
});

test("foreign project cannot reconcile a report or replay an old unscoped successful reconciliation request", async (t) => {
  const h = await fixture(t, { postEvent: () => { throw new Error("synthetic ACK unavailable"); } });
  const first = requireCreated(await h.trigger(request({ title: "项目A已核对报告" })));
  const pending = requireCreated(await h.trigger(request({ title: "项目A待核对报告" })));
  const oldBody = reconcileBody(find(await h.snapshot(), first));
  const valid = await h.call("/tasks/" + first + "/reconcile", oldBody);
  assert.equal(valid.status, 200);
  assert.equal(find(await h.state(), first).reconciliation.status, "resolved");

  await h.close();
  const disk = await h.state();
  const oldRequest = disk.requests.find((item) => item.id === oldBody.requestId && item.command === "reconcile:" + first);
  assert.ok(oldRequest);
  delete oldRequest.replayKey; // compatible persisted request from before the scope guard
  await writeFile(h.statePath, JSON.stringify(disk));
  await h.switchProject("project-b");
  await h.open();
  const active = await h.snapshot();
  assert.equal(active.project.id, "project-b");
  assert.equal(active.project.repo, project.repo);
  const before = await h.state();

  const replay = await h.call("/tasks/" + first + "/reconcile", oldBody);
  const mutation = await h.call("/tasks/" + pending + "/reconcile", reconcileBody(find(before, pending)));
  const after = await h.state();
  assert.equal(h.posted.length, 2);

  const own = requireCreated(await h.trigger(request({ title: "项目B自身报告" })));
  const control = await h.call("/tasks/" + own + "/reconcile", reconcileBody(find(await h.snapshot(), own)));
  assert.equal(control.status, 200, "same-project B administrator can record its own result");
  assert.equal(find(await h.state(), own).engineDispatch.projectScope, JSON.stringify(["project-b", project.repo]));
  assert.equal(h.posted.length, 3);

  assert.deepEqual([replay.status, mutation.status], [409, 409], "both foreign replay and new request must reject");
  for (const response of [replay, mutation]) {
    assert.ok(!JSON.stringify(response.body).includes(first) && !JSON.stringify(response.body).includes(pending),
      "denial must not return a foreign task ID");
  }
  assert.deepEqual(after, before, "foreign requests cannot change task, reconciliation, request history or revision");
});

test("an ACK write failure recovers only the abandoned intent in a healthy live service and never resends", async (t) => {
  const enteredA = gate(), enteredB = gate(), releaseA = gate(), releaseB = gate();
  const h = await fixture(t, {
    release() { releaseA.resolve(); releaseB.resolve(); },
    async postEvent(_observation, i) {
      if (i === 1) return ack(50);
      if (i === 2) { enteredA.resolve(); await releaseA.promise; return ack(51); }
      if (i === 3) { enteredB.resolve(); await releaseB.promise; return ack(52); }
      assert.fail("unexpected duplicate dispatch");
    },
  });
  const already = requireCreated(await h.trigger(request({ title: "已确认收件的报告" })));
  const aBody = request({ title: "ACK 写回故障" }), bBody = request({ title: "仍健康在途" });
  const aCall = h.trigger(aBody); await enteredA.promise;
  const bCall = h.trigger(bBody); await enteredB.promise;
  const before = await h.state();
  const a = before.tasks.find((row) => row.title === aBody.title);
  const b = before.tasks.find((row) => row.title === bBody.title);
  assert.equal(a.engineDispatch.mappingStatus, "intent");
  assert.equal(b.engineDispatch.mappingStatus, "intent");
  assert.equal(find(before, already).engineDispatch.sourceSeq, 50);

  const backup = h.statePath + ".qa-ack-backup";
  await rename(h.statePath, backup); await mkdir(h.statePath);
  let failed;
  try {
    releaseA.resolve();
    failed = await aCall;
    assert.equal(failed.status, 503);
    assert.equal(failed.body.error?.code, "STORE_WRITE_ERROR", "preserve the actual ACK write failure");
  } finally { await rmdir(h.statePath); await rename(backup, h.statePath); }

  await h.snapshot();
  const ordinary = requireCreated(await h.trigger(request({ type: "lint-error", title: "存储恢复后的正常任务" })));
  const recovered = await h.state();
  assert.ok(find(recovered, ordinary));
  const formerA = find(recovered, a.task.id);
  assert.equal(find(recovered, b.task.id).engineDispatch.mappingStatus, "intent", "don't retire another active sender");
  assert.deepEqual(find(recovered, already), find(before, already), "don't downgrade an acknowledged report");

  const retryBody = reconcileBody(formerA);
  const manual = await h.call("/tasks/" + a.task.id + "/reconcile", retryBody);
  const replay = await h.trigger(aBody);
  if (replay.status === 201) assert.equal(replay.body.taskId, a.task.id);
  releaseB.resolve();
  assert.equal(requireCreated(await bCall), b.task.id);
  const afterB = await h.state();
  assert.equal(find(afterB, b.task.id).engineDispatch.mappingStatus, "received");
  assert.equal(find(afterB, b.task.id).engineDispatch.sourceSeq, 52);
  assert.equal(h.posted.length, 3, "no second submission after ACK write failure");

  assert.equal(formerA.engineDispatch.mappingStatus, "unknown");
  assert.equal(formerA.status.status, "failed");
  assert.equal(formerA.reconciliation.status, "required");
  assert.equal(formerA.engineDispatch.sourceSeq, null, "failed ACK persistence must not fabricate a stored sequence");
  for (const key of ["dispatchId", "projectScope", "taskId", "sourceId", "attempt", "generation", "eventId"])
    assert.equal(formerA.engineDispatch[key], a.engineDispatch[key]);
  assert.equal(manual.status, 200);
  const row = find(await h.state(), a.task.id);
  const manualReplay = await h.call("/tasks/" + a.task.id + "/reconcile", retryBody);
  assert.equal(manualReplay.status, 200);
  assert.deepEqual(find(await h.state(), a.task.id), row, "manual replay does not append history");
  assert.equal((await h.call("/tasks/" + a.task.id + "/retry", { expectedRevision: row.revision, requestId: randomUUID() })).status, 409);
  assert.equal(h.posted.length, 3);
});

async function retiredLegacyDocs(h) {
  const ids = [], leases = [];
  for (let n = 0; n < 2; n++) {
    const id = requireCreated(await h.trigger(request({ type: "lint-error", title: "旧 Worker 文档 " + n })));
    const claim = await h.claim("fast", "prior-doc-worker-" + n);
    assert.equal(claim.body.task.task.id, id);
    ids.push(id); leases.push(claim.body.lease.id);
  }
  await h.close();
  const old = await h.state();
  for (const id of ids) {
    const row = find(old, id);
    row.task.type = "doc-outdated";
    row.routingRule = rule("doc-outdated", legacy);
  }
  await writeFile(h.statePath, JSON.stringify(old));
  await h.open();
  const retired = await h.state();
  for (let n = 0; n < ids.length; n++) {
    const row = find(retired, ids[n]);
    assert.equal(row.reconciliation.status, "required");
    assert.equal(row.status.status, "failed");
    assert.equal(row.terminalLease.id, leases[n]);
    assert.equal(row.interruption, "owner-handoff");
    assert.equal(row.lease, undefined);
    assert.equal(row.engineDispatch, undefined);
    assert.equal(row.projectScope, JSON.stringify([project.id, project.repo]));
  }
  return ids;
}

test("legacy retired doc reconciliation binds project before a new request or an old successful replay", async (t) => {
  const h = await fixture(t);
  const [first, pending] = await retiredLegacyDocs(h);
  const body = reconcileBody(find(await h.snapshot(), first));
  const same = await h.call("/tasks/" + first + "/reconcile", body);
  assert.equal(same.status, 200);
  const recorded = find(await h.state(), first);
  assert.equal(recorded.reconciliation.status, "resolved");
  assert.equal(recorded.engineDispatch, undefined);
  assert.equal((await h.call("/tasks/" + first + "/retry", { expectedRevision: recorded.revision, requestId: randomUUID() })).status, 409);
  await h.close();
  const old = await h.state();
  const cached = old.requests.find((item) => item.id === body.requestId && item.command === "reconcile:" + first);
  assert.ok(cached);
  delete cached.replayKey;
  cached.result.message = "核对结论已保存，可按实际情况重新尝试。";
  await writeFile(h.statePath, JSON.stringify(old));
  await h.open();
  const beforeSameReplay = await h.state();
  const sameReplay = await h.call("/tasks/" + first + "/reconcile", body);
  assert.equal(sameReplay.status, 200);
  assert.equal(sameReplay.body.taskId, first);
  assert.deepEqual(await h.state(), beforeSameReplay);
  await h.close(); await h.switchProject("project-b"); await h.open();
  const current = await h.snapshot();
  assert.equal(current.project.id, "project-b");
  assert.equal(current.project.repo, project.repo);
  const before = await h.state();
  const replay = await h.call("/tasks/" + first + "/reconcile", body);
  const mutation = await h.call("/tasks/" + pending + "/reconcile", reconcileBody(find(before, pending)));
  const after = await h.state();
  assert.equal(h.posted.length, 0);

  assert.deepEqual([replay.status, mutation.status], [409, 409]);
  for (const denied of [replay, mutation])
    assert.ok(!JSON.stringify(denied.body).includes(first) && !JSON.stringify(denied.body).includes(pending));
  assert.deepEqual(after, before, "foreign reconciliation cannot change legacy state");
  for (const allowed of [same, sameReplay]) {
    assert.doesNotMatch(allowed.body.message, /可按实际情况重新尝试|可以重新(?:派发|尝试|重试)/);
    assert.match(allowed.body.message, /(?:不(?:可|能|会|得|允许)|不得|禁止|不能|仍无|尚无).*(?:重派|重试|重新派发|重新尝试)/);
  }
});

test("legacy doc reconciliation without a trusted project scope cannot use the current repository or old replay as authorization", async (t) => {
  const h = await fixture(t);
  const [first, pending] = await retiredLegacyDocs(h);
  const oldRequest = reconcileBody(find(await h.snapshot(), first));
  assert.equal((await h.call("/tasks/" + first + "/reconcile", oldRequest)).status, 200);
  await h.close();
  const old = await h.state();
  for (const id of [first, pending]) delete find(old, id).projectScope;
  const cached = old.requests.find((item) => item.id === oldRequest.requestId && item.command === "reconcile:" + first);
  assert.ok(cached);
  delete cached.replayKey;
  await writeFile(h.statePath, JSON.stringify(old));
  await h.open();
  const initial = await h.state();
  const results = [];
  for (const projectId of [project.id, "project-b"]) {
    if (projectId !== project.id) {
      await h.close(); await h.switchProject(projectId); await h.open();
    }
    assert.equal((await h.snapshot()).project.repo, project.repo);
    const before = await h.state();
    const replay = await h.call("/tasks/" + first + "/reconcile", oldRequest);
    const mutation = await h.call("/tasks/" + pending + "/reconcile", reconcileBody(find(initial, pending)));
    const after = await h.state();
    results.push({ replay, mutation, before, after });
  }
  assert.equal(h.posted.length, 0);
  for (const { replay, mutation, before, after } of results) {
    assert.deepEqual([replay.status, mutation.status], [409, 409]);
    assert.ok(!JSON.stringify(replay.body).includes(first) && !JSON.stringify(mutation.body).includes(pending));
    assert.deepEqual(after, before);
  }
});

test("unknown ACK boundary records one previously missing sequence but ignores later identical or conflicting ACKs", async (t) => {
  const { createAutoloopDispatch, validateAutoloopDispatches } = await import("../apps/healing-hub/src/autoloop-dispatch.mjs");
  const h = await fixture(t, { postEvent: (_obs, n) => n === 1 ? ack(240, { routed: ["other-rule"] }) : null });
  const known = requireCreated(await h.trigger(request({ title: "未知但已有序号" })));
  const missing = requireCreated(await h.trigger(request({ title: "未知尚无序号" })));
  const state = await h.state();
  const service = createAutoloopDispatch(undefined, {
    audit: () => assert.fail("late ACK must not append a new audit"),
    markReconciliation: () => assert.fail("late ACK must not rewrite reconciliation"),
  });
  const deliver = (row, event, duplicate = false) => service.acknowledge(
    state, project, service.ticket(row), { event, duplicate, routing: "received" },
    { name: "fixture" }, "2026-12-27T00:00:00.000Z",
  );
  const noSeq = find(state, missing);
  assert.equal(noSeq.engineDispatch.mappingStatus, "unknown");
  assert.equal(noSeq.engineDispatch.sourceSeq, null);
  const oldRevision = noSeq.revision;
  const oldReconciliation = structuredClone(noSeq.reconciliation);
  assert.equal(deliver(noSeq, 241), true, "retain the first valid late source fact");
  assert.equal(noSeq.engineDispatch.sourceSeq, 241);
  assert.equal(noSeq.engineDispatch.mappingStatus, "unknown");
  assert.equal(noSeq.status.status, "failed");
  assert.deepEqual(noSeq.reconciliation, oldReconciliation);
  assert.equal(noSeq.revision, oldRevision + 1);
  validateAutoloopDispatches(state);
  const before = structuredClone(state);
  for (const id of [known, missing]) {
    const row = find(state, id), seq = row.engineDispatch.sourceSeq;
    assert.equal(deliver(row, seq, true), false);
    assert.equal(deliver(row, 999), false);
  }
  assert.deepEqual(state, before, "no new revision, receipt, or state once source sequence is known");
  validateAutoloopDispatches(state);
  assert.equal(h.posted.length, 2);
});
