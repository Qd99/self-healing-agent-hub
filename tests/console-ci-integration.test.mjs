import test from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdtemp, mkdir, writeFile, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHealingService } from "../apps/healing-hub/src/console-service.mjs";
const manager = { id: "manager", name: "Manager" },
  worker = { id: "worker", name: "Worker" },
  base = "a".repeat(40);
const integrationsConfig = {
  jenkins: {
    enabled: true,
    sourceId: "ci",
    generation: "1",
    baseUrl: "https://ci.example/",
    jobSegments: ["test"],
    repo: "owner/repo",
    branch: "main",
    scmBranch: "origin/main",
    scmRemoteUrls: ["https://github.com/owner/repo.git"],
  },
  githubVerification: {
    enabled: true,
    tokenEnv: "TOKEN",
    requiredStatusContexts: ["tests"],
    trustedStatusCreators: ["ci[bot]"],
  },
};
const build = {
  number: 7,
  building: false,
  result: "FAILURE",
  actions: [
    {
      _class: "hudson.plugins.git.util.BuildData",
      remoteUrls: integrationsConfig.jenkins.scmRemoteUrls,
      lastBuiltRevision: {
        SHA1: base,
        branch: [{ name: "origin/main", SHA1: base }],
      },
      buildsByBranchName: {
        "origin/main": {
          buildNumber: 7,
          revision: {
            SHA1: base,
            branch: [{ name: "origin/main", SHA1: base }],
          },
          marked: { SHA1: base, branch: [{ name: "origin/main", SHA1: base }] },
        },
      },
    },
  ],
};
const proposal = {
  summary: "Fix test",
  submissionId: "submit-1",
  candidate: {
    version: 2,
    baseCommitSha: base,
    patchSha256: "b".repeat(64),
    artifactId: "b".repeat(64),
    treeSha: "c".repeat(40),
  },
  diff: [
    {
      path: "src/a.js",
      additions: 1,
      deletions: 0,
      lines: [{ type: "add", content: "ok" }],
    },
  ],
  evidence: {
    beforeState: {
      commitSha: base,
      summary: JSON.stringify([{ id: "tests", exitCode: 1 }]),
    },
    testsRun: ["tests"],
    checksPass: ["tests"],
    checksFail: [],
  },
};
const claim = {
  engineId: "fast",
  workerId: "stable",
  actions: ["create-pr"],
  sourceKinds: ["jenkins"],
  candidateVersions: [2],
  triageVersion: 1,
};
async function fixture(t, options = {}) {
  const rootDir = await mkdtemp(join(tmpdir(), "ci-hub-"));
  await mkdir(join(rootDir, "configs"));
  const config = {
    project: { id: "ci", repo: "owner/repo", defaultBranch: "main" },
    engines: { fast: { type: "pull-worker" } },
    safety: { requiredChecks: ["tests"] },
    triggers: { manual: { enabled: true } },
  };
  await writeFile(
    join(rootDir, "configs/healing-config.json"),
    JSON.stringify(config),
  );
  await writeFile(
    join(rootDir, "configs/healing-rules.json"),
    JSON.stringify({
      version: "1",
      rules: [
        {
          id: "ci",
          name: "CI",
          enabled: true,
          match: { taskType: "ci-failure" },
          processor: { engine: "fast", action: "create-pr", priority: "high" },
        },
      ],
    }),
  );
  const service = createHealingService({
    rootDir,
    integrationsConfig,
    integrationsEnv: { TOKEN: "secret" },
    integrationsFetch: async () => Response.json(build),
    ...options,
  });
  t.after(async () => {
    await service.close();
    await rm(rootDir, { recursive: true, force: true });
  });
  assert.equal(typeof service.importJenkinsBuild, "function");
  return { service, rootDir, config };
}
async function failedLessonFixture(t, maxBytes) {
  let time = Date.parse("2026-10-01T12:00:00Z");
  const f = await fixture(t, {
    integrationsEnv: { HUB_KNOWLEDGE_INJECTION: "1" },
    maxBytes,
    clock: () => new Date(time),
  });
  const { service, config } = f;
  const { taskId } = await service.importJenkinsBuild(
    { sourceId: "ci", buildNumber: 7 },
    manager,
  );
  const run = await service.claim(claim, worker);
  await service.complete(
    taskId,
    {
      leaseId: run.lease.id,
      workerId: "stable",
      result: {
        success: false,
        action: "failed",
        error: {
          code: "CHECK_FAILED",
          message: "check failed",
          retriable: true,
        },
      },
    },
    worker,
  );
  const body = {
    kind: "lesson",
    key: "build-cache",
    projectId: config.project.id,
    repo: config.project.repo,
    expectedVersion: 0,
    payload: {
      title: "Jenkins failure",
      statement: "Do not reuse a stale cache.",
      category: "dead-end",
      sourceTaskId: taskId,
      sourceRefs: ["https://ci.example/job/test/7/"],
      baselineSha: base,
      validFrom: new Date(time).toISOString(),
      validTo: new Date(time + 60000).toISOString(),
      status: "candidate",
      reviewNote: "",
    },
  };
  const save = (expectedVersion, payload = {}, extra = {}) =>
    service.saveWorkbenchRecord(
      {
        ...body,
        expectedVersion,
        payload: { ...body.payload, ...payload },
        ...extra,
      },
      manager,
    );
  const read = (history = false) =>
    service.workbenchRecords({ kind: "lesson", history });
  return { ...f, save, read, taskId, advance: (ms) => (time += ms) };
}

const approveLesson = {
  status: "approved",
  reviewNote: "Confirmed by the linked build",
};

test("approved dead ends reach a subsequent diagnostic claim only during their validity interval", async (t) => {
  const { service, save, read, taskId, advance } = await failedLessonFixture(t);
  const candidate = await save(0);
  assert.equal(candidate.record.version, 1);
  assert.equal((await read()).total, 0);
  const accepted = await save(1, approveLesson);
  assert.match(accepted.gitCommit, /^[a-f0-9]{40}$/);
  assert.deepEqual((await read()).items, [accepted.record]);
  const retry = async () => {
    const task = (await service.snapshot()).tasks[0];
    await service.taskAction(
      task.task.id,
      "retry",
      { expectedRevision: task.revision },
      manager,
    );
    return service.claim(claim, worker);
  };
  const run = await retry();
  const [lesson] = run.context.knowledge.items;
  assert.equal(lesson.contentDigest, accepted.record.digest);
  assert.equal(lesson.sourceTaskId, taskId);
  assert.equal(lesson.statement, accepted.record.payload.statement);
  await service.complete(
    run.task.task.id,
    {
      leaseId: run.lease.id,
      workerId: "stable",
      result: { success: false, action: "failed" },
    },
    worker,
  );
  advance(60000);
  assert.equal((await read()).total, 0);
  assert.equal((await read(true)).total, 2);
  assert.deepEqual((await retry()).context.knowledge.items, []);
});

test("lesson conflicts have one winner, a durable audit and an approval-based rollback", async (t) => {
  const { service, save, read } = await failedLessonFixture(t);
  const attempts = await Promise.allSettled([
    save(0),
    save(0, { statement: "alternate" }),
  ]);
  assert.equal(attempts.filter((a) => a.status === "fulfilled").length, 1);
  assert.equal(
    attempts.find((a) => a.status === "rejected").reason.code,
    "WORKBENCH_CONFLICT",
  );
  assert.ok(
    (await service.snapshot()).activity.some(
      (e) => e.action === "lesson-conflict",
    ),
  );
  const winner = (await read(true)).items[0].payload;
  const first = await save(1, { ...winner, ...approveLesson });
  const duplicate = await save(1, { ...winner, ...approveLesson });
  assert.equal(duplicate.gitCommit, first.gitCommit);
  await save(2, { statement: "Replace the cache key." });
  assert.deepEqual((await read()).items, [first.record]);
  await save(3, { statement: "Replace the cache key.", ...approveLesson });
  await save(4, winner);
  const rollback = await save(5, { ...winner, ...approveLesson });
  assert.notEqual(rollback.gitCommit, first.gitCommit);
  assert.equal((await read()).items[0].digest, first.record.digest);
  assert.equal((await read(true)).total, 6);
});

test("lessons require the same project, source, baseline, content and valid interval at approval", async (t) => {
  const { save, read } = await failedLessonFixture(t);
  await assert.rejects(save(0, approveLesson));
  for (const bad of [
    { sourceTaskId: "missing" },
    { baselineSha: "c".repeat(40) },
    { validTo: "2020-01-01T00:00:00.000Z" },
    { validFrom: "2026-02-30T00:00:00.000Z" },
    { sourceRefs: [] },
    { sourceRefs: ["http://example.test"] },
  ]) {
    await assert.rejects(save(0, bad));
  }
  for (const invalid of [
    { key: "../hidden" },
    { projectId: undefined },
    { repo: "other/repo" },
  ])
    await assert.rejects(save(0, {}, invalid));
  await save(0);
  await assert.rejects(save(1, { ...approveLesson, validTo: null }));
  assert.equal((await read()).total, 0);
  assert.equal((await read(true)).total, 1);
});

test("lesson approvals survive Git outage, replay and restart without duplicating history", async (t) => {
  const { service, rootDir, save, read } = await failedLessonFixture(t);
  const gitPath = join(rootDir, ".healing", "lesson-git");
  await writeFile(gitPath, "unavailable");
  await save(0);
  await assert.rejects(save(1, approveLesson), {
    status: 503,
    code: "LESSON_GIT_SYNC_FAILED",
  });
  assert.equal((await read(true)).total, 2);
  assert.equal(await readFile(gitPath, "utf8"), "unavailable");
  await rm(gitPath);
  const retried = await save(1, approveLesson);
  assert.equal(retried.duplicate, true);
  assert.match(retried.gitCommit, /^[a-f0-9]{40}$/);
  assert.equal((await read(true)).total, 2);
  await service.close();
  const resumed = createHealingService({
    rootDir,
    clock: () => new Date("2026-10-01T12:00:30Z"),
  });
  t.after(() => resumed.close());
  const current = await resumed.workbenchRecords({ kind: "lesson" });
  assert.deepEqual(current.items, [retried.record]);
});

test("lesson approval replay repairs history after a later candidate without changing it", async (t) => {
  const { rootDir, save, read } = await failedLessonFixture(t);
  const gitPath = join(rootDir, ".healing", "lesson-git");
  await writeFile(gitPath, "outage");
  await save(0);
  await assert.rejects(save(1, approveLesson), {
    code: "LESSON_GIT_SYNC_FAILED",
  });
  await save(2, { statement: "pending replacement" });
  await rm(gitPath);
  const repaired = await save(1, approveLesson);
  assert.match(repaired.gitCommit, /^[a-f0-9]{40}$/);
  assert.equal(repaired.record.version, 2);
  assert.equal(repaired.duplicate, true);
  assert.equal((await read(true)).total, 3);
  assert.deepEqual((await read()).items, [repaired.record]);
});

test("lesson replay identifies the matching Git commit even after another key advances HEAD", async (t) => {
  const { save } = await failedLessonFixture(t);
  await save(0);
  const a = await save(1, approveLesson);
  await save(0, {}, { key: "second" });
  const b = await save(1, approveLesson, { key: "second" });
  assert.notEqual(a.gitCommit, b.gitCommit);
  assert.equal((await save(1, approveLesson)).gitCommit, a.gitCommit);
});

test("lesson conflict traffic preserves capacity for authoritative task writes", async (t) => {
  const limit = 24000;
  const { service, save, taskId } = await failedLessonFixture(t, limit);
  await save(0);
  let full = false;
  for (let i = 0; i < 100; i++) {
    try {
      await save(0, { statement: "conflicting " + i });
      assert.fail("unexpected acceptance");
    } catch (e) {
      if (e.code === "WORKBENCH_FULL") {
        full = true;
        break;
      }
      assert.equal(e.code, "WORKBENCH_CONFLICT");
    }
  }
  assert.ok(full);
  const snapshot = await service.snapshot();
  assert.ok(snapshot.storage.usage.bytes.used <= limit * 0.85);
  await service.taskAction(
    taskId,
    "retry",
    { expectedRevision: snapshot.tasks[0].revision },
    manager,
  );
});

test("lesson source binding isolates projects sharing a repo and data directory", async (t) => {
  const { rootDir, config, save, read, service } = await failedLessonFixture(t);
  await save(0);
  await assert.rejects(save(0, { statement: "racing edit" }), {
    code: "WORKBENCH_CONFLICT",
  });
  assert.equal(
    (await service.snapshot()).activity.filter((e) =>
      e.message.includes("build-cache"),
    ).length,
    2,
  );
  const file = join(rootDir, "configs/healing-config.json");
  await writeFile(
    file,
    JSON.stringify({
      ...config,
      project: { ...config.project, id: "another" },
    }),
  );
  assert.equal((await read(true)).total, 0);
  assert.equal(
    (await service.snapshot()).activity.some((e) =>
      e.message.includes("build-cache"),
    ),
    false,
  );
  await assert.rejects(save(1, approveLesson), {
    code: "INVALID_WORKBENCH_RECORD",
  });
  await assert.rejects(save(0, {}, { projectId: "another" }), {
    code: "INVALID_WORKBENCH_RECORD",
  });
});

test("a scheduled lesson replaces the old version only from validFrom and cannot revive it at expiry", async (t) => {
  const { advance, save, read } = await failedLessonFixture(t);
  await save(0, { validTo: null });
  await save(1, { ...approveLesson, validTo: null });
  const next = {
    validFrom: "2026-10-01T12:00:20Z",
    statement: "Replace an obsolete fix",
  };
  await save(2, next);
  await save(3, { ...next, ...approveLesson });
  assert.equal((await read()).items[0].version, 2);
  advance(20000);
  assert.equal((await read()).items[0].version, 4);
  advance(40000);
  assert.equal((await read()).total, 0);
  assert.equal((await read(true)).total, 4);
});

async function approve(service, taskId) {
  for (const nodeId of ["code-review", "execution-auth"]) {
    const task = (await service.snapshot()).tasks[0];
    await service.decide(
      taskId,
      {
        expectedRevision: task.revision,
        round: 1,
        nodeId,
        decision: "approve",
        comment: "Reviewed",
      },
      manager,
    );
  }
}
async function completedFixture(t, options = {}) {
  const f = await fixture(t, options),
    { service } = f;
  const { taskId } = await service.importJenkinsBuild(
    { sourceId: "ci", buildNumber: 7 },
    manager,
  );
  const d = await service.claim(claim, worker);
  const ack = await service.proposal(
    taskId,
    { ...proposal, workerId: "stable", leaseId: d.lease.id },
    worker,
  );
  await approve(service, taskId);
  const e = await service.claim(claim, worker);
  if (options.cancelBeforeComplete) {
    const task = (await service.snapshot()).tasks[0];
    await service.taskAction(
      taskId,
      "cancel",
      { expectedRevision: task.revision },
      manager,
    );
  }
  const receipt = {
    workerId: "stable",
    leaseId: e.lease.id,
    proposalId: ack.proposal.id,
    contentHash: ack.proposal.contentHash,
    result: {
      success: true,
      action: "pr-created",
      changes: { files: ["src/a.js"], pr: 7, commit: "d".repeat(40) },
      evidence: proposal.evidence,
    },
  };
  await service.complete(taskId, receipt, worker);
  return { ...f, taskId, receipt, ack };
}
function githubFetch(id, { failure = false } = {}) {
  const pr = {
    number: 7,
    state: "open",
    merged: false,
    changed_files: 1,
    base: { sha: base, ref: "main", repo: { full_name: "owner/repo" } },
    head: {
      sha: "d".repeat(40),
      ref: `heal/${id}`,
      repo: { full_name: "owner/repo" },
    },
  };
  return async (url) =>
    Response.json(
      url.includes("/files?")
        ? [{ filename: "src/a.js" }]
        : url.includes("/statuses?")
          ? [
              {
                id: 1,
                context: "tests",
                state: failure ? "failure" : "success",
                updated_at: "2026-01-01T00:00:00Z",
                creator: { login: "ci[bot]" },
              },
            ]
          : url.includes("/commits/")
            ? {
                sha: "d".repeat(40),
                parents: [{ sha: base }],
                commit: { tree: { sha: "c".repeat(40) } },
              }
            : pr,
    );
}
const importRequest = { sourceId: "ci", buildNumber: 7 };

test("ten deliveries across two replicas and restart retain one task and one decision", async (t) => {
  const options = {
    integrationsEnv: { HEALING_SHARED_STATE: "1" },
    integrationsConfig,
    integrationsFetch: async () => Response.json(build),
  };
  const { service, rootDir } = await fixture(t, options);
  const second = createHealingService({ ...options, rootDir });
  const send = (replica) => replica.importJenkinsBuild(importRequest, manager);
  try {
    const results = await Promise.all(
      Array.from({ length: 10 }, (_, i) => send(i % 2 ? second : service)),
    );
    assert.equal(results.filter((r) => r.outcome === "created").length, 1);
    assert.equal(results.filter((r) => r.outcome === "duplicate").length, 9);
    assert.equal(new Set(results.map((r) => r.taskId)).size, 1);
    assert.deepEqual(
      results.map((r) => r.triggerEvent.count).sort((a, b) => a - b),
      [1, 2, 3, 4, 5, 6, 7, 8, 9, 10],
    );
    const { tasks, activity } = await second.snapshot();
    assert.equal(tasks.length, 1);
    assert.equal(tasks[0].revision, 1);
    assert.equal(tasks[0].triggerEvent.count, 10);
    assert.match(tasks[0].triggerEvent.fingerprint, /^[a-f0-9]{64}$/);
    assert.equal(
      activity.filter((e) => e.action === "repair-triage").length,
      1,
    );
    assert.equal(tasks[0].task.id, results[0].taskId);
    assert.equal(tasks[0].task.payload.context.source.triggerEvent, undefined);
  } finally {
    await second.close();
    await service.close();
  }
  const reopened = createHealingService({ ...options, rootDir });
  try {
    const prior = (await reopened.snapshot()).tasks[0];
    const hit = await send(reopened);
    assert.equal(hit.taskId, prior.task.id);
    assert.equal(hit.triggerEvent.count, 11);
    assert.equal(hit.triggerEvent.firstSeenAt, prior.triggerEvent.firstSeenAt);
    assert.ok(hit.triggerEvent.lastSeenAt >= prior.triggerEvent.lastSeenAt);
  } finally {
    await reopened.close();
  }
});

const day = 86_400_000;
const now = Date.UTC(2026, 11, 25);
for (const [label, age, recoveredBy, result, reason] of [
  ["expired", day + 1, null, "FAILURE", "jenkins.expired.v1"],
  ["recovered", 100, 8, "FAILURE", "jenkins.recovered.v1"],
  ["success", 100, null, "SUCCESS", "jenkins.recovered.v1"],
  ["boundary", day, 6, "FAILURE", null],
]) {
  test(`Jenkins completion window: ${label}`, async (t) => {
    const { service } = await fixture(t, {
      clock: () => new Date(now),
      integrationsFetch: async (url) =>
        Response.json(
          String(url).includes("?tree=")
            ? {
                lastStableBuild: recoveredBy && {
                  number: recoveredBy,
                  building: false,
                  result: "SUCCESS",
                },
              }
            : { ...build, result, timestamp: now - age - 300, duration: 300 },
        ),
    });
    const read = await service.importJenkinsBuild(importRequest, manager);
    assert.equal(read.outcome, reason ? "ignored" : "created");
    assert.equal(read.snapshot.tasks.length, reason ? 0 : 1);
    if (reason) {
      assert.equal(read.taskId, undefined);
      const records = read.snapshot.activity.filter((e) => e.ruleId === reason);
      assert.equal(records.length, 1);
      assert.match(records[0].message, /#7/);
      assert.equal((await service.claim(claim, worker)).task, null);
    }
  });
}

test("late deliveries retain the original task link without reopening it or hiding source conflicts", async (t) => {
  let time = now;
  const data = { ...structuredClone(build), timestamp: now };
  const { service } = await fixture(t, {
    clock: () => new Date(time),
    integrationsFetch: async (url) =>
      Response.json(
        String(url).includes("?tree=") ? { lastStableBuild: null } : data,
      ),
  });
  const send = () => service.importJenkinsBuild(importRequest, manager);
  const { taskId, snapshot } = await send();
  await service.taskAction(
    taskId,
    "cancel",
    { expectedRevision: snapshot.tasks[0].revision },
    manager,
  );
  time += day + 1;
  const late = await send();
  assert.equal(late.taskId, taskId);
  assert.equal(late.outcome, "duplicate");
  assert.equal(late.triggerEvent.count, 2);
  assert.equal(late.snapshot.tasks[0].status.status, "cancelled");
  assert.ok(
    late.snapshot.activity.some(
      (e) => e.ruleId === "jenkins.expired.v1" && e.taskId === taskId,
    ),
  );
  const action = data.actions[0];
  const branch = action.buildsByBranchName["origin/main"];
  for (const revision of [
    action.lastBuiltRevision,
    branch.revision,
    branch.marked,
  ]) {
    revision.SHA1 = revision.branch[0].SHA1 = "b".repeat(40);
  }
  await assert.rejects(send(), { code: "SOURCE_CONFLICT" });
  assert.equal((await service.snapshot()).tasks[0].triggerEvent.count, 2);
});

test("a lost import response does not double count the same delivery or stale warning", async (t) => {
  let success = false;
  const { service } = await fixture(t, {
    integrationsFetch: async () =>
      Response.json(success ? { ...build, result: "SUCCESS" } : build),
  });
  const send = (requestId) =>
    service.importJenkinsBuild({ ...importRequest, requestId }, manager);
  const first = await send("original");
  assert.equal((await send("original")).triggerEvent.count, 1);
  assert.equal((await send("new")).triggerEvent.count, 2);
  assert.equal((await send("new")).taskId, first.taskId);
  assert.equal((await service.snapshot()).tasks[0].triggerEvent.count, 2);
  success = true;
  await send("success");
  const { snapshot } = await send("success");
  assert.equal(
    snapshot.activity.filter((e) => e.ruleId === "jenkins.recovered.v1").length,
    1,
  );
});

test("a late recovery read cannot reopen an event suppressed by a second replica", async (t) => {
  const seen = Promise.withResolvers(),
    old = Promise.withResolvers();
  const options = {
    integrationsConfig,
    integrationsEnv: { HEALING_SHARED_STATE: "1" },
    clock: () => new Date(now),
    integrationsFetch: async (url) => {
      if (!String(url).includes("?tree="))
        return Response.json({ ...build, timestamp: now });
      seen.resolve();
      return old.promise;
    },
  };
  const { service, rootDir } = await fixture(t, options);
  const second = createHealingService({
    ...options,
    rootDir,
    integrationsFetch: async (url) =>
      Response.json(
        String(url).includes("?tree=")
          ? {
              lastStableBuild: {
                number: 8,
                building: false,
                result: "SUCCESS",
              },
            }
          : { ...build, timestamp: now },
      ),
  });
  t.after(() => second.close());
  const pending = service.importJenkinsBuild(importRequest, manager);
  await seen.promise;
  try {
    const fresh = await second.importJenkinsBuild(importRequest, manager);
    assert.equal(fresh.outcome, "ignored");
  } finally {
    old.resolve(Response.json({ lastStableBuild: null }));
  }
  assert.equal((await pending).outcome, "ignored");
  assert.equal((await second.claim(claim, worker)).task, null);
  assert.equal((await service.snapshot()).tasks.length, 0);
});

test("a replica importing #9 remembers #8 even when #7 later reports #6", async (t) => {
  const waiting = Promise.withResolvers();
  const resume = Promise.withResolvers();
  const stable = (number) =>
    Response.json({
      lastStableBuild: { number, building: false, result: "SUCCESS" },
    });
  const options = {
    integrationsConfig,
    integrationsEnv: { HEALING_SHARED_STATE: "1" },
    clock: () => new Date(now),
  };
  const { service, rootDir } = await fixture(t, {
    ...options,
    integrationsFetch: async (url) => {
      if (!url.includes("?tree="))
        return Response.json({ ...build, timestamp: now });
      waiting.resolve();
      await resume.promise;
      return stable(6);
    },
  });
  const newer = structuredClone(build);
  newer.number = newer.actions[0].buildsByBranchName[
    "origin/main"
  ].buildNumber = 9;
  const second = createHealingService({
    rootDir,
    ...options,
    integrationsFetch: async (url) =>
      url.includes("?tree=")
        ? stable(8)
        : Response.json({ ...newer, timestamp: now }),
  });
  t.after(() => second.close());
  const pending = service.importJenkinsBuild(importRequest, manager);
  await waiting.promise;
  try {
    const fresh = await second.importJenkinsBuild(
      { sourceId: "ci", buildNumber: 9 },
      manager,
    );
    assert.equal(fresh.outcome, "created");
  } finally {
    resume.resolve();
  }
  assert.equal((await pending).outcome, "ignored");
  assert.equal(
    (await service.importJenkinsBuild(importRequest, manager)).outcome,
    "ignored",
  );
  const { tasks, activity } = await second.snapshot();
  assert.deepEqual(
    tasks.map((row) => row.task.payload.context.source.buildNumber),
    [9],
  );
  const ignored = activity.filter((row) => row.action === "trigger-ignored");
  assert.equal(ignored.length, 2);
  for (const event of ignored) {
    assert.equal(event.ruleId, "jenkins.recovered.v1");
    assert.match(event.message, /#7.*#8/);
  }
});

test("a recovery suppresses older failures only under the same SCM binding", async (t) => {
  const options = structuredClone(integrationsConfig);
  const failure = structuredClone(build);
  const { service } = await fixture(t, {
    integrationsConfig: options,
    clock: () => new Date(now),
    integrationsFetch: async (url) => {
      if (url.includes("?tree="))
        return Response.json({ lastStableBuild: null });
      if (url.includes("/8/"))
        return Response.json({
          number: 8,
          building: false,
          result: "SUCCESS",
          timestamp: now,
        });
      return Response.json({ ...failure, timestamp: now });
    },
  });
  await service.importJenkinsBuild({ sourceId: "ci", buildNumber: 8 }, manager);
  const before = await service.importJenkinsBuild(importRequest, manager);
  assert.equal(before.outcome, "ignored");
  assert.match(before.message, /#7.*#8/);

  options.jenkins.scmRemoteUrls = ["https://mirror.example/owner/repo.git"];
  failure.actions[0].remoteUrls = options.jenkins.scmRemoteUrls;
  const after = await service.importJenkinsBuild(importRequest, manager);
  assert.equal(after.outcome, "created");
  assert.equal(after.snapshot.tasks.length, 1);
  assert.equal(
    after.snapshot.tasks[0].task.payload.context.source.buildNumber,
    7,
  );
});

for (const evidence of ["recovery", "receipt"]) {
  test(`reordering SCM aliases preserves the Jenkins ${evidence}`, async (t) => {
    const options = structuredClone(integrationsConfig);
    const urls = options.jenkins.scmRemoteUrls;
    urls.push("https://mirror.example/owner/repo.git");
    const failure = structuredClone(build);
    failure.actions[0].remoteUrls = [...urls];
    let reads = 0;
    const { service } = await fixture(t, {
      integrationsConfig: options,
      clock: () => new Date(now),
      integrationsFetch: async (url) => {
        reads++;
        if (url.includes("?tree="))
          return Response.json({ lastStableBuild: null });
        return Response.json(
          url.includes("/8/")
            ? { number: 8, building: false, result: "SUCCESS", timestamp: now }
            : { ...failure, timestamp: now },
        );
      },
    });
    const success = { sourceId: "ci", buildNumber: 8, requestId: "stable" };
    const receipt = await service.importJenkinsBuild(success, manager);
    options.jenkins.scmRemoteUrls = Object.freeze([...urls].reverse());
    if (evidence === "receipt") {
      assert.deepEqual(
        await service.importJenkinsBuild(success, manager),
        receipt,
      );
      assert.equal(reads, 1);
    } else {
      const result = await service.importJenkinsBuild(importRequest, manager);
      assert.equal(result.outcome, "ignored");
      assert.match(result.message, /#7.*#8/);
      assert.equal(result.snapshot.tasks.length, 0);
    }
  });
}

test("a future success cannot suppress a real failure or leave recovery evidence", async (t) => {
  const { service } = await fixture(t, {
    clock: () => new Date(now),
    integrationsFetch: async (url) => {
      if (url.includes("?tree="))
        return Response.json({ lastStableBuild: null });
      return Response.json(
        url.includes("/8/")
          ? {
              number: 8,
              building: false,
              result: "SUCCESS",
              timestamp: now,
              duration: 1,
            }
          : { ...build, timestamp: now },
      );
    },
  });
  await assert.rejects(
    service.importJenkinsBuild({ sourceId: "ci", buildNumber: 8 }, manager),
    { code: "UPSTREAM_UNAVAILABLE" },
  );
  const result = await service.importJenkinsBuild(importRequest, manager);
  assert.equal(result.outcome, "created");
  assert.equal(
    result.snapshot.activity.some((e) => e.action === "trigger-ignored"),
    false,
  );
});

for (const [phase, readAt, lockedAt, expectedQueries] of [
  ["under the shared lock", now, now + 1, 1],
  ["before a clock rollback", now + 1, now - 1, 0],
]) {
  test(`a failure expired ${phase} stays ignored`, async (t) => {
    let queries = 0;
    const { service, rootDir } = await fixture(t, {
      integrationsEnv: { HEALING_SHARED_STATE: "1" },
      clock: () =>
        new Date(
          existsSync(join(rootDir, ".healing/console-state.lock"))
            ? lockedAt
            : readAt,
        ),
      integrationsFetch: async (url) => {
        if (!url.includes("?tree="))
          return Response.json({ ...build, timestamp: now - day });
        queries++;
        return Response.json({ lastStableBuild: null });
      },
    });
    const result = await service.importJenkinsBuild(importRequest, manager);
    assert.equal(queries, expectedQueries);
    assert.equal(result.outcome, "ignored");
    assert.equal(result.snapshot.tasks.length, 0);
    const event = result.snapshot.activity[0];
    assert.equal(event.ruleId, "jenkins.expired.v1");
    assert.equal(event.at, new Date(lockedAt).toISOString());
  });
}

test("persisted receipts replay offline by actor, request and Jenkins binding", async (t) => {
  const options = structuredClone(integrationsConfig);
  let data = build;
  const { service, rootDir } = await fixture(t, {
    integrationsConfig: options,
    clock: () => new Date(now),
    integrationsFetch: async () => Response.json(data),
  });
  const send = (target, requestId, actor = manager, fields = {}) =>
    target.importJenkinsBuild(
      { ...importRequest, requestId, ...fields },
      actor,
    );
  const created = await send(service, "first");
  const duplicate = await send(service, "second");
  data = { ...build, result: "SUCCESS" };
  const success = await send(service, "success");
  data = { ...build, actions: [] };
  const unsupported = { code: "SCM_PROVENANCE_UNSUPPORTED" };
  await assert.rejects(send(service, "unverified"), unsupported);
  const before = await service.snapshot();
  await service.close();
  let reads = 0;
  const reopened = createHealingService({
    rootDir,
    integrationsConfig: options,
    integrationsFetch: async () => {
      reads++;
      return new Response(null, { status: 503 });
    },
  });
  t.after(() => reopened.close());
  for (const [id, receipt] of [
    ["first", created],
    ["second", duplicate],
    ["success", success],
  ]) {
    const replay = await send(reopened, id);
    assert.deepEqual(replay, { ...receipt, snapshot: replay.snapshot });
    assert.equal(replay.snapshot.revision, before.revision);
    assert.equal(replay.snapshot.tasks[0].triggerEvent.count, 2);
  }
  await assert.rejects(send(reopened, "unverified"), unsupported);
  const conflict = { code: "IDEMPOTENCY_CONFLICT" };
  await assert.rejects(
    send(reopened, "first", manager, { buildNumber: 8 }),
    conflict,
  );
  await assert.rejects(
    send(reopened, "first", manager, { sourceId: "other" }),
    { code: "SOURCE_UNAVAILABLE" },
  );
  assert.equal(reads, 0);
  await assert.rejects(
    send(reopened, "first", { id: "other", name: manager.name }),
    { code: "UPSTREAM_UNAVAILABLE" },
  );
  assert.equal(reads, 1);
  options.jenkins.scmBranch = "origin/replaced";
  await assert.rejects(send(reopened, "first"), conflict);
  options.jenkins.scmBranch = integrationsConfig.jenkins.scmBranch;
  options.jenkins.generation = "2";
  await assert.rejects(send(reopened, "first"), conflict);
  await assert.rejects(send(reopened, "unverified"), conflict);
  assert.equal(reads, 1);
  assert.equal((await reopened.snapshot()).revision, before.revision);
});

test("legacy task and success receipts replay from the original evidence fingerprint", async (t) => {
  const { service, rootDir } = await fixture(t, {
    integrationsFetch: async (url) =>
      Response.json(
        url.includes("/8/")
          ? { number: 8, building: false, result: "SUCCESS" }
          : build,
      ),
  });
  const send = (target, buildNumber) =>
    target.importJenkinsBuild(
      { sourceId: "ci", buildNumber, requestId: "legacy-" + buildNumber },
      manager,
    );
  const task = await send(service, 7);
  const recovery = await send(service, 8);
  await service.close();
  const file = join(rootDir, ".healing/console-state.json");
  const state = JSON.parse(await readFile(file, "utf8"));
  for (const request of state.requests) delete request.replayKey;
  await writeFile(file, JSON.stringify(state));
  const reopened = createHealingService({
    rootDir,
    integrationsConfig,
    integrationsFetch: async () => new Response(null, { status: 503 }),
  });
  t.after(() => reopened.close());
  assert.equal((await send(reopened, 7)).taskId, task.taskId);
  assert.equal((await send(reopened, 8)).message, recovery.message);
  assert.equal(
    (await reopened.snapshot()).revision,
    recovery.snapshot.revision,
  );
});

test("changing SCM while a build is in flight cannot bind its receipt to the new source", async (t) => {
  const options = structuredClone(integrationsConfig);
  const { service } = await fixture(t, {
    integrationsConfig: options,
    integrationsFetch: async () => {
      options.jenkins.scmRemoteUrls = ["https://git.example/other.git"];
      return Response.json(build);
    },
  });
  await assert.rejects(
    service.importJenkinsBuild(
      { ...importRequest, requestId: "moved" },
      manager,
    ),
    { code: "JENKINS_SOURCE_CHANGED" },
  );
  const snapshot = await service.snapshot();
  assert.equal(snapshot.tasks.length, 0);
  assert.equal(snapshot.storage.usage.requests.used, 0);
});

test("concurrent imports with the same requestId still check the observed commit", async (t) => {
  const pending = Promise.withResolvers();
  const resume = Promise.withResolvers();
  let first = true;
  const { service } = await fixture(t, {
    integrationsFetch: async () => {
      if (!first) return Response.json(build);
      first = false;
      pending.resolve();
      await resume.promise;
      return new Response(
        JSON.stringify(build).replaceAll(base, "b".repeat(40)),
      );
    },
  });
  const send = () =>
    service.importJenkinsBuild(
      { ...importRequest, requestId: "race" },
      manager,
    );
  const late = send();
  await pending.promise;
  try {
    assert.equal((await send()).outcome, "created");
  } finally {
    resume.resolve();
  }
  await assert.rejects(late, { code: "IDEMPOTENCY_CONFLICT" });
  assert.equal((await service.snapshot()).tasks[0].triggerEvent.count, 1);
});

test("a proven expired failure is audited without relying on recovery availability", async (t) => {
  let calls = 0;
  const { service } = await fixture(t, {
    clock: () => new Date(now),
    integrationsFetch: async () =>
      ++calls === 1
        ? Response.json({ ...build, timestamp: now - day - 1 })
        : new Response(null, { status: 503 }),
  });
  const result = await service.importJenkinsBuild(importRequest, manager);
  assert.equal(calls, 1);
  assert.equal(result.outcome, "ignored");
  assert.equal(result.snapshot.tasks.length, 0);
  assert.equal(result.snapshot.activity[0].ruleId, "jenkins.expired.v1");
});

test("legacy workers cannot claim Jenkins work even with v2 candidates", async (t) => {
  const { service } = await fixture(t);
  await service.importJenkinsBuild(importRequest, manager);
  for (const triageVersion of [undefined, "1", 2]) {
    const response = await service.claim({ ...claim, triageVersion }, worker);
    assert.equal(response.task, null);
    assert.equal(response.reason, "TRIAGE_VERSION_REQUIRED");
  }
  assert.equal((await service.claim(claim, worker)).lease.phase, "diagnose");
});

test("Jenkins proposal requires a complete, reproduced baseline with no abnormal exits", async (t) => {
  const { service } = await fixture(t);
  const { taskId } = await service.importJenkinsBuild(importRequest, manager);
  const { lease } = await service.claim(claim, worker);
  for (const summary of [
    undefined,
    "noise",
    "[]",
    ...[0, 125, 137, 255, -1, "1"].map((exitCode) =>
      JSON.stringify([{ id: "tests", exitCode }]),
    ),
    JSON.stringify([{ id: "other", exitCode: 1 }]),
    JSON.stringify([
      { id: "tests", exitCode: 1 },
      { id: "tests", exitCode: 137 },
    ]),
  ]) {
    await assert.rejects(
      service.proposal(
        taskId,
        {
          ...proposal,
          leaseId: lease.id,
          evidence: {
            ...proposal.evidence,
            beforeState: { commitSha: base, summary },
          },
        },
        worker,
      ),
      { code: "EVIDENCE_REQUIRED" },
    );
  }
  assert.equal((await service.snapshot()).tasks[0].proposal, undefined);
  await service.proposal(taskId, { ...proposal, leaseId: lease.id }, worker);
});

test("a baseline from another commit cannot authorize repair", async (t) => {
  const { service } = await fixture(t);
  const { taskId } = await service.importJenkinsBuild(importRequest, manager);
  const { lease } = await service.claim(claim, worker);
  for (const commitSha of [undefined, "d".repeat(40)]) {
    const beforeState = { ...proposal.evidence.beforeState, commitSha };
    await assert.rejects(
      service.proposal(
        taskId,
        {
          ...proposal,
          leaseId: lease.id,
          evidence: { ...proposal.evidence, beforeState },
        },
        worker,
      ),
      { code: "EVIDENCE_REQUIRED" },
    );
  }
  assert.equal((await service.snapshot()).tasks[0].proposal, undefined);
});

for (const phase of ["diagnose", "review", "execute"]) {
  test(`legacy Jenkins ${phase} cannot advance without a triage decision`, async (t) => {
    const { service, rootDir } = await fixture(t);
    const { taskId } = await service.importJenkinsBuild(importRequest, manager);
    const { lease } = await service.claim(claim, worker);
    if (phase !== "diagnose")
      await service.proposal(
        taskId,
        { ...proposal, leaseId: lease.id },
        worker,
      );
    if (phase === "execute") await approve(service, taskId);
    await service.close();
    const path = join(rootDir, ".healing/console-state.json");
    const state = JSON.parse(await readFile(path, "utf8"));
    delete state.tasks[0].findings;
    await writeFile(path, JSON.stringify(state));
    const reopened = createHealingService({ rootDir });
    t.after(() => reopened.close());
    if (phase === "diagnose")
      await assert.rejects(
        reopened.proposal(taskId, { ...proposal, leaseId: lease.id }, worker),
        { code: "EVIDENCE_REQUIRED" },
      );
    if (phase === "review") {
      const [task] = (await reopened.snapshot()).tasks;
      await assert.rejects(
        reopened.decide(
          taskId,
          {
            decision: "resubmit",
            comment: "review",
            expectedRevision: task.revision,
            round: task.approvalFlow.round,
          },
          manager,
        ),
        { status: 409 },
      );
      await assert.rejects(approve(reopened, taskId), {
        code: "EVIDENCE_REQUIRED",
      });
    }
    assert.equal((await reopened.claim(claim, worker)).task, null);
    if (phase === "execute")
      assert.equal(
        (await reopened.snapshot()).tasks[0].result.error.code,
        "TRIAGE_MANUAL_REQUIRED",
      );
  });
}

test("an unclaimable Jenkins retry route never creates a repair task", async (t) => {
  const { service, rootDir } = await fixture(t);
  const { taskId } = await service.importJenkinsBuild(importRequest, manager);
  const { snapshot } = await service.taskAction(
    taskId,
    "cancel",
    { expectedRevision: 1 },
    manager,
  );
  const path = join(rootDir, "configs/healing-rules.json");
  const saved = JSON.parse(await readFile(path, "utf8"));
  saved.rules[0].processor.action = "retry";
  await writeFile(path, JSON.stringify(saved));
  await assert.rejects(
    service.taskAction(
      taskId,
      "retry",
      { expectedRevision: snapshot.tasks[0].revision },
      manager,
    ),
    { code: "INVALID_ROUTE" },
  );
  assert.equal((await service.snapshot()).tasks.length, 1);
});

test("malformed SCM branch entries never create a task and require manual triage", async (t) => {
  const malformed = structuredClone(build);
  malformed.actions[0].lastBuiltRevision.branch = [null];
  const { service } = await fixture(t, {
    integrationsFetch: async () => Response.json(malformed),
  });
  await assert.rejects(service.importJenkinsBuild(importRequest, manager), {
    code: "SCM_PROVENANCE_UNSUPPORTED",
  });
  const snapshot = await service.snapshot();
  assert.equal(snapshot.tasks.length, 0);
  assert.equal(snapshot.activity[0].ruleId, "jenkins.unverified-source.v1");
});

test("failure receipts retain the Worker rule even when no candidate is returned", async (t) => {
  const { service } = await fixture(t);
  const { taskId } = await service.importJenkinsBuild(importRequest, manager);
  const { lease } = await service.claim(claim, worker);
  await service.complete(
    taskId,
    {
      leaseId: lease.id,
      result: {
        success: false,
        action: "failed",
        error: { code: "MODEL_NO_CANDIDATE", message: "none" },
        evidence: { beforeState: proposal.evidence.beforeState },
      },
    },
    worker,
  );
  assert.equal(
    (await service.snapshot()).activity[0].ruleId,
    "worker.baseline-reproduced.v1",
  );
});

test("a verified Jenkins failure is triaged once, retained across restart and attached to retries", async (t) => {
  const { service, rootDir } = await fixture(t);
  const created = await service.importJenkinsBuild(importRequest, manager);
  const { taskId } = created;
  const expected = [
    {
      ruleId: "jenkins.verified-failure.v1",
      type: "ci-failure",
      confidence: "high",
      repairability: "requires-reproduction",
      evidence: {
        eventId: created.snapshot.tasks[0].task.payload.context.source.eventId,
        commitSha: base,
        buildNumber: 7,
        result: "FAILURE",
      },
    },
  ];
  assert.deepEqual(created.snapshot.tasks[0].findings, expected);
  const duplicate = await service.importJenkinsBuild(importRequest, manager);
  assert.equal(duplicate.taskId, taskId);
  const decisions = duplicate.snapshot.activity.filter(
    (e) => e.action === "repair-triage",
  );
  assert.equal(decisions.length, 1);
  assert.equal(decisions[0].ruleId, expected[0].ruleId);
  assert.equal(decisions[0].taskId, taskId);
  await service.close();
  const reopened = createHealingService({ rootDir });
  t.after(() => reopened.close());
  const before = (await reopened.snapshot()).tasks[0];
  assert.deepEqual(before.findings, expected);
  await reopened.taskAction(
    taskId,
    "cancel",
    { expectedRevision: before.revision },
    manager,
  );
  const original = (await reopened.snapshot()).tasks[0];
  const retry = await reopened.taskAction(
    taskId,
    "retry",
    { expectedRevision: original.revision },
    manager,
  );
  const leased = await reopened.claim(claim, worker);
  assert.equal(leased.task.task.id, retry.taskId);
  assert.deepEqual(leased.task.findings, expected);
  assert.equal(
    retry.snapshot.activity.filter((e) => e.action === "repair-triage").length,
    2,
  );
});

test("an ambiguous SCM result gets a manual audit without a repair lease", async (t) => {
  const { service } = await fixture(t, {
    integrationsFetch: async () => Response.json({ ...build, actions: [] }),
  });
  await assert.rejects(service.importJenkinsBuild(importRequest, manager), {
    code: "SCM_PROVENANCE_UNSUPPORTED",
  });
  const snapshot = await service.snapshot();
  assert.deepEqual(snapshot.tasks, []);
  assert.equal((await service.claim(claim, worker)).task, null);
  assert.equal(snapshot.activity[0]?.ruleId, "jenkins.unverified-source.v1");
  assert.match(snapshot.activity[0].message, /人工/);
});

test("without reproducible checks, a verified build waits for manual review without model work", async (t) => {
  const { service, rootDir, config } = await fixture(t);
  const path = join(rootDir, "configs/healing-config.json");
  await writeFile(
    path,
    JSON.stringify({ ...config, safety: { requiredChecks: [] } }),
  );
  const { taskId, snapshot } = await service.importJenkinsBuild(
    importRequest,
    manager,
  );
  assert.equal((await service.claim(claim, worker)).task, null);
  const task = snapshot.tasks[0];
  assert.equal(task.findings[0].confidence, "low");
  assert.equal(task.findings[0].repairability, "manual");
  assert.equal(task.result.error.code, "TRIAGE_MANUAL_REQUIRED");
  assert.match(task.status.message, /人工/);
  assert.ok(
    snapshot.activity.some(
      (e) => e.taskId === taskId && e.ruleId === "jenkins.no-checks.v1",
    ),
  );
  await writeFile(path, JSON.stringify(config));
  const retry = await service.taskAction(
    taskId,
    "retry",
    { expectedRevision: task.revision },
    manager,
  );
  assert.equal((await service.claim(claim, worker)).task.task.id, retry.taskId);
});

test("unrelated manual input cannot inject a repair decision or receive the Jenkins lease", async (t) => {
  const { service } = await fixture(t);
  const made = await service.trigger(
    {
      title: "manual",
      type: "ci-failure",
      priority: "high",
      findings: [{ ruleId: "forged" }],
      trustedSource: build,
    },
    manager,
  );
  assert.equal(made.snapshot.tasks[0].findings, undefined);
  assert.equal((await service.claim(claim, worker)).task, null);
});

test("a stored decision inconsistent with its verified source cannot authorize a claim", async (t) => {
  const { service, rootDir } = await fixture(t);
  await service.importJenkinsBuild(importRequest, manager);
  await service.close();
  const path = join(rootDir, ".healing/console-state.json");
  const saved = JSON.parse(await readFile(path, "utf8"));
  saved.tasks[0].findings = [{ ruleId: "unrelated" }];
  await writeFile(path, JSON.stringify(saved));
  const reopened = createHealingService({ rootDir });
  t.after(() => reopened.close());
  await assert.rejects(reopened.claim(claim, worker), {
    code: "STORE_INVALID",
  });
});

test("replaying one unverified import records a single warning without hiding another request", async (t) => {
  const { service } = await fixture(t, {
    integrationsFetch: async () => Response.json({ ...build, actions: [] }),
  });
  for (const requestId of ["same", "same", "another"]) {
    await assert.rejects(
      service.importJenkinsBuild({ ...importRequest, requestId }, manager),
      { code: "SCM_PROVENANCE_UNSUPPORTED" },
    );
  }
  assert.equal(
    (await service.snapshot()).activity.filter(
      (e) => e.ruleId === "jenkins.unverified-source.v1",
    ).length,
    2,
  );
});

test("polling a held untriageable task never bumps its revision twice", async (t) => {
  const { service, rootDir } = await fixture(t);
  await service.importJenkinsBuild(importRequest, manager);
  await service.close();
  const file = join(rootDir, ".healing/console-state.json");
  const state = JSON.parse(await readFile(file, "utf8"));
  state.tasks[0].safety.requiredChecks = [];
  delete state.tasks[0].findings;
  await writeFile(file, JSON.stringify(state));
  const reopened = createHealingService({ rootDir });
  t.after(() => reopened.close());
  assert.equal((await reopened.claim(claim, worker)).task, null);
  const first = (await reopened.snapshot()).tasks[0];
  assert.equal(first.status.status, "failed");
  assert.equal((await reopened.claim(claim, worker)).task, null);
  assert.equal((await reopened.snapshot()).tasks[0].revision, first.revision);
});

test("a malformed build action list is audited as missing provenance", async (t) => {
  const { service } = await fixture(t, {
    integrationsFetch: async () => Response.json({ ...build, actions: {} }),
  });
  await assert.rejects(service.importJenkinsBuild(importRequest, manager), {
    code: "SCM_PROVENANCE_UNSUPPORTED",
  });
  assert.equal(
    (await service.snapshot()).activity[0].ruleId,
    "jenkins.unverified-source.v1",
  );
});

test("a legacy pending build is triaged at claim and abnormal execution keeps its manual reason", async (t) => {
  const { service, rootDir } = await fixture(t);
  const { taskId } = await service.importJenkinsBuild(importRequest, manager);
  await service.close();
  const file = join(rootDir, ".healing/console-state.json");
  const saved = JSON.parse(await readFile(file, "utf8"));
  delete saved.tasks[0].findings;
  saved.activity = saved.activity.filter((e) => e.action !== "repair-triage");
  await writeFile(file, JSON.stringify(saved));
  const restored = createHealingService({ rootDir });
  t.after(() => restored.close());
  const leased = await restored.claim(claim, worker);
  assert.equal(leased.task.findings[0].ruleId, "jenkins.verified-failure.v1");
  const body = {
    leaseId: leased.lease.id,
    result: {
      action: "failed",
      success: false,
      error: { code: "TRIAGE_MANUAL_REQUIRED", message: "private output" },
    },
  };
  await restored.complete(taskId, body, worker);
  await restored.complete(taskId, body, worker);
  const snapshot = await restored.snapshot();
  assert.equal(snapshot.tasks[0].status.status, "failed");
  assert.match(snapshot.tasks[0].status.message, /人工/);
  assert.equal(
    snapshot.activity.filter(
      (e) => e.ruleId === "worker.baseline-execution-error.v1",
    ).length,
    1,
  );
  assert.equal(
    JSON.stringify(snapshot.activity).includes("private output"),
    false,
  );
});

test("atomic import, trusted source retention and retry despite changed project", async (t) => {
  const { service, rootDir, config } = await fixture(t);
  const results = await Promise.all([
    service.importJenkinsBuild({ sourceId: "ci", buildNumber: 7 }, manager),
    service.importJenkinsBuild(
      { sourceId: "ci", buildNumber: 7 },
      { id: "other", name: "Other" },
    ),
  ]);
  assert.deepEqual(results.map((r) => r.outcome).sort(), [
    "created",
    "duplicate",
  ]);
  const id = results[0].taskId;
  let task = (await service.snapshot()).tasks[0];
  assert.equal(task.task.payload.context.commitSha, base);
  assert.equal(task.task.payload.context.source.eventId.length, 64);
  await service.taskAction(
    id,
    "cancel",
    { expectedRevision: task.revision },
    manager,
  );
  await writeFile(
    join(rootDir, "configs/healing-config.json"),
    JSON.stringify({
      ...config,
      project: { ...config.project, repo: "other/repo" },
    }),
  );
  task = (await service.snapshot()).tasks[0];
  await service.taskAction(
    id,
    "retry",
    { expectedRevision: task.revision },
    manager,
  );
  const snapshot = await service.snapshot();
  assert.equal(snapshot.tasks[0].task.payload.repo, "owner/repo");
  assert.deepEqual(
    snapshot.tasks[0].task.payload.context.source,
    task.task.payload.context.source,
  );
  assert.equal(snapshot.integrations.jenkins.configured, true);
  assert.equal(snapshot.capabilities.verifyResult, true);
  const duplicate = await service.importJenkinsBuild(
    { sourceId: "ci", buildNumber: 7 },
    manager,
  );
  assert.equal(duplicate.taskId, id);
});
test("worker scope rejects another repo or branch before issuing a lease", async (t) => {
  const { service } = await fixture(t);
  const { taskId } = await service.importJenkinsBuild(
    { sourceId: "ci", buildNumber: 7 },
    manager,
  );
  for (const scope of [
    { repo: "other/repo", branch: "main" },
    { repo: "owner/repo", branch: "release" },
  ]) {
    assert.equal(
      (await service.claim({ ...claim, ...scope }, worker)).task,
      null,
    );
  }
  const matching = await service.claim(
    { ...claim, repo: "owner/repo", branch: "main" },
    worker,
  );
  assert.equal(matching.task.task.id, taskId);
  assert.equal(matching.lease.phase, "diagnose");
});
test("v2 filters phases, affinity, exact ACK replay and execution bindings", async (t) => {
  const { service } = await fixture(t);
  const { taskId } = await service.importJenkinsBuild(
    { sourceId: "ci", buildNumber: 7 },
    manager,
  );
  assert.equal(
    (await service.claim({ engineId: "fast", workerId: "legacy" }, worker))
      .task,
    null,
  );
  assert.equal(
    (await service.claim({ ...claim, actions: ["retry"] }, worker)).task,
    null,
  );
  assert.equal(
    (await service.claim({ ...claim, phases: ["execute"] }, worker)).task,
    null,
  );
  const leased = await service.claim(
    { ...claim, phases: ["diagnose"] },
    worker,
  );
  const body = { ...proposal, leaseId: leased.lease.id, workerId: "stable" };
  await assert.rejects(
    service.proposal(taskId, { ...body, workerId: "spoof" }, worker),
    { code: "WORKER_ID_MISMATCH" },
  );
  const ack = await service.proposal(taskId, body, worker);
  assert.equal(ack.proposal.version, 2);
  assert.equal(ack.snapshot, undefined);
  assert.deepEqual(await service.proposal(taskId, body, worker), ack);
  await assert.rejects(
    service.proposal(taskId, { ...body, summary: "conflict" }, worker),
    { code: "IDEMPOTENCY_CONFLICT" },
  );
  assert.equal(
    JSON.stringify((await service.snapshot()).tasks[0]).includes("submit-1"),
    false,
  );
  await approve(service, taskId);
  assert.equal(
    (await service.claim({ ...claim, phases: ["diagnose"] }, worker)).task,
    null,
  );
  assert.equal(
    (await service.claim({ ...claim, workerId: "different" }, worker)).task,
    null,
  );
  const exec = await service.claim(claim, worker);
  const complete = {
    workerId: "stable",
    leaseId: exec.lease.id,
    result: {
      success: true,
      action: "pr-created",
      changes: { files: ["src/a.js"], pr: 7, commit: "d".repeat(40) },
      evidence: proposal.evidence,
    },
  };
  await assert.rejects(service.complete(taskId, complete, worker), {
    code: "CANDIDATE_MISMATCH",
  });
  await service.complete(
    taskId,
    {
      ...complete,
      proposalId: ack.proposal.id,
      contentHash: ack.proposal.contentHash,
    },
    worker,
  );
  assert.equal((await service.snapshot()).tasks[0].status.status, "completed");
});
test("manual trigger cannot forge trusted Jenkins provenance", async (t) => {
  const { service } = await fixture(t);
  const forged = {
    kind: "jenkins",
    sourceId: "forged",
    eventId: "f".repeat(64),
    generation: "1",
    jobName: "fake",
    buildNumber: 7,
    buildUrl: "https://ci.example/fake",
    repo: "owner/repo",
    branch: "main",
    commitSha: base,
    result: "FAILURE",
    observedAt: new Date().toISOString(),
  };
  const result = await service.trigger(
    {
      title: "manual",
      type: "ci-failure",
      priority: "high",
      trustedSource: forged,
    },
    manager,
  );
  assert.equal(result.snapshot.tasks[0].task.payload.context.source, undefined);
});
test("lease determines v2 affinity without body workerId and ACK survives restart", async (t) => {
  const { service, rootDir } = await fixture(t);
  const { taskId } = await service.importJenkinsBuild(
    { sourceId: "ci", buildNumber: 7 },
    manager,
  );
  const lease = await service.claim(claim, worker);
  const body = { ...proposal, leaseId: lease.lease.id };
  const ack = await service.proposal(taskId, body, worker);
  await service.close();
  const reopened = createHealingService({
    rootDir,
    integrationsConfig,
    integrationsEnv: { TOKEN: "secret" },
    integrationsFetch: async () => Response.json(build),
  });
  t.after(() => reopened.close());
  assert.deepEqual(await reopened.proposal(taskId, body, worker), ack);
  assert.equal(
    (
      await reopened.importJenkinsBuild(
        { sourceId: "ci", buildNumber: 7 },
        { id: "new", name: "New" },
      )
    ).taskId,
    taskId,
  );
  await approve(reopened, taskId);
  assert.equal((await reopened.claim(claim, worker)).task.task.id, taskId);
});
test("verification executes outside lock and newest attempt fences reordered responses", async (t) => {
  let transport = async () => Response.json(build);
  const { service, taskId } = await completedFixture(t, {
    integrationsFetch: (...args) => transport(...args),
  });
  const success = githubFetch(taskId),
    failure = githubFetch(taskId, { failure: true });
  let release, started;
  const waiting = new Promise((r) => {
    started = r;
  });
  let first = true;
  transport = async (...args) => {
    if (first) {
      first = false;
      started();
      await new Promise((r) => {
        release = r;
      });
      return success(...args);
    }
    return failure(...args);
  };
  let task = (await service.snapshot()).tasks[0];
  const old = service.verifyResult(
    taskId,
    { expectedRevision: task.revision },
    manager,
  );
  await waiting;
  task = (await service.snapshot()).tasks[0];
  const latest = await service.verifyResult(
    taskId,
    { expectedRevision: task.revision },
    manager,
  );
  assert.equal(latest.verification.status, "failed");
  release();
  await old;
  assert.equal(
    (await service.snapshot()).tasks[0].verification.status,
    "failed",
  );
  assert.equal(
    JSON.stringify(await service.snapshot()).includes("verificationAttempt"),
    false,
  );
});
test("frozen verification policy ignores changed contexts and rejects client targets", async (t) => {
  let transport = async () => Response.json(build);
  const localConfig = structuredClone(integrationsConfig);
  const { service, taskId, rootDir } = await completedFixture(t, {
    integrationsConfig: localConfig,
    integrationsFetch: (...args) => transport(...args),
  });
  localConfig.githubVerification.requiredStatusContexts = ["new-policy"];
  transport = githubFetch(taskId);
  const task = (await service.snapshot()).tasks[0];
  await assert.rejects(
    service.verifyResult(
      taskId,
      { expectedRevision: task.revision, sha: base },
      manager,
    ),
    { code: "INVALID_REQUEST" },
  );
  const verified = await service.verifyResult(
    taskId,
    { expectedRevision: task.revision },
    manager,
  );
  assert.equal(verified.verification.status, "passed");
  assert.deepEqual(
    verified.verification.statuses.map((s) => s.context),
    ["tests"],
  );
  await service.close();
  const reopened = createHealingService({
    rootDir,
    integrationsConfig: localConfig,
    integrationsEnv: { TOKEN: "secret" },
  });
  t.after(() => reopened.close());
  assert.equal(
    (await reopened.snapshot()).tasks[0].verification.status,
    "passed",
  );
});
test("late receipts invalidate persisted and inflight verification while preserving reconciliation", async (t) => {
  let transport = async () => Response.json(build);
  const { service, taskId, receipt } = await completedFixture(t, {
    cancelBeforeComplete: true,
    integrationsFetch: (...args) => transport(...args),
  });
  transport = githubFetch(taskId);
  let task = (await service.snapshot()).tasks[0];
  assert.equal(
    (
      await service.verifyResult(
        taskId,
        { expectedRevision: task.revision },
        manager,
      )
    ).verification.status,
    "passed",
  );
  let release, started;
  const waiting = new Promise((r) => {
    started = r;
  });
  let first = true;
  const ordinary = transport;
  transport = async (...args) => {
    if (first) {
      first = false;
      started();
      await new Promise((r) => {
        release = r;
      });
    }
    return ordinary(...args);
  };
  task = (await service.snapshot()).tasks[0];
  const pending = service.verifyResult(
    taskId,
    { expectedRevision: task.revision },
    manager,
  );
  await waiting;
  await service.complete(
    taskId,
    {
      ...receipt,
      result: {
        ...receipt.result,
        changes: { ...receipt.result.changes, commit: "e".repeat(40) },
      },
    },
    worker,
  );
  release();
  await pending;
  task = (await service.snapshot()).tasks[0];
  assert.equal(task.verification.status, "stale");
  assert.equal(task.reconciliation.status, "required");
  assert.equal(task.result.changes.commit, "e".repeat(40));
});
test("management CI routes enforce authentication CSRF and worker separation", async (t) => {
  const { createConsoleServer } =
    await import("../apps/healing-hub/src/console-server.mjs");
  const { service, rootDir } = await fixture(t);
  await service.close();
  const server = createConsoleServer({
    rootDir,
    consoleToken: "admin-secret",
    workerToken: "worker-secret",
    integrationsConfig,
    integrationsEnv: { TOKEN: "secret" },
    integrationsFetch: async () => Response.json(build),
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  t.after(() => server.shutdown());
  const origin = `http://127.0.0.1:${server.address().port}`;
  const post = (path, headers, body) =>
    fetch(origin + "/api/healing" + path, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...headers },
      body: JSON.stringify(body),
    });
  for (const path of [
    "/workbench/records",
    "/integrations/jenkins/builds",
    "/tasks/01234567-89ab-cdef-0123-456789abcdef/verification",
  ]) {
    assert.equal((await post(path, {}, {})).status, 401);
    assert.equal(
      (await post(path, { Authorization: "Bearer worker-secret" }, {})).status,
      401,
    );
  }
  const login = await post(
    "/session",
    { Authorization: "Bearer admin-secret" },
    {},
  );
  const session = await login.json();
  const cookie = login.headers.get("set-cookie").split(";")[0];
  assert.equal(
    (
      await post(
        "/integrations/jenkins/builds",
        { Cookie: cookie },
        { sourceId: "ci", buildNumber: 7 },
      )
    ).status,
    403,
  );
  const response = await post(
    "/integrations/jenkins/builds",
    {
      Cookie: cookie,
      "X-Heal-Csrf": session.snapshot.csrfToken,
      Origin: origin,
    },
    { sourceId: "ci", buildNumber: 7 },
  );
  assert.equal(response.status, 200);
  assert.equal((await response.json()).outcome, "created");
});

test("a migrated duplicate-context policy cannot verify an otherwise complete v2 receipt or silently adopt the current policy", async (t) => {
  let transport = async () => Response.json(build), positiveReads = 0;
  const localConfig = structuredClone(integrationsConfig);
  const { service, taskId, rootDir } = await completedFixture(t, {
    integrationsConfig: localConfig,
    integrationsFetch: (...args) => transport(...args),
  });
  const filename = join(rootDir, ".healing", "console-state.json");
  const saved = JSON.parse(await readFile(filename, "utf8"));
  const original = saved.tasks.find((entry) => entry.task.id === taskId);
  assert.ok(original.verificationPolicy);
  const readVerified = githubFetch(taskId);
  transport = async (url, init) => {
    assert.equal(init?.method ?? "GET", "GET");
    positiveReads++;
    return readVerified(url, init);
  };
  const positive = await service.verifyResult(taskId, { expectedRevision: original.revision }, manager);
  assert.equal(positive.verification.status, "passed");
  assert.ok(positiveReads > 0, "the identical candidate can reach the real verification service with a valid policy");
  await service.close();

  const legacy = { requiredStatusContexts: ["TESTS", "tests"], trustedStatusCreators: ["ci[bot]"] };
  const { createHash } = await import("node:crypto");
  original.verificationPolicy = { ...legacy, policyHash: createHash("sha256").update(JSON.stringify(legacy)).digest("hex") };
  await writeFile(filename, JSON.stringify(saved));
  localConfig.githubVerification.requiredStatusContexts = ["replacement-context"];
  let migrationReads = 0;
  const open = () => createHealingService({
    rootDir, integrationsConfig: localConfig, integrationsEnv: { TOKEN: "fixture-read-token" },
    integrationsFetch: async () => { migrationReads++; throw Error("Unexpected fixture request after migration"); },
  });
  let reopened = open();
  t.after(() => reopened.close());
  const assertUnavailable = async () => {
    const snap = await reopened.snapshot(), row = snap.tasks.find((entry) => entry.task.id === taskId);
    assert.equal(snap.integrations.verification.configured, true, "current verifier is configured");
    assert.equal(row.status.status, "completed");
    assert.deepEqual(row.proposal.candidate, original.proposal.candidate);
    assert.equal(row.proposal.contentHash, original.proposal.contentHash);
    assert.deepEqual(row.approvalFlow, original.approvalFlow);
    assert.deepEqual(row.result, original.result);
    assert.equal(row.deliveryBinding.policyHash, null);
    assert.equal(row.verification, undefined);
    await assert.rejects(reopened.verifyResult(taskId, { expectedRevision: row.revision }, manager), { code: "VERIFICATION_UNAVAILABLE" });
    assert.equal(migrationReads, 0, "an invalid historical policy must be rejected before any transport call");
  };
  await assertUnavailable();
  const ordinary = await reopened.trigger({ type: "ci-failure", title: "Unrelated local fixture", priority: "low" }, manager);
  assert.ok(ordinary.taskId, "ordinary local task creation still works");
  const committed = JSON.parse(await readFile(filename, "utf8")).tasks.find((entry) => entry.task.id === taskId);
  assert.equal(committed.verificationPolicy ?? undefined, undefined);
  assert.equal(committed.verificationAttempt, undefined);
  await reopened.close();
  reopened = open();
  await assertUnavailable();
  t.diagnostic(JSON.stringify({ positiveReads, migrationReads }));
});
