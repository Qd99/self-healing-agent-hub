import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { createHubClient } from "../apps/healing-worker/src/hub-client.mjs";
import { createWorkerRuntime } from "../apps/healing-worker/src/runtime.mjs";
import { base, config, memory, result } from "./fixtures/worker/fixture.mjs";
import { createV20Hub } from "./helpers/v20-hub.mjs";

const quality = "/api/healing/advanced/trace-quality";
const merged = quality + "/merged";
const commitSha = "c".repeat(40);
const policy = {
  windowMs: 1000,
  minRuns: 2,
  minScore: 80,
  failureCount: 2,
  cooldownMs: 10000,
  maxRetries: 1,
  maxSteps: 32,
  maxCostMicros: 5000,
  prices: {
    "model-a": {
      inputMicrosPerMillion: 1000000,
      outputMicrosPerMillion: 2000000,
    },
  },
};
const workerId = "quality-worker";
function assertEmpty(state) {
  assert.match(state.policyId, /^[0-9a-f]{64}$/);
  assert.deepEqual(state, {
    runs: [],
    tasks: [],
    activity: [],
    policy,
    policyId: state.policyId,
    missedSinceStartup: 0,
  });
}
const failed = {
  success: false,
  action: "failed",
  logs: ["private-worker-output"],
};
const healthy = {
  version: 1,
  model: null,
  steps: [
    { stage: "checkout", state: "start" },
    { stage: "checkout", state: "returned" },
  ],
  usage: null,
  truncated: false,
};
const broken = {
  ...healthy,
  steps: [healthy.steps[0], { stage: "checkout", state: "error" }],
};

async function fixture(
  t,
  { enabled = true, activePolicy = policy, ...options } = {},
) {
  let time = Date.parse("2026-12-01T12:00:00Z");
  const clock = () => time;
  const hub = await createV20Hub(t, {
    ...options,
    clock,
    integrationsEnv: {
      HUB_ADVANCED_ENABLED: enabled ? "1" : "0",
      HUB_TRACE_QUALITY_JSON: JSON.stringify(activePolicy),
    },
  });
  const { cookie, csrf, body } = await hub.login();
  const { project, safety } = body.snapshot;
  const session = { Cookie: cookie, Origin: hub.base };
  const admin = { ...session, "X-Heal-CSRF": csrf };
  const worker = { Authorization: `Bearer ${hub.workerToken}` };
  const connection = { hub: { url: hub.base, token: hub.workerToken } };
  const client = createHubClient(connection);
  async function http(path, headers = admin, payload, status = 200) {
    const method = payload === undefined ? "GET" : "POST";
    const response = await hub.request(path, {
      method,
      headers,
      body: payload,
    });
    const data = await response.json();
    assert.equal(
      response.status,
      status,
      `${method} ${path} → ${response.status} ${data.error?.code ?? ""}`,
    );
    return data;
  }
  const read = () => http(quality, session);
  const mergeBody = (id) => ({
    projectId: project.id,
    repo: project.repo,
    id,
    commitSha,
  });
  const claim = () => client.claim({ workerId, engineId: "fast" });
  async function lease(type = "lint-error") {
    const { taskId } = await http(
      "/api/healing/trigger",
      admin,
      {
        title: "Quality test " + randomUUID(),
        type,
        priority: "high",
      },
      201,
    );
    const granted = await claim();
    assert.equal(granted.task.task.id, taskId);
    assert.equal(granted.lease.phase, "diagnose");
    assert.equal(granted.context.qualityTraceVersion, enabled ? 1 : undefined);
    return {
      taskId,
      revision: granted.task.revision,
      auth: { workerId, leaseId: granted.lease.id },
    };
  }
  async function fail(trace = broken, type) {
    const { taskId, auth } = await lease(type);
    const receipt = { ...auth, result: failed, qualityTrace: trace };
    const ack = await client.complete(taskId, receipt);
    assert.equal(ack.taskId, taskId);
    return taskId;
  }
  async function propose(qualityTrace = healthy) {
    const { taskId, auth } = await lease();
    const { summary, diff } = result();
    const checks = safety.requiredChecks;
    const ack = await client.proposal(taskId, {
      ...auth,
      summary,
      diff,
      evidence: { testsRun: checks, checksPass: checks, checksFail: [] },
      qualityTrace,
    });
    assert.equal(ack.taskId, taskId);
    return taskId;
  }
  return {
    hub,
    clock,
    advance(ms) {
      time += ms;
    },
    session,
    admin,
    worker,
    connection,
    client,
    http,
    read,
    mergeBody,
    claim,
    lease,
    fail,
    propose,
  };
}

test("disabled advanced mode neither negotiates v1 nor permits trace management", async (t) => {
  const f = await fixture(t, { enabled: false });
  const { taskId, auth } = await f.lease();
  const ack = await f.client.complete(taskId, { ...auth, result: failed });
  assert.equal(ack.taskId, taskId);
  await f.http(quality, f.session, undefined, 403);
  await f.http(merged, f.admin, f.mergeBody(randomUUID()), 403);
});

test("only an accepted lease can contribute a run, even with repeated or conflicting ACKs", async (t) => {
  const f = await fixture(t);
  const { taskId, auth } = await f.lease();
  const path = "/api/healing/worker/tasks/" + taskId + "/complete";
  const qualityTrace = {
    ...broken,
    model: "model-a",
    usage: { input: 3, output: 5 },
  };
  const body = { ...auth, qualityTrace, result: failed };
  await f.http(path, f.admin, body, 401);
  await f.http(path, f.worker, { ...body, leaseId: randomUUID() }, 409);
  assertEmpty(await f.read());
  const ack = await f.client.complete(taskId, body);
  assert.equal(ack.taskId, taskId);
  const before = await f.read();
  assert.equal(before.runs.length, 1);
  const [run] = before.runs;
  assert.equal(run.policyId, before.policyId);
  assert.equal(run.taskId, taskId);
  assert.equal(run.taskType, "lint-error");
  assert.equal(run.workerId, workerId);
  assert.equal(run.phase, "diagnose");
  assert.equal(run.retryCount, 0);
  assert.equal(
    run.attempt,
    createHash("sha256")
      .update(JSON.stringify(auth.leaseId))
      .digest("hex")
      .slice(0, 24),
  );
  assert.equal(run.result, "failed");
  assert.equal(run.model, qualityTrace.model);
  assert.deepEqual(run.steps, qualityTrace.steps);
  assert.deepEqual(run.usage, qualityTrace.usage);
  assert.equal(run.costMicros, 13);
  assert.ok(Number.isFinite(run.score) && run.score < policy.minScore);
  assert.ok(!JSON.stringify(before).includes(auth.leaseId));
  assert.doesNotMatch(JSON.stringify(before), /private-worker-output/);
  f.advance(policy.windowMs);
  assert.deepEqual(await f.client.complete(taskId, body), ack);
  await f.http(path, f.worker, { ...body, qualityTrace: healthy }, 409);
  assert.deepEqual(await f.read(), before);
});

function assertTicket(state, id, status) {
  assert.equal(state.tasks.length, 1);
  const [task] = state.tasks;
  assert.equal(task.id, id);
  assert.equal(task.status, status);
  assert.equal(task.alert, status === "closed" ? "resolved" : "firing");
  assert.equal(state.missedSinceStartup, 0);
}

async function openTicket(f) {
  const initial = await f.read();
  assertEmpty(initial);
  const first = await f.fail();
  assert.equal((await f.read()).tasks.length, 0);
  f.advance(10);
  const second = await f.fail();
  const state = await f.read();
  assert.equal(state.policyId, initial.policyId);
  assert.deepEqual(
    state.runs.map((run) => run.taskId),
    [first, second],
  );
  const [task] = state.tasks;
  assert.ok(task?.id);
  assertTicket(state, task.id, "open");
  assert.deepEqual(
    task.evidence.map((item) => item.runId),
    state.runs.map((run) => run.id),
  );
  return task;
}

test("a single auditable alert survives relapse and closes only after continuous recovery", async (t) => {
  const f = await fixture(t);
  const { id, evidence } = await openTicket(f);
  const { runs } = await f.read();
  for (const [i, { runId, url }] of evidence.entries()) {
    assert.equal(url, quality + "?runId=" + runId);
    assert.deepEqual(await f.http(url, f.session), { run: runs[i], policy });
    assert.equal(runs[i].result, "failed");
    assert.ok(
      Number.isFinite(runs[i].score) && runs[i].score < policy.minScore,
    );
  }
  await f.fail();
  assertTicket(await f.read(), id, "open");
  assert.equal((await f.claim()).task, null);

  const body = f.mergeBody(id);
  const recorded = await f.http(merged, f.admin, body);
  const monitoring = await f.read();
  assertTicket(monitoring, id, "monitoring");
  assert.deepEqual(recorded, { task: monitoring.tasks[0] });
  assert.equal(recorded.task.merge.commitSha, commitSha);
  assert.ok(recorded.task.merge.actor);
  assert.deepEqual(await f.http(merged, f.admin, body), recorded);
  await f.http(merged, f.admin, { ...body, commitSha: "d".repeat(40) }, 409);
  assert.deepEqual(await f.read(), monitoring);

  f.advance(policy.windowMs);
  await f.fail();
  await f.propose();
  f.advance(policy.windowMs - 1);
  const relapse = await f.fail();
  assertTicket(await f.read(), id, "monitoring");

  f.advance(1);
  await f.propose();
  f.advance(policy.windowMs - 1);
  await f.propose();
  assertTicket(await f.read(), id, "monitoring");
  f.advance(1);
  const recovered = await f.propose();
  const closed = await f.read();
  assertTicket(closed, id, "closed");
  const last = closed.runs.at(-1);
  assert.equal(last.taskId, recovered);
  assert.equal(last.result, "proposed");
  assert.ok(last.score >= policy.minScore);
  assert.equal(Date.parse(last.at), f.clock());

  await f.fail();
  await f.fail();
  const final = await f.read();
  assertTicket(final, id, "closed");
  assert.deepEqual(
    final.activity
      .filter((a) => a.action === "scored")
      .map((a) => [a.runId, a.score]),
    final.runs.map((run) => [run.id, run.score]),
  );
  const events = final.activity.filter((a) => a.taskId === id);
  assert.deepEqual(
    events
      .filter((a) => ["opened", "merged", "closed"].includes(a.action))
      .map((a) => a.action),
    ["opened", "merged", "closed"],
  );
  assert.equal(events.find((a) => a.action === "merged").commitSha, commitSha);
  const failedRun = final.runs.find((run) => run.taskId === relapse);
  assert.ok(
    events.some((a) => a.action === "alert" && a.runId === failedRun.id),
  );
  assert.ok(events.some((a) => a.action === "closed" && a.runId === last.id));
  assert.ok(events.some((a) => a.action === "cooldown"));
});

test("low-scoring proposals alone trigger an alert and sparse healthy samples cannot close it", async (t) => {
  const activePolicy = { ...policy, minRuns: 3 };
  const f = await fixture(t, { activePolicy });
  const initial = await f.read();
  assert.deepEqual(initial.policy, activePolicy);
  for (let i = 1; i < activePolicy.minRuns; i++) {
    await f.propose(broken);
    assert.equal((await f.read()).tasks.length, 0);
  }
  await f.propose(broken);
  const state = await f.read();
  const [task] = state.tasks;
  assertTicket(state, task.id, "open");
  assert.equal(task.trigger, "score");
  assert.equal(state.runs.length, activePolicy.minRuns);
  for (const run of state.runs) {
    assert.equal(run.result, "proposed");
    assert.equal(run.policyId, initial.policyId);
    assert.ok(Number.isFinite(run.score) && run.score < activePolicy.minScore);
  }
  const [link] = task.evidence;
  const run = state.runs.find((item) => item.id === link.runId);
  assert.ok(run);
  assert.deepEqual(await f.http(link.url, f.session), {
    run,
    policy: activePolicy,
  });

  await f.http(merged, f.admin, f.mergeBody(task.id));
  await f.propose();
  f.advance(activePolicy.windowMs);
  await f.propose();
  assertTicket(await f.read(), task.id, "monitoring");
  f.advance(activePolicy.windowMs + 1);
  await f.propose();
  assertTicket(await f.read(), task.id, "monitoring");
  for (let i = 0; i < 2; i++) {
    f.advance(activePolicy.windowMs / 2);
    await f.propose();
  }
  assertTicket(await f.read(), task.id, "closed");
});

test("anonymous and Worker access, invalid merges and cross-project reads cannot mutate an alert", async (t) => {
  const f = await fixture(t);
  const { id, evidence } = await openTicket(f);
  const before = await f.read();
  const url = evidence[0].url;
  const body = f.mergeBody(id);
  for (const headers of [{}, f.worker]) {
    await f.http(quality, headers, undefined, 401);
    await f.http(url, headers, undefined, 401);
    await f.http(merged, headers, body, 401);
  }
  for (const headers of [
    f.session,
    { ...f.admin, "X-Heal-CSRF": randomUUID() },
    { ...f.admin, Origin: "https://other.invalid" },
  ]) {
    await f.http(merged, headers, body, 403);
  }
  for (const change of [{ projectId: "other" }, { repo: "other/repo" }]) {
    await f.http(merged, f.admin, { ...body, ...change }, 403);
  }
  for (const change of [{ commitSha: "not-a-commit" }, { status: "closed" }]) {
    await f.http(merged, f.admin, { ...body, ...change }, 400);
  }
  await f.http(merged, f.admin, f.mergeBody(randomUUID()), 404);
  await f.http(quality + "?runId=" + "e".repeat(64), f.session, undefined, 404);
  assert.deepEqual(await f.read(), before);

  const dir = join(f.hub.rootDir, "configs");
  const original = JSON.parse(
    await readFile(join(dir, "healing-config.example.json"), "utf8"),
  );
  const path = join(dir, "healing-config.json");
  const other = { ...original.project, id: "sibling" };
  await writeFile(path, JSON.stringify({ ...original, project: other }));
  assertEmpty(await f.read());
  await f.http(url, f.session, undefined, 404);
  await f.http(merged, f.admin, body, 403);
  await f.http(merged, f.admin, { ...body, projectId: other.id }, 404);
  await f.fail();
  assert.equal((await f.read()).tasks.length, 0);
  await writeFile(path, JSON.stringify(original));
  assert.deepEqual(await f.read(), before);
});

test("cancelled and skipped receipts cannot complete a recovery window", async (t) => {
  const f = await fixture(t);
  const { id } = await openTicket(f);
  await f.http(merged, f.admin, f.mergeBody(id));
  for (const kind of ["skipped", "cancelled"]) {
    await f.propose();
    f.advance(policy.windowMs);
    const { taskId, auth, revision } = await f.lease();
    if (kind === "cancelled") {
      await f.http("/api/healing/tasks/" + taskId + "/cancel", f.admin, {
        expectedRevision: revision,
      });
      await f.client.cancelled(taskId, { ...auth, qualityTrace: healthy });
    } else {
      await f.client.complete(taskId, {
        ...auth,
        result: { success: true, action: "skipped" },
        qualityTrace: healthy,
      });
    }
    const state = await f.read();
    assertTicket(state, id, "monitoring");
    const run = state.runs.at(-1);
    assert.equal(run.taskId, taskId);
    assert.equal(run.result, kind);
    assert.equal(run.score, null);
  }
});

test("task types and models do not pool failures or borrow evidence", async (t) => {
  const f = await fixture(t);
  const first = await f.fail();
  await f.fail({ ...broken, model: "model-a", usage: { input: 1, output: 1 } });
  await f.fail(broken, "format-error");
  assert.equal((await f.read()).tasks.length, 0);
  const second = await f.fail();
  const { tasks, runs } = await f.read();
  assert.equal(tasks.length, 1);
  assert.deepEqual(
    tasks[0].evidence.map(
      (item) => runs.find((run) => run.id === item.runId).taskId,
    ),
    [first, second],
  );
});

test("real Worker failures reach the ledger without observe and survive a lost completion ACK", async (t) => {
  const jenkins = {
    enabled: true,
    sourceId: "ci",
    generation: "1",
    baseUrl: "https://ci.invalid/",
    jobSegments: ["test"],
    repo: "owner/repo-name",
    branch: "main",
    scmBranch: "origin/main",
    scmRemoteUrls: ["https://git.invalid/owner/repo-name.git"],
  };
  const revision = {
    SHA1: base,
    branch: [{ name: jenkins.scmBranch, SHA1: base }],
  };
  let number = 0;
  const f = await fixture(t, {
    integrationsConfig: { jenkins },
    integrationsFetch: async () =>
      Response.json({
        number,
        building: false,
        result: "FAILURE",
        actions: [
          {
            _class: "hudson.plugins.git.util.BuildData",
            remoteUrls: jenkins.scmRemoteUrls,
            lastBuiltRevision: revision,
            buildsByBranchName: {
              [jenkins.scmBranch]: {
                buildNumber: number,
                revision,
                marked: revision,
              },
            },
          },
        ],
      }),
  });
  const rule = {
    id: "ci",
    name: "CI",
    enabled: true,
    match: { taskType: "ci-failure" },
    processor: { engine: "fast", action: "create-pr", priority: "high" },
  };
  await writeFile(
    join(f.hub.rootDir, "configs/healing-rules.json"),
    JSON.stringify({ version: "1", rules: [rule] }),
  );
  const completions = [];
  const client = createHubClient(f.connection, {
    async fetchImpl(url, options) {
      if (url.endsWith("/observe")) throw Error("Telemetry unavailable");
      const response = await fetch(url, options);
      if (url.endsWith("/complete") && response.ok) {
        completions.push(JSON.parse(options.body));
        if (completions.length === 1) {
          await response.body.cancel();
          throw Error("Lost ACK after Hub accepted completion");
        }
      }
      return response;
    },
  });
  const runtime = createWorkerRuntime(
    {
      ...config(),
      ...f.connection,
      heartbeatIntervalMs: 30000,
      repository: { fullName: jenkins.repo, branch: jenkins.branch },
      model: { model: "model-a" },
    },
    {
      client,
      journal: memory(),
      now: f.clock,
      publisher: { readBase: async () => base },
      engine: {
        async diagnose(claim, { onObserve }) {
          onObserve("model", "start");
          onObserve("model-usage", "observed", {
            usage: { input: 3, output: 5 },
          });
          onObserve("model", "error");
          throw Error("private-diagnostic-error");
        },
      },
    },
  );
  t.after(() => runtime.close());
  const ids = [];
  for (number of [1, 2]) {
    const { taskId } = await f.http(
      "/api/healing/integrations/jenkins/builds",
      f.admin,
      {
        sourceId: jenkins.sourceId,
        buildNumber: number,
      },
    );
    ids.push(taskId);
    assert.deepEqual(await runtime.runOnce(), { stopped: true });
    const state = await f.read();
    assert.deepEqual(
      state.runs.map((run) => run.taskId),
      ids,
    );
    assert.equal(state.tasks.length, number - 1);
    const run = state.runs.at(-1);
    assert.equal(run.result, "failed");
    assert.equal(run.model, "model-a");
    assert.equal(run.costMicros, 13);
    assert.deepEqual(run.usage, { input: 3, output: 5 });
    assert.ok(
      run.steps.some(
        (step) => step.stage === "model" && step.state === "error",
      ),
    );
    assert.deepEqual(run.steps, completions.at(-1).qualityTrace.steps);
    assert.doesNotMatch(JSON.stringify(state), /private-diagnostic-error/);
    if (number === 1) {
      assert.deepEqual(await runtime.runOnce(), { replayed: true });
      assert.equal(completions.length, 2);
      assert.deepEqual(completions[0], completions[1]);
      assert.deepEqual(await f.read(), state);
    } else {
      assertTicket(state, state.tasks[0].id, "open");
    }
  }
});
