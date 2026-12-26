import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createConsoleServer } from "../apps/healing-hub/src/console-server.mjs";
import { createHealingService } from "../apps/healing-hub/src/console-service.mjs";

const manager = { id: "manager", name: "Manager" };
const actor = { id: "agent", name: "Agent" };
const workerId = "stable";
const claim = {
  engineId: "fast",
  workerId,
  candidateVersions: [2],
  triageVersion: 1,
};
const started = {
  phase: "started",
  maxInputTokens: 2000,
  maxMessages: 10,
  tokens: 1800,
  bytes: 1800,
  messages: 4,
  failedChecks: 1,
  files: 2,
};
const compacted = {
  ...started,
  phase: "compacted",
  tokens: 1200,
  bytes: 1200,
  messages: 2,
};
const blocked = { ...compacted, phase: "blocked", tokens: 2100, bytes: 2100 };
const events = (snapshot) =>
  snapshot.activity
    .filter((event) => event.action.startsWith("context-budget-"))
    .reverse();

const jenkins = {
  enabled: true,
  sourceId: "ci",
  generation: "1",
  baseUrl: "https://ci.example/",
  jobSegments: ["test"],
  repo: "owner/repo",
  branch: "main",
  scmBranch: "origin/main",
  scmRemoteUrls: ["https://github.com/owner/repo.git"],
};
const SHA1 = "a".repeat(40);
const revision = { SHA1, branch: [{ name: jenkins.scmBranch, SHA1 }] };
const build = {
  number: 7,
  building: false,
  result: "FAILURE",
  actions: [
    {
      _class: "hudson.plugins.git.util.BuildData",
      remoteUrls: jenkins.scmRemoteUrls,
      lastBuiltRevision: revision,
      buildsByBranchName: {
        [jenkins.scmBranch]: { buildNumber: 7, revision, marked: revision },
      },
    },
  ],
};

async function fixture(t) {
  const rootDir = await mkdtemp(join(tmpdir(), "hub-budget-"));
  let time = Date.parse("2026-12-25T12:00:00Z");
  const options = {
    rootDir,
    dataDir: join(rootDir, "data"),
    clock: () => time,
    leaseMs: 1000,
    integrationsConfig: { jenkins },
    integrationsEnv: {},
    integrationsFetch: async () => Response.json(build),
  };
  let service = createHealingService(options);
  t.after(async () => {
    await service.close();
    await rm(rootDir, { recursive: true, force: true });
  });
  const configs = join(rootDir, "configs");
  await mkdir(configs);
  await writeFile(
    join(configs, "healing-config.json"),
    JSON.stringify({
      project: { id: "ci", repo: jenkins.repo, defaultBranch: "main" },
      engines: { fast: { type: "pull-worker" } },
      safety: { requiredChecks: ["lint", "tests"] },
      triggers: { manual: { enabled: true } },
    }),
  );
  await writeFile(
    join(configs, "healing-rules.json"),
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
  const { taskId } = await service.importJenkinsBuild(
    { sourceId: jenkins.sourceId, buildNumber: build.number },
    manager,
  );
  const { lease } = await service.claim(claim, actor);
  assert.equal(lease.phase, "diagnose");
  const body = { leaseId: lease.id, workerId };
  return {
    options,
    taskId,
    body,
    get service() {
      return service;
    },
    report: (budget, overrides = {}, identity = actor) =>
      service.contextBudget(
        taskId,
        { ...body, budget, ...overrides },
        identity,
      ),
    snapshot: () => service.snapshot(),
    expire: () => {
      time += options.leaseMs;
    },
    async restart() {
      await service.close();
      service = createHealingService(options);
    },
  };
}

test("budget reports replay once per lease and survive restart between phases and after completion", async (t) => {
  const f = await fixture(t);
  const before = await f.snapshot();
  const ack = { taskId: f.taskId, phase: "started" };
  const reordered = Object.fromEntries(Object.entries(started).reverse());
  assert.deepEqual(
    await Promise.all([f.report(started), f.report(reordered)]),
    [ack, ack],
  );
  await f.restart();
  assert.deepEqual(await f.report(started), ack);
  assert.deepEqual(await f.report(compacted), { ...ack, phase: "compacted" });
  await f.restart();
  assert.deepEqual(await f.report(compacted), { ...ack, phase: "compacted" });
  assert.deepEqual(await f.report(started), ack);
  const after = await f.snapshot();
  assert.equal(after.revision, before.revision + 2);
  assert.deepEqual(after.tasks, before.tasks);
  assert.ok(!JSON.stringify(after).includes(f.body.leaseId));
  const records = events(after);
  assert.deepEqual(
    records.map((r) => r.action),
    ["context-budget-started", "context-budget-compacted"],
  );
  for (const [index, record] of records.entries()) {
    assert.equal(record.taskId, f.taskId);
    assert.equal(record.actor, actor.name);
    assert.match(record.message, /tokens.*90%/);
    const stats = [started, compacted][index];
    assert.deepEqual(record.contextBudget, stats);
    for (const [key, value] of Object.entries(stats)) {
      if (key !== "phase")
        assert.ok(record.message.includes(`${key}=${value}`), record.message);
    }
  }
});

test("the message trigger alone permits one blocked report and preserves its reason", async (t) => {
  const f = await fixture(t);
  const initial = { ...started, maxMessages: 4, tokens: 1500, bytes: 1500 };
  const final = { ...blocked, maxMessages: 4 };
  await f.report(initial);
  await f.report(final);
  await f.restart();
  assert.deepEqual(await f.report(final), {
    taskId: f.taskId,
    phase: "blocked",
  });
  await assert.rejects(f.report({ ...compacted, maxMessages: 4 }), {
    status: 409,
  });
  const records = events(await f.snapshot());
  assert.deepEqual(
    records.map((r) => r.action),
    ["context-budget-started", "context-budget-blocked"],
  );
  assert.match(records[1].message, /messages.*90%/);
  assert.match(records[1].message, /tokens=2100/);
  assert.equal(records[1].level, "warning");
});

test("no terminal without start, conflicting retry, limit change or second terminal", async (t) => {
  const f = await fixture(t);
  for (const phase of [blocked, compacted])
    await assert.rejects(f.report(phase), { status: 409 });
  await f.report(started);
  for (const budget of [
    { ...started, files: 1 },
    { ...compacted, maxInputTokens: 1999 },
    { ...compacted, maxMessages: 9 },
    { ...compacted, failedChecks: 2 },
    { ...compacted, files: 1 },
    { ...compacted, files: 3 },
  ])
    await assert.rejects(f.report(budget), { status: 409 });
  await f.report(compacted);
  for (const budget of [blocked, { ...compacted, bytes: 1201, tokens: 1201 }])
    await assert.rejects(f.report(budget), { status: 409 });
  assert.equal(events(await f.snapshot()).length, 2);
});

test("lease, authenticated actor and worker are checked even for a replay", async (t) => {
  const f = await fixture(t);
  await f.report(started);
  await assert.rejects(f.report(started, { workerId: "other" }), {
    status: 403,
  });
  await assert.rejects(f.report(started, { leaseId: "other" }), {
    status: 409,
  });
  for (const identity of [
    { ...actor, id: "other" },
    { ...actor, workerId: "other" },
  ])
    await assert.rejects(f.report(started, {}, identity), { status: 409 });
  f.expire();
  for (const budget of [started, compacted])
    await assert.rejects(f.report(budget), { status: 409 });
  assert.equal(events(await f.snapshot()).length, 1);
});

test("manual tasks cannot borrow a Jenkins lease or log their own budget", async (t) => {
  const f = await fixture(t);
  const { taskId } = await f.service.trigger(
    { title: "Manual CI", type: "ci-failure", priority: "high" },
    manager,
  );
  const { lease } = await f.service.claim(
    { engineId: "fast", workerId },
    actor,
  );
  assert.equal(lease.phase, "diagnose");
  await assert.rejects(f.report(started, { leaseId: lease.id }), {
    status: 409,
  });
  for (const leaseId of [lease.id, f.body.leaseId])
    await assert.rejects(
      f.service.contextBudget(
        taskId,
        { leaseId, workerId, budget: started },
        actor,
      ),
      { status: 409 },
    );
  assert.deepEqual(events(await f.snapshot()), []);
});

function submit(f) {
  return f.service.proposal(
    f.taskId,
    {
      ...f.body,
      submissionId: "submit",
      summary: "Fix tests",
      candidate: {
        version: 2,
        baseCommitSha: SHA1,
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
          commitSha: SHA1,
          summary: JSON.stringify([
            { id: "lint", exitCode: 0 },
            { id: "tests", exitCode: 1 },
          ]),
        },
        testsRun: ["lint", "tests"],
        checksPass: ["lint", "tests"],
        checksFail: [],
      },
    },
    actor,
  );
}

for (const phase of ["started", "blocked"]) {
  test(`a ${phase} budget cannot advance to approval, including after restart`, async (t) => {
    const f = await fixture(t);
    await f.report(started);
    if (phase === "blocked") await f.report(blocked);
    await f.restart();
    await assert.rejects(submit(f), { status: 422, code: "EVIDENCE_REQUIRED" });
    assert.equal((await f.snapshot()).tasks[0].proposal, undefined);
  });
}

test("the audit remains readable after proposal but neither old nor execute leases can replay it", async (t) => {
  const f = await fixture(t);
  await f.report(started);
  await f.report(compacted);
  const records = events(await f.snapshot());
  await submit(f);
  await f.restart();
  assert.deepEqual(
    events(await f.snapshot()).map((e) => e.contextBudget),
    [started, compacted],
  );
  await assert.rejects(f.report(started), { status: 409 });
  for (const nodeId of ["code-review", "execution-auth"]) {
    const [task] = (await f.snapshot()).tasks;
    await f.service.decide(
      f.taskId,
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
  const { lease } = await f.service.claim(claim, actor);
  assert.equal(lease.phase, "execute");
  await assert.rejects(f.report(started, { leaseId: lease.id }), {
    status: 409,
  });
  await assert.rejects(f.report(compacted), { status: 409 });
  assert.deepEqual(events(await f.snapshot()), records);
});

test("corrupt persisted budget order fails closed at restart", async (t) => {
  const f = await fixture(t);
  await f.report(started);
  await f.report(compacted);
  await f.service.close();
  const file = join(f.options.dataDir, "console-state.json");
  const state = JSON.parse(await readFile(file, "utf8"));
  state.tasks[0].lease.contextBudget.reverse();
  await writeFile(file, JSON.stringify(state));
  await f.restart();
  await assert.rejects(f.snapshot(), { code: "STORE_INVALID" });
});

test("cancellation prevents replay and new budget events", async (t) => {
  const f = await fixture(t);
  await f.report(started);
  const [task] = (await f.snapshot()).tasks;
  await f.service.taskAction(
    f.taskId,
    "cancel",
    { expectedRevision: task.revision },
    manager,
  );
  for (const budget of [started, blocked])
    await assert.rejects(f.report(budget), { status: 409 });
  assert.equal(events(await f.snapshot()).length, 1);
});

test("invalid or untriggered measurements and extra fields leave no persisted content", async (t) => {
  const f = await fixture(t);
  const secret = "private-source-marker";
  const before = await f.snapshot();
  for (const patch of [
    { phase: "unknown" },
    { phase: ["started"] },
    { maxInputTokens: 1023 },
    { maxInputTokens: 196609 },
    { maxMessages: 1 },
    { maxMessages: 1025 },
    { bytes: 1801 },
    { tokens: 1799, bytes: 1799 },
    { tokens: 0, bytes: 0, maxMessages: 2 },
    { messages: 3 },
    { messages: 5 },
    { failedChecks: 3 },
    { failedChecks: 0 },
    { failedChecks: -1 },
    { files: "2" },
    { files: 0.5 },
    { files: 21 },
    { files: 2 ** 53 },
    { content: secret },
  ])
    await assert.rejects(f.report({ ...started, ...patch }), { status: 400 });
  for (const key of Object.keys(started)) {
    const missing = { ...started };
    delete missing[key];
    await assert.rejects(f.report(missing), { status: 400 });
  }
  for (const extra of [
    { workerId: undefined },
    { leaseId: undefined },
    { log: secret },
    { workerId: " " },
    { leaseId: " " + f.body.leaseId },
    { workerId: workerId + " " },
  ])
    await assert.rejects(f.report(started, extra), { status: 400 });
  assert.deepEqual(await f.snapshot(), before);
  await f.report(started);
  for (const budget of [
    { ...compacted, messages: 3 },
    { ...blocked, phase: "compacted" },
    { ...compacted, phase: "blocked" },
    { ...started, prompt: secret },
  ])
    await assert.rejects(f.report(budget), { status: 400 });
  const stored = await readFile(
    join(f.options.dataDir, "console-state.json"),
    "utf8",
  );
  assert.ok(!stored.includes(secret));
  assert.equal(events(await f.snapshot()).length, 1);
});

test("the worker-only POST accepts oversized input for accounting but never as compacted", async (t) => {
  const f = await fixture(t);
  await f.service.close();
  const server = createConsoleServer({
    ...f.options,
    workerToken: "test-worker",
    consoleToken: "test-manager",
  });
  t.after(() => server.shutdown());
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const url = `http://127.0.0.1:${server.address().port}/api/healing/worker/tasks/${f.taskId}/context-budget`;
  const post = (budget, token = "test-worker") =>
    fetch(url, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ ...f.body, budget }),
    });
  const large = {
    ...started,
    maxInputTokens: 196608,
    maxMessages: 1024,
    tokens: 200000,
    bytes: 200000,
  };
  assert.equal((await post(large, "test-manager")).status, 401);
  assert.equal(
    (await fetch(url, { headers: { Authorization: "Bearer test-worker" } }))
      .status,
    405,
  );
  assert.equal((await post({ ...large, prompt: "private" })).status, 400);
  const response = await post(large);
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), {
    taskId: f.taskId,
    phase: "started",
  });
  const final = { ...large, messages: 2, phase: "compacted" };
  assert.equal((await post(final)).status, 400);
  assert.equal(
    (await post({ ...final, bytes: 196608, tokens: 196608 })).status,
    200,
  );
});
