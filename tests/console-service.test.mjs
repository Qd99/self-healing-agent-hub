import assert from "node:assert/strict";
import {
  mkdtemp,
  mkdir,
  readFile,
  rename,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { validateResponse } from "../packages/contract/src/validate.mjs";
import { boundedJson } from "../apps/healing-worker/src/hub-client.mjs";

const manager = { id: "local-admin", name: "Local administrator" };
const worker = { id: "worker-key-a", name: "Build worker" };
const config = {
  project: {
    id: "service-test",
    repo: "owner/service-test",
    defaultBranch: "main",
  },
  engines: { fast: { type: "pull-worker" }, complex: { type: "pull-worker" } },
  safety: {
    maxFilesPerFix: 3,
    protectedPaths: ["deploy/", "*.env", ".github/workflows/"],
    requiredChecks: ["npm test"],
  },
  triggers: { manual: { enabled: true, requireAuth: true } },
};
const rules = {
  version: "1.0.0",
  rules: [
    {
      id: "lint",
      name: "Lint repair",
      enabled: true,
      match: { taskType: "lint-error", "context.retryCount": { $lt: 3 } },
      processor: { engine: "fast", action: "create-pr", priority: "high" },
    },
    {
      id: "tests",
      name: "Test repair",
      enabled: true,
      match: { taskType: "unit-test-failure" },
      processor: { engine: "complex", action: "create-pr", priority: "medium" },
    },
  ],
};
const input = {
  title: "Repair a lint failure",
  type: "lint-error",
  priority: "high",
  description: "Observed actual check failure",
  branch: "main",
};
const evidence = {
  testsRun: ["npm test"],
  checksPass: ["npm test"],
  checksFail: [],
  beforeState: { commitSha: "a".repeat(40) },
  afterState: { summary: "Candidate passed required checks" },
};
const proposed = {
  summary: "Correct the observed lint failure",
  diff: [
    {
      path: "src/example.js",
      additions: 1,
      deletions: 1,
      lines: [
        { type: "remove", content: "const old = 1;" },
        { type: "add", content: "const current = 1;" },
      ],
    },
  ],
  evidence,
};
const completed = {
  success: true,
  action: "pr-created",
  changes: { files: ["src/example.js"], pr: 42 },
  logs: ["Created review pull request"],
  evidence,
};

async function factory() {
  const module =
    await import("../apps/healing-hub/src/console-service.mjs").catch(
      () => null,
    );
  assert.equal(
    typeof module?.createHealingService,
    "function",
    "the durable service factory must be implemented",
  );
  return module.createHealingService;
}

async function fixture(t) {
  const createHealingService = await factory();
  const rootDir = await mkdtemp(join(tmpdir(), "healing-service-"));
  const dataDir = join(rootDir, "data");
  await mkdir(join(rootDir, "configs"));
  await writeFile(
    join(rootDir, "configs/healing-config.json"),
    JSON.stringify(config),
  );
  await writeFile(
    join(rootDir, "configs/healing-rules.json"),
    JSON.stringify(rules),
  );
  let time = Date.parse("2026-11-10T12:00:00.000Z");
  const services = [];
  const open = (options = {}) => {
    const service = createHealingService({
      rootDir,
      dataDir,
      clock: () => new Date(time),
      leaseMs: 1000,
      ...options,
    });
    services.push(service);
    return service;
  };
  t.after(async () => {
    await Promise.all(
      services.map((service) => service.close().catch(() => {})),
    );
    await rm(rootDir, { recursive: true, force: true });
  });
  return {
    service: open(),
    open,
    rootDir,
    dataDir,
    advance: (ms) => {
      time += ms;
    },
  };
}

const entry = (snapshot, id) =>
  snapshot.tasks.find((item) => item.task.id === id);
const errorCode = (code) => (error) => error.code === code;

async function createAndClaim(service) {
  const created = await service.trigger(input, manager);
  const claim = await service.claim(
    { engineId: "fast", workerId: "worker-a" },
    worker,
  );
  assert.equal(claim.task.task.id, created.taskId);
  assert.equal(claim.lease.phase, "diagnose");
  return { id: created.taskId, claim };
}

async function approveBoth(service, id) {
  for (const nodeId of ["code-review", "execution-auth"]) {
    const task = entry(await service.snapshot(), id);
    await service.decide(
      id,
      {
        decision: "approve",
        nodeId,
        round: task.approvalFlow.round,
        expectedRevision: task.revision,
        comment: "Reviewed candidate and evidence",
      },
      manager,
    );
  }
}

test("created tasks and server-authored audit survive a service restart", async (t) => {
  const { service, open } = await fixture(t);
  const initial = await service.snapshot();
  assert.deepEqual(initial.tasks, []);
  assert.deepEqual(initial.activity, []);
  const response = await service.trigger(
    { ...input, actor: "spoofed", demo: true },
    manager,
  );
  assert.equal(response.snapshot.mode, "live");
  assert.equal(response.snapshot.revision, initial.revision + 1);
  const task = entry(response.snapshot, response.taskId);
  assert.match(task.task.id, /^[0-9a-f-]{36}$/);
  assert.equal(task.revision, 1);
  assert.equal(task.status.status, "pending");
  assert.equal(task.task.payload.repo, "owner/service-test");
  assert.equal(task.task.payload.context.demo, undefined);
  assert.equal(response.snapshot.activity[0].actor, "Local administrator");
  await service.close();
  const restored = await open().snapshot();
  assert.deepEqual(restored.tasks, response.snapshot.tasks);
  assert.deepEqual(restored.activity, response.snapshot.activity);
  assert.equal(restored.revision, response.snapshot.revision);
  assert.equal(
    (
      await open()
        .snapshot()
        .catch((error) => error)
    ).code,
    "STORE_LOCKED",
  );
});

test("concurrent claims grant one lease and browser snapshots never disclose its secret", async (t) => {
  const { service } = await fixture(t);
  const created = await service.trigger(input, manager);
  const claims = await Promise.all(
    ["worker-a", "worker-b"].map((workerId) =>
      service.claim({ engineId: "fast", workerId }, worker),
    ),
  );
  const granted = claims.filter((claim) => claim.task);
  assert.equal(granted.length, 1);
  assert.equal(granted[0].task.task.id, created.taskId);
  const snapshot = await service.snapshot();
  assert.equal(entry(snapshot, created.taskId).status.status, "running");
  assert.ok(!JSON.stringify(snapshot).includes(granted[0].lease.id));
  const revision = snapshot.revision;
  assert.equal((await service.snapshot()).revision, revision);
});

test("task revision conflicts serialize simultaneous cancellation without duplicate audit", async (t) => {
  const { service } = await fixture(t);
  const created = await service.trigger(input, manager);
  const attempts = await Promise.allSettled(
    [1, 2].map(() =>
      service.taskAction(
        created.taskId,
        "cancel",
        { expectedRevision: 1 },
        manager,
      ),
    ),
  );
  assert.equal(
    attempts.filter((result) => result.status === "fulfilled").length,
    1,
  );
  const failure = attempts.find(
    (result) => result.status === "rejected",
  ).reason;
  assert.equal(failure.status, 409);
  const snapshot = await service.snapshot();
  assert.equal(
    snapshot.activity.filter((event) => event.action === "cancel").length,
    1,
  );
  assert.equal(entry(snapshot, created.taskId).status.status, "cancelled");
});

test("a real proposal requires evidence and unprotected paths before two ordered approvals permit execution", async (t) => {
  const { service } = await fixture(t);
  const { id, claim } = await createAndClaim(service);
  for (const invalid of [
    { ...proposed, evidence: { testsRun: [], checksPass: [], checksFail: [] } },
    {
      ...proposed,
      diff: [{ ...proposed.diff[0], path: "deploy/production.yml" }],
    },
    { ...proposed, diff: [{ ...proposed.diff[0], path: "nested/secret.env" }] },
    { ...proposed, diff: [{ ...proposed.diff[0], path: "../outside.js" }] },
  ]) {
    await assert.rejects(
      service.proposal(id, { leaseId: claim.lease.id, ...invalid }, worker),
      (error) => error.status === 400 || error.status === 422,
    );
  }
  assert.equal(entry(await service.snapshot(), id).revision, 2);
  const proposal = await service.proposal(
    id,
    { leaseId: claim.lease.id, ...proposed },
    worker,
  );
  assert.equal(proposal.snapshot, undefined);
  let task = entry(await service.snapshot(), id);
  assert.equal(task.reviewState, "pending");
  assert.equal(task.approvalFlow.source, "server");
  assert.equal(task.result, undefined);
  assert.deepEqual(task.evidence.checksPass, ["npm test"]);
  await assert.rejects(
    service.decide(
      id,
      {
        decision: "approve",
        nodeId: "execution-auth",
        round: 1,
        expectedRevision: task.revision,
      },
      manager,
    ),
    (error) => error.status === 409,
  );
  assert.equal(
    (await service.claim({ engineId: "fast", workerId: "worker-a" }, worker))
      .task,
    null,
  );
  await approveBoth(service, id);
  const execute = await service.claim(
    { engineId: "fast", workerId: "worker-a" },
    worker,
  );
  assert.equal(execute.lease.phase, "execute");
  assert.deepEqual(execute.task.diff, proposed.diff);
  const done = await service.complete(
    id,
    { leaseId: execute.lease.id, result: completed },
    worker,
  );
  assert.equal(done.snapshot, undefined);
  task = entry(await service.snapshot(), id);
  assert.equal(task.status.status, "completed");
  assert.equal(task.result.changes.pr, 42);
  assert.equal(task.execution.phase, "done");
  assert.deepEqual(
    await service.complete(
      id,
      { leaseId: execute.lease.id, result: completed },
      worker,
    ),
    done,
  );
});

async function editPaths(rootDir, protectedPaths) {
  await writeFile(
    join(rootDir, "configs/healing-config.json"),
    JSON.stringify({ ...config, safety: { ...config.safety, protectedPaths } }),
  );
}

test("only approval of the exact configured path change updates new tasks and survives restart", async (t) => {
  const { service, rootDir, open } = await fixture(t);
  const initial = await service.snapshot();
  assert.ok(initial.safety.protectedPaths.includes("deploy/"));
  await editPaths(rootDir, ["release/"]);
  const pending = await service.snapshot();
  assert.deepEqual(
    pending.safety.protectedPaths,
    initial.safety.protectedPaths,
  );
  const { changeId } = pending.protectedPathChange;
  assert.deepEqual(pending.protectedPathChange.protectedPaths, ["release/"]);
  const { id, claim } = await createAndClaim(service);
  const body = {
    ...proposed,
    leaseId: claim.lease.id,
    diff: [{ ...proposed.diff[0], path: "deploy/build.sh" }],
  };
  await assert.rejects(
    service.proposal(id, body, worker),
    errorCode("PROTECTED_PATH"),
  );
  await editPaths(rootDir, ["release/", "tmp/"]);
  await assert.rejects(
    service.approveProtectedPaths({ changeId }, manager),
    errorCode("STATE_CONFLICT"),
  );
  const current = (await service.snapshot()).protectedPathChange;
  const decision = { changeId: current.changeId };
  const results = await Promise.allSettled([
    service.approveProtectedPaths(decision, manager),
    service.approveProtectedPaths(decision, manager),
  ]);
  assert.equal(results.filter((r) => r.status === "fulfilled").length, 1);
  assert.equal(
    results.find((r) => r.status === "rejected").reason.code,
    "STATE_CONFLICT",
  );
  await service.close();
  const restored = open();
  const after = await restored.snapshot();
  assert.equal(after.protectedPathChange, undefined);
  assert.ok(after.safety.protectedPaths.includes("release/"));
  assert.ok(!after.safety.protectedPaths.includes("deploy/"));
  assert.ok(after.safety.protectedPaths.includes(".git"));
  const approvals = after.activity.filter(
    (e) => e.action === "approve-protected-paths",
  );
  assert.equal(approvals.length, 1);
  assert.equal(approvals[0].actor, manager.name);
  assert.ok(approvals[0].message.includes(current.changeId));
  await assert.rejects(
    restored.proposal(id, body, worker),
    errorCode("PROTECTED_PATH"),
  );
  const next = await createAndClaim(restored);
  await restored.proposal(
    next.id,
    { ...body, leaseId: next.claim.lease.id },
    worker,
  );
});

test("large multibyte project policies fit in one real Worker claim", async (t) => {
  const { service, rootDir } = await fixture(t);
  const paths = Array.from(
    { length: 1000 },
    (_, i) => "目录/".repeat(75) + i + "/",
  );
  await editPaths(rootDir, paths);
  const { claim } = await createAndClaim(service);
  const parsed = await boundedJson(Response.json(claim));
  const effective = new Set(parsed.context.safety.protectedPaths);
  assert.ok(paths.every((path) => effective.has(path)));
  assert.ok(effective.has("package-lock.json"));
});

test("a response beyond the Worker limit never commits a running lease", async (t) => {
  const { service, rootDir } = await fixture(t);
  await editPaths(
    rootDir,
    Array.from({ length: 1000 }, (_, i) => "目".repeat(480) + i + "/"),
  );
  const { taskId } = await service.trigger(input, manager);
  await assert.rejects(
    service.claim({ engineId: "fast", workerId: "worker-a" }, worker),
    { code: "CLAIM_TOO_LARGE" },
  );
  const snapshot = await service.snapshot();
  assert.equal(entry(snapshot, taskId).status.status, "pending");
  assert.equal(entry(snapshot, taskId).revision, 1);
  assert.ok(!snapshot.activity.some((e) => e.action === "running"));
});

test("upgrading legacy tasks preserves their last path policy until approval", async (t) => {
  const { service, rootDir, dataDir, open } = await fixture(t);
  const { taskId } = await service.trigger(input, manager);
  await service.close();
  const filename = join(dataDir, "console-state.json");
  const saved = JSON.parse(await readFile(filename, "utf8"));
  delete saved.pathPolicies;
  await writeFile(filename, JSON.stringify(saved));
  await editPaths(rootDir, []);
  const restored = open();
  const current = await restored.snapshot();
  assert.equal(current.tasks[0].task.id, taskId);
  assert.ok(current.safety.protectedPaths.includes("deploy/"));
  assert.deepEqual(current.protectedPathChange.protectedPaths, []);
  const queued = await restored.trigger(input, manager);
  const next = await restored.claim(
    { engineId: "fast", workerId: "worker-a" },
    worker,
  );
  assert.equal(next.task.task.id, taskId);
  const second = await restored.claim(
    { engineId: "fast", workerId: "worker-b" },
    worker,
  );
  assert.equal(second.task.task.id, queued.taskId);
  assert.ok(second.context.safety.protectedPaths.includes("deploy/"));
  assert.ok(second.context.safety.protectedPaths.includes(".git"));
  assert.ok(second.context.safety.protectedPaths.includes("package-lock.json"));
  const { protectedPaths, editOnlyPaths } = second.context.safety;
  assert.deepEqual(
    new Set(protectedPaths.filter((path) => !editOnlyPaths.includes(path))),
    new Set(config.safety.protectedPaths),
  );
});

async function legacyPolicies(t, paths) {
  const f = await fixture(t);
  const { taskId } = await f.service.trigger(input, manager);
  await f.service.taskAction(
    taskId,
    "cancel",
    { expectedRevision: 1 },
    manager,
  );
  await f.service.trigger(input, manager);
  await f.service.close();
  const filename = join(f.dataDir, "console-state.json");
  const state = JSON.parse(await readFile(filename, "utf8"));
  delete state.pathPolicies;
  state.tasks[0].safety.protectedPaths = paths;
  state.tasks[1].safety.protectedPaths = [];
  await writeFile(filename, JSON.stringify(state));
  return { ...f, taskId };
}

test("retry in another project cannot replace a legacy repository's latest policy", async (t) => {
  const { taskId, rootDir, open } = await legacyPolicies(t, ["deploy/"]);
  await writeFile(
    join(rootDir, "configs/healing-config.json"),
    JSON.stringify({
      ...config,
      project: { ...config.project, repo: "owner/second" },
      safety: { ...config.safety, protectedPaths: ["other/"] },
    }),
  );
  const service = open();
  const task = entry(await service.snapshot(), taskId);
  await service.taskAction(
    taskId,
    "retry",
    { expectedRevision: task.revision },
    manager,
  );
  await editPaths(rootDir, ["deploy/"]);
  const snapshot = await service.snapshot();
  assert.ok(snapshot.safety.protectedPaths.includes("deploy/"));
  assert.ok(!snapshot.safety.protectedPaths.includes("other/"));
  assert.equal(snapshot.protectedPathChange, undefined);
});

test("duplicate configured paths cannot conceal removal of another rule", async (t) => {
  const { rootDir, open } = await legacyPolicies(t, ["deploy/", "release/"]);
  await editPaths(rootDir, ["deploy/", "deploy/"]);
  const snapshot = await open().snapshot();
  assert.ok(snapshot.safety.protectedPaths.includes("release/"));
  assert.deepEqual(snapshot.protectedPathChange.protectedPaths, ["deploy/"]);
});

test("legacy duplicate rules do not produce an empty approval", async (t) => {
  const { rootDir, open } = await legacyPolicies(t, ["deploy/", "deploy/"]);
  await editPaths(rootDir, ["deploy/"]);
  assert.equal((await open().snapshot()).protectedPathChange, undefined);
});

test("read-only upgrades still project the frozen rules and pending change", async (t) => {
  const { rootDir, open } = await legacyPolicies(t, ["deploy/"]);
  await editPaths(rootDir, []);
  const snapshot = await open({ maxBytes: 1 }).snapshot();
  assert.equal(snapshot.storage.status, "read-only");
  assert.ok(snapshot.safety.protectedPaths.includes("deploy/"));
  assert.deepEqual(snapshot.protectedPathChange.previousPaths, ["deploy/"]);
  assert.equal(snapshot.capabilities.approveProtectedPaths, false);
});

for (const paths of [
  Array.from({ length: 1001 }, (_, i) => "dir-" + i),
  ["a".repeat(501)],
]) {
  test(`legacy rules outside new limits remain reviewable (${paths.length} entries)`, async (t) => {
    const { rootDir, open } = await legacyPolicies(t, paths);
    await editPaths(rootDir, ["src/"]);
    const service = open();
    const pending = await service.snapshot();
    assert.deepEqual(pending.protectedPathChange.previousPaths, paths);
    const browser = {
      ...pending,
      auth: { required: true, actor: "Manager" },
      csrfToken: "fixture",
    };
    validateResponse("snapshotRead", browser);
    assert.throws(() =>
      validateResponse("snapshotRead", {
        ...browser,
        protectedPathChange: {
          ...pending.protectedPathChange,
          protectedPaths: paths,
        },
      }),
    );
    await service.trigger(input, manager);
    const { changeId } = pending.protectedPathChange;
    const { snapshot } = await service.approveProtectedPaths(
      { changeId },
      manager,
    );
    assert.equal(snapshot.protectedPathChange, undefined);
    assert.ok(snapshot.safety.protectedPaths.includes("src/"));
  });
}

test("a failed policy save commits neither approval nor rules", async (t) => {
  const { service, rootDir, dataDir } = await fixture(t);
  await service.snapshot();
  await editPaths(rootDir, ["release/"]);
  const before = await service.snapshot();
  const filename = join(dataDir, "console-state.json");
  await rename(filename, filename + ".saved");
  await mkdir(filename);
  const request = { changeId: before.protectedPathChange.changeId };
  await assert.rejects(
    service.approveProtectedPaths(request, manager),
    errorCode("STORE_WRITE_ERROR"),
  );
  const after = await service.snapshot();
  assert.equal(after.revision, before.revision);
  assert.deepEqual(after.safety, before.safety);
  assert.deepEqual(after.activity, before.activity);
  assert.deepEqual(after.protectedPathChange, before.protectedPathChange);
  assert.equal(after.capabilities.approveProtectedPaths, false);
});

for (const stage of ["review", "execute"]) {
  test(`a newly protected path blocks ${stage} without corrupting the saved candidate`, async (t) => {
    const { service, rootDir, open } = await fixture(t);
    const { id, claim } = await createAndClaim(service);
    await service.proposal(
      id,
      { leaseId: claim.lease.id, ...proposed },
      worker,
    );
    if (stage === "execute") await approveBoth(service, id);
    const before = entry(await service.snapshot(), id);
    await editPaths(rootDir, ["src/"]);
    const { protectedPathChange } = await service.snapshot();
    await service.approveProtectedPaths(
      { changeId: protectedPathChange.changeId },
      manager,
    );
    await service.close();
    const restored = open();
    if (stage === "review")
      await assert.rejects(
        approveBoth(restored, id),
        errorCode("PROTECTED_PATH"),
      );
    const result = await restored.claim(
      { engineId: "fast", workerId: "worker-a" },
      worker,
    );
    assert.equal(result.task, null);
    const after = await restored.snapshot();
    assert.deepEqual(entry(after, id).proposal, before.proposal);
    assert.ok(
      after.activity.some(
        (e) => e.taskId === id && e.action === "protected-path-denied",
      ),
    );
    if (stage === "execute") {
      assert.equal(entry(after, id).result.error.code, "PROTECTED_PATH");
      assert.equal(entry(after, id).status.status, "failed");
      await restored.claim({ engineId: "fast", workerId: "worker-a" }, worker);
      const again = await restored.snapshot();
      assert.equal(
        again.activity.filter((e) => e.action === "protected-path-denied")
          .length,
        1,
      );
    }
  });
}

test("diagnosis cannot report a successful code change and unauthorized workers cannot report", async (t) => {
  const { service } = await fixture(t);
  const { id, claim } = await createAndClaim(service);
  await assert.rejects(
    service.complete(
      id,
      { leaseId: claim.lease.id, result: completed },
      worker,
    ),
    (error) => error.status === 409,
  );
  await assert.rejects(
    service.proposal(
      id,
      { leaseId: claim.lease.id, ...proposed },
      { id: "other-key", name: "Other worker" },
    ),
    (error) => error.status === 409,
  );
  assert.equal(entry(await service.snapshot(), id).status.status, "running");
});

test("cancellation remains a request until a Worker receipt and cannot resume execution", async (t) => {
  const { service } = await fixture(t);
  const { id, claim } = await createAndClaim(service);
  const response = await service.taskAction(
    id,
    "cancel",
    { expectedRevision: 2 },
    manager,
  );
  assert.equal(entry(response.snapshot, id).status.status, "running");
  assert.equal(entry(response.snapshot, id).execution.cancelRequested, true);
  const heartbeat = await service.heartbeat(
    id,
    { leaseId: claim.lease.id },
    worker,
  );
  assert.equal(heartbeat.cancelRequested, true);
  const interrupted = await service.complete(
    id,
    {
      leaseId: claim.lease.id,
      result: { success: false, action: "failed", logs: [], evidence },
    },
    worker,
  );
  assert.equal(interrupted.snapshot, undefined);
  assert.equal(entry(await service.snapshot(), id).status.status, "cancelled");
  const acknowledged = await service.acknowledgeCancellation(
    id,
    { leaseId: claim.lease.id },
    worker,
  );
  assert.equal(acknowledged.snapshot, undefined);
  assert.equal(entry(await service.snapshot(), id).status.status, "cancelled");
  await assert.rejects(
    service.proposal(id, { leaseId: claim.lease.id, ...proposed }, worker),
    (error) => error.status === 409,
  );
});

test("expired leases become failed once and cannot be reclaimed or completed", async (t) => {
  const { service, advance } = await fixture(t);
  const { id, claim } = await createAndClaim(service);
  advance(1001);
  const expired = await service.snapshot();
  assert.equal(entry(expired, id).status.status, "failed");
  assert.equal(entry(expired, id).result.error.code, "LEASE_EXPIRED");
  assert.equal((await service.snapshot()).revision, expired.revision);
  assert.equal(
    (await service.claim({ engineId: "fast", workerId: "worker-a" }, worker))
      .task,
    null,
  );
  await assert.rejects(
    service.heartbeat(id, { leaseId: claim.lease.id }, worker),
    (error) => error.status === 409,
  );
  const retried = await service.taskAction(
    id,
    "retry",
    { expectedRevision: entry(await service.snapshot(), id).revision },
    manager,
  );
  assert.notEqual(retried.taskId, id);
  assert.equal(
    entry(retried.snapshot, retried.taskId).task.payload.context.retryOf,
    id,
  );
  assert.equal(entry(retried.snapshot, id).status.status, "failed");
});

test("local administrator rule changes appear in the current project's activity", async (t) => {
  const { open } = await fixture(t);
  const service = open({ managementIdentity: () => ({ via: "local", actor: manager.name }) });
  const before = await service.snapshot();
  assert.deepEqual(before.activity, []);
  const updated = await service.toggleRule("lint", { enabled: false, expectedRevision: before.revision }, manager);
  assert.equal(updated.snapshot.rules.find((rule) => rule.id === "lint").enabled, false);

  const current = await service.snapshot();
  assert.deepEqual(current.project, before.project);
  assert.ok(current.activity.some((event) =>
    event.action === "toggle-rule" && event.ruleId === "lint" && event.actor === manager.name
  ), "the current activity list includes the administrator's new rule change");
});

test("rule overrides persist and disabled rules are not used by trigger or retry", async (t) => {
  const { service, open } = await fixture(t);
  const created = await service.trigger(input, manager);
  const cancelled = await service.taskAction(
    created.taskId,
    "cancel",
    { expectedRevision: 1 },
    manager,
  );
  const updated = await service.toggleRule(
    "lint",
    { enabled: false, expectedRevision: cancelled.snapshot.revision },
    manager,
  );
  assert.equal(
    updated.snapshot.rules.find((rule) => rule.id === "lint").enabled,
    false,
  );
  await assert.rejects(
    service.trigger(input, manager),
    errorCode("NO_MATCHING_RULE"),
  );
  await assert.rejects(
    service.taskAction(
      created.taskId,
      "retry",
      { expectedRevision: 2 },
      manager,
    ),
    errorCode("NO_MATCHING_RULE"),
  );
  await service.close();
  assert.equal(
    (await open().snapshot()).rules.find((rule) => rule.id === "lint").enabled,
    false,
  );
});

test("monitoring saves validated public fields with global conflict protection", async (t) => {
  const { service, open } = await fixture(t);
  const snapshot = await service.snapshot();
  const monitoring = {
    grafana: {
      baseUrl: "https://grafana.example.com",
      dashboardUid: "healing",
      token: "NEVER-STORE",
    },
    datasource: {
      uid: "prom-main",
      name: "Prometheus",
      password: "NEVER-STORE",
    },
    namespaces: ["production"],
    token: "NEVER-STORE",
  };
  const saved = await service.saveMonitoring(
    { monitoring, expectedRevision: snapshot.revision },
    manager,
  );
  assert.equal(saved.snapshot.monitoring.status, "ready");
  assert.equal(saved.snapshot.monitoring.connectivity, "unverified");
  assert.ok(!JSON.stringify(saved).includes("NEVER-STORE"));
  await assert.rejects(
    service.saveMonitoring(
      { monitoring, expectedRevision: snapshot.revision },
      manager,
    ),
    (error) => error.status === 409,
  );
  await service.close();
  assert.deepEqual((await open().snapshot()).monitoring.namespaces, [
    "production",
  ]);
});

test("bulk cancellation reports partial success without changing stale records", async (t) => {
  const { service } = await fixture(t);
  const first = await service.trigger(input, manager);
  const second = await service.trigger(input, manager);
  const response = await service.bulk(
    {
      type: "cancel",
      items: [
        { id: first.taskId, revision: 1 },
        { id: second.taskId, revision: 0 },
      ],
    },
    manager,
  );
  assert.equal(response.report.applied.length, 1);
  assert.equal(response.report.applied[0].id, first.taskId);
  assert.equal(response.report.skipped.length, 1);
  assert.equal(
    entry(response.snapshot, second.taskId).status.status,
    "pending",
  );
});

test("rejection and resubmission preserve history and stale rounds cannot approve", async (t) => {
  const { service } = await fixture(t);
  const { id, claim } = await createAndClaim(service);
  const proposal = await service.proposal(
    id,
    { leaseId: claim.lease.id, ...proposed },
    worker,
  );
  assert.equal(proposal.snapshot, undefined);
  const rejected = await service.decide(
    id,
    {
      decision: "reject",
      nodeId: "code-review",
      round: 1,
      comment: "Needs another review",
      expectedRevision: entry(await service.snapshot(), id).revision,
    },
    manager,
  );
  assert.equal(entry(rejected.snapshot, id).status.status, "cancelled");
  const resubmitted = await service.decide(
    id,
    {
      decision: "resubmit",
      round: 1,
      comment: "Request review of the same candidate",
      expectedRevision: entry(rejected.snapshot, id).revision,
    },
    manager,
  );
  const task = entry(resubmitted.snapshot, id);
  assert.equal(task.approvalFlow.round, 2);
  assert.equal(
    task.approvalFlow.history.filter((event) => event.decision === "rejected")
      .length,
    1,
  );
  await assert.rejects(
    service.decide(
      id,
      {
        decision: "approve",
        nodeId: "code-review",
        round: 1,
        expectedRevision: task.revision,
      },
      manager,
    ),
    (error) => error.status === 409,
  );
});

test("failed atomic replacement does not publish an in-memory task or overwrite stored tasks", async (t) => {
  const { service, dataDir } = await fixture(t);
  const existing = await service.trigger(input, manager);
  const filename = join(dataDir, "console-state.json");
  const backup = join(dataDir, "saved-state.json");
  await rename(filename, backup);
  await mkdir(filename);
  await assert.rejects(
    service.trigger(input, manager),
    errorCode("STORE_WRITE_ERROR"),
  );
  assert.deepEqual((await service.snapshot()).tasks, existing.snapshot.tasks);
  await rm(filename, { recursive: true });
  await rename(backup, filename);
  assert.equal(JSON.parse(await readFile(filename, "utf8")).tasks.length, 1);
  assert.equal(
    (await service.trigger(input, manager)).snapshot.tasks.length,
    2,
  );
});

test("corrupt persisted state fails explicitly instead of resetting", async (t) => {
  const { service, open, dataDir } = await fixture(t);
  await service.trigger(input, manager);
  await service.close();
  await writeFile(
    join(dataDir, "console-state.json"),
    '{"schemaVersion":1,"tasks":[]',
  );
  await assert.rejects(open().snapshot(), errorCode("STORE_INVALID"));
});

test("creation request IDs survive restart and reject reuse with different input", async (t) => {
  const { service, open } = await fixture(t);
  const request = { ...input, requestId: "trigger-lost-response" };
  const created = await service.trigger(request, manager);
  const duplicate = await service.trigger(
    { requestId: request.requestId, ...input },
    manager,
  );
  assert.equal(duplicate.taskId, created.taskId);
  assert.equal(duplicate.snapshot.revision, created.snapshot.revision);
  await assert.rejects(
    service.trigger({ ...request, title: "Different work" }, manager),
    (error) => error.status === 409,
  );
  await service.close();
  const restored = await open().trigger(request, manager);
  assert.equal(restored.taskId, created.taskId);
  assert.equal(restored.snapshot.tasks.length, 1);
});

test("retry request IDs return the original new task and source revisions prevent duplicate retries", async (t) => {
  const { service } = await fixture(t);
  const created = await service.trigger(input, manager);
  await service.taskAction(
    created.taskId,
    "cancel",
    { expectedRevision: 1 },
    manager,
  );
  const request = { expectedRevision: 2, requestId: "retry-lost-response" };
  const retried = await service.taskAction(
    created.taskId,
    "retry",
    request,
    manager,
  );
  const replayed = await service.taskAction(
    created.taskId,
    "retry",
    request,
    manager,
  );
  assert.equal(replayed.taskId, retried.taskId);
  assert.equal(replayed.snapshot.tasks.length, 2);
  assert.equal(entry(replayed.snapshot, created.taskId).revision, 3);
  await assert.rejects(
    service.taskAction(
      created.taskId,
      "retry",
      { expectedRevision: 2 },
      manager,
    ),
    (error) => error.status === 409,
  );
});

test("bulk retry replay preserves its original per-item result", async (t) => {
  const { service } = await fixture(t);
  const created = await service.trigger(input, manager);
  await service.taskAction(
    created.taskId,
    "cancel",
    { expectedRevision: 1 },
    manager,
  );
  const request = {
    type: "retry",
    requestId: "bulk-lost-response",
    items: [{ id: created.taskId, revision: 2 }],
  };
  const first = await service.bulk(request, manager);
  const replay = await service.bulk(request, manager);
  assert.deepEqual(replay.report, first.report);
  assert.equal(replay.snapshot.tasks.length, 2);
});

test("successful execution must match the authorized routing action", async (t) => {
  const { service } = await fixture(t);
  const { id, claim } = await createAndClaim(service);
  await service.proposal(id, { leaseId: claim.lease.id, ...proposed }, worker);
  await approveBoth(service, id);
  const execute = await service.claim(
    { engineId: "fast", workerId: "worker-a" },
    worker,
  );
  await assert.rejects(
    service.complete(
      id,
      {
        leaseId: execute.lease.id,
        result: {
          ...completed,
          action: "committed",
          changes: { files: ["src/example.js"], commit: "b".repeat(40) },
        },
      },
      worker,
    ),
    (error) => error.status === 422,
  );
  assert.equal(entry(await service.snapshot(), id).status.status, "running");
});

test("an empty required-check configuration still cannot manufacture quality evidence", async (t) => {
  const { service, rootDir } = await fixture(t);
  await writeFile(
    join(rootDir, "configs/healing-config.json"),
    JSON.stringify({
      ...config,
      safety: { ...config.safety, requiredChecks: [] },
    }),
  );
  const { id, claim } = await createAndClaim(service);
  await assert.rejects(
    service.proposal(
      id,
      {
        ...proposed,
        leaseId: claim.lease.id,
        evidence: { testsRun: [], checksPass: [], checksFail: [] },
      },
      worker,
    ),
    errorCode("EVIDENCE_REQUIRED"),
  );
  assert.equal(entry(await service.snapshot(), id).approvalFlow, undefined);
});

test("persisted candidate tampering is rejected before an execution claim", async (t) => {
  const { service, open, dataDir } = await fixture(t);
  const { id, claim } = await createAndClaim(service);
  await service.proposal(id, { leaseId: claim.lease.id, ...proposed }, worker);
  await approveBoth(service, id);
  await service.close();
  const filename = join(dataDir, "console-state.json");
  const state = JSON.parse(await readFile(filename, "utf8"));
  state.tasks[0].diff[0].lines[1].content = "unreviewed change";
  await writeFile(filename, JSON.stringify(state));
  await assert.rejects(
    open().claim({ engineId: "fast", workerId: "worker-a" }, worker),
    errorCode("STORE_INVALID"),
  );
});

test("code completion requires the exact unique approved file set", async (t) => {
  const { service } = await fixture(t);
  const { id, claim } = await createAndClaim(service);
  const diff = ["src/a.js", "src/b.js"].map((path) => ({
    ...proposed.diff[0],
    path,
  }));
  await service.proposal(
    id,
    { ...proposed, diff, leaseId: claim.lease.id },
    worker,
  );
  await approveBoth(service, id);
  const execute = await service.claim(
    { engineId: "fast", workerId: "worker-a" },
    worker,
  );
  await assert.rejects(
    service.complete(
      id,
      {
        leaseId: execute.lease.id,
        result: {
          ...completed,
          changes: { files: ["src/a.js", "src/a.js"], pr: 42 },
        },
      },
      worker,
    ),
    errorCode("UNAPPROVED_CHANGE"),
  );
  assert.equal(entry(await service.snapshot(), id).status.status, "running");
  const result = await service.complete(
    id,
    {
      leaseId: execute.lease.id,
      result: {
        ...completed,
        changes: { files: ["src/b.js", "src/a.js"], pr: 42 },
      },
    },
    worker,
  );
  assert.equal(result.snapshot, undefined);
  assert.equal(entry(await service.snapshot(), id).status.status, "completed");
});

for (const phase of ["diagnose", "execute"]) {
  test(`successful skipped results in ${phase} cannot contain external artifacts`, async (t) => {
    const { service } = await fixture(t);
    const { id, claim } = await createAndClaim(service);
    let lease = claim.lease;
    if (phase === "execute") {
      await service.proposal(id, { ...proposed, leaseId: lease.id }, worker);
      await approveBoth(service, id);
      lease = (
        await service.claim({ engineId: "fast", workerId: "worker-a" }, worker)
      ).lease;
    }
    for (const changes of [
      { files: [], commit: "b".repeat(40) },
      { files: [], pr: 42 },
      { files: [], issue: 43 },
      { files: ["src/example.js"] },
    ]) {
      await assert.rejects(
        service.complete(
          id,
          {
            leaseId: lease.id,
            result: {
              success: true,
              action: "skipped",
              changes,
              logs: [],
              evidence,
            },
          },
          worker,
        ),
        errorCode("UNAPPROVED_CHANGE"),
      );
    }
    const skipped = await service.complete(
      id,
      {
        leaseId: lease.id,
        result: { success: true, action: "skipped", logs: [], evidence },
      },
      worker,
    );
    assert.equal(skipped.snapshot, undefined);
    assert.equal(entry(await service.snapshot(), id).status.status, "skipped");
    assert.equal(entry(await service.snapshot(), id).result.changes, undefined);
  });
}

test("failure reports preserve partial external effects for inspection", async (t) => {
  const { service } = await fixture(t);
  const { id, claim } = await createAndClaim(service);
  const changes = {
    files: ["src/unexpected.js"],
    commit: "b".repeat(40),
    pr: 42,
  };
  const result = await service.complete(
    id,
    {
      leaseId: claim.lease.id,
      result: {
        success: false,
        action: "failed",
        changes,
        logs: ["Unexpected partial changes must be inspected"],
        evidence: {
          testsRun: ["diagnose"],
          checksPass: [],
          checksFail: ["diagnose"],
        },
      },
    },
    worker,
  );
  assert.equal(result.snapshot, undefined);
  assert.equal(entry(await service.snapshot(), id).status.status, "failed");
  assert.deepEqual(entry(await service.snapshot(), id).result.changes, changes);
});

async function actionFixture(t, action) {
  const setup = await fixture(t);
  const type = action === "retry" ? "ci-failure" : "architecture-violation";
  await writeFile(
    join(setup.rootDir, "configs/healing-rules.json"),
    JSON.stringify({
      version: "1.0.0",
      rules: [
        {
          ...rules.rules[0],
          match: { taskType: type },
          processor: { ...rules.rules[0].processor, action },
        },
      ],
    }),
  );
  const created = await setup.service.trigger({ ...input, type }, manager);
  const claim = await setup.service.claim(
    { engineId: "fast", workerId: "worker-a" },
    worker,
  );
  return { ...setup, id: created.taskId, claim };
}

const diagnosticEvidence = {
  testsRun: ["inspect CI failure"],
  checksPass: [],
  checksFail: ["inspect CI failure"],
  beforeState: { summary: "An actual failed workflow was inspected" },
  afterState: { summary: "No repository files were changed" },
};

for (const action of ["create-issue", "retry"]) {
  const resultAction = action === "create-issue" ? "issue-created" : "retry";
  test(`${action} executes an evidence-backed action after both approvals without invented code changes`, async (t) => {
    const { service, id, claim } = await actionFixture(t, action);
    const result = {
      success: true,
      action: resultAction,
      ...(action === "create-issue"
        ? { changes: { files: [], issue: 43 } }
        : {}),
      logs: ["Authorized action completed"],
      evidence: diagnosticEvidence,
    };
    await assert.rejects(
      service.complete(id, { leaseId: claim.lease.id, result }, worker),
      (error) => error.status === 409,
    );
    const response = await service.proposal(
      id,
      {
        leaseId: claim.lease.id,
        kind: "code-change",
        summary: "Address the observed failure without changing source files",
        diff: [],
        evidence: diagnosticEvidence,
      },
      worker,
    );
    assert.equal(response.snapshot, undefined);
    let task = entry(await service.snapshot(), id);
    assert.equal(task.proposal.kind, "action");
    assert.deepEqual(task.diff, []);
    assert.deepEqual(task.evidence.checksFail, ["inspect CI failure"]);
    assert.match(task.approvalFlow.checks.quality.detail, /不代表检查通过/);
    assert.equal(
      (await service.claim({ engineId: "fast", workerId: "worker-a" }, worker))
        .task,
      null,
    );
    const first = await service.decide(
      id,
      {
        decision: "approve",
        nodeId: "code-review",
        round: 1,
        expectedRevision: task.revision,
      },
      manager,
    );
    assert.equal(
      (await service.claim({ engineId: "fast", workerId: "worker-a" }, worker))
        .task,
      null,
    );
    task = entry(first.snapshot, id);
    await service.decide(
      id,
      {
        decision: "approve",
        nodeId: "execution-auth",
        round: 1,
        expectedRevision: task.revision,
      },
      manager,
    );
    const execution = await service.claim(
      { engineId: "fast", workerId: "worker-a" },
      worker,
    );
    assert.equal(execution.lease.phase, "execute");
    const done = await service.complete(
      id,
      { leaseId: execution.lease.id, result },
      worker,
    );
    assert.equal(done.snapshot, undefined);
    task = entry(await service.snapshot(), id);
    assert.equal(task.status.status, "completed");
    assert.equal(task.result.action, resultAction);
    assert.deepEqual(task.result.evidence.checksFail, ["inspect CI failure"]);
    assert.deepEqual(task.task.payload.files, []);
  });

  test(`${action} proposals reject code diffs and unrecorded diagnostic results`, async (t) => {
    const { service, id, claim } = await actionFixture(t, action);
    await assert.rejects(
      service.proposal(id, { ...proposed, leaseId: claim.lease.id }, worker),
      errorCode("UNAPPROVED_CHANGE"),
    );
    for (const invalidEvidence of [
      { testsRun: [], checksPass: [], checksFail: [] },
      { testsRun: ["diagnose"], checksPass: [], checksFail: [] },
      {
        testsRun: ["diagnose"],
        checksPass: [],
        checksFail: ["unrecorded check"],
      },
    ]) {
      await assert.rejects(
        service.proposal(
          id,
          {
            leaseId: claim.lease.id,
            summary: "Record the observed problem",
            diff: [],
            evidence: invalidEvidence,
          },
          worker,
        ),
        errorCode("EVIDENCE_REQUIRED"),
      );
    }
    assert.equal(entry(await service.snapshot(), id).approvalFlow, undefined);
  });

  test(`${action} successful completions reject unrelated artifacts and source changes`, async (t) => {
    const { service, id, claim } = await actionFixture(t, action);
    await service.proposal(
      id,
      {
        leaseId: claim.lease.id,
        summary: "Address the observed failure",
        diff: [],
        evidence: diagnosticEvidence,
      },
      worker,
    );
    await approveBoth(service, id);
    const execution = await service.claim(
      { engineId: "fast", workerId: "worker-a" },
      worker,
    );
    const baseline =
      action === "create-issue" ? { files: [], issue: 43 } : { files: [] };
    const extras = [
      { commit: "b".repeat(40) },
      { pr: 42 },
      { files: ["src/unapproved.js"] },
      ...(action === "retry" ? [{ issue: 43 }] : []),
    ];
    for (const extra of extras) {
      await assert.rejects(
        service.complete(
          id,
          {
            leaseId: execution.lease.id,
            result: {
              success: true,
              action: resultAction,
              changes: { ...baseline, ...extra },
              logs: [],
              evidence: diagnosticEvidence,
            },
          },
          worker,
        ),
        errorCode("UNAPPROVED_CHANGE"),
      );
    }
    assert.equal(entry(await service.snapshot(), id).status.status, "running");
  });
}
