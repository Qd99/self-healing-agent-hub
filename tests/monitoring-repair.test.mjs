import assert from "node:assert/strict";
import { createHmac, randomBytes } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createV20Hub } from "./helpers/v20-hub.mjs";

const now = Date.parse("2026-12-25T01:00:00Z");
const findings = "/api/healing/monitoring/findings";
const project = {
  id: "alert-repair",
  repo: "owner/api",
  defaultBranch: "main",
};
const jenkins = {
  enabled: true,
  usernameEnv: "TEST_CI_USER",
  tokenEnv: "TEST_CI_TOKEN",
  sourceId: "ci",
  generation: "1",
  baseUrl: "https://ci.invalid/",
  jobSegments: ["api", "build"],
  repo: project.repo,
  branch: project.defaultBranch,
  scmBranch: "origin/main",
  scmRemoteUrls: ["https://git.invalid/owner/api.git"],
};
const jobUrl = "https://ci.invalid/job/api/job/build/";
const commitSha = "a".repeat(40);
const revision = {
  SHA1: commitSha,
  branch: [{ name: jenkins.scmBranch, SHA1: commitSha }],
};
const build = {
  number: 43,
  timestamp: now - 60_000,
  duration: 5000,
  building: false,
  result: "FAILURE",
  actions: [
    {
      _class: "hudson.plugins.git.util.BuildData",
      remoteUrls: jenkins.scmRemoteUrls,
      lastBuiltRevision: revision,
      buildsByBranchName: {
        [jenkins.scmBranch]: { buildNumber: 43, revision, marked: revision },
      },
    },
  ],
};
const firing = {
  status: "firing",
  fingerprint: "43cabc120abde110",
  startsAt: new Date(now - 30_000).toISOString(),
  labels: { namespace: "api", alertname: "HighLatency", severity: "critical" },
  annotations: { summary: "private-alert-note", commitSha: "f".repeat(40) },
};
const resolved = {
  ...firing,
  status: "resolved",
  endsAt: new Date(now).toISOString(),
};
const bearer = (token) => ({ Authorization: "Bearer " + token });

async function fixture(
  t,
  { readBuild = () => Response.json(build), lastStableBuild = null } = {},
) {
  const dir = await mkdtemp(join(tmpdir(), "monitoring-repair-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const secret = randomBytes(32).toString("hex");
  const file = join(dir, "key");
  await writeFile(file, secret, { mode: 0o600 });
  const reads = [];
  const integrationsEnv = {
    TEST_CI_USER: "reader",
    TEST_CI_TOKEN: randomBytes(24).toString("hex"),
    HUB_GRAFANA_WEBHOOK_SECRET_FILE: file,
    HUB_GRAFANA_WEBHOOK_PROJECT_ID: project.id,
    HUB_GRAFANA_WEBHOOK_REPO: project.repo,
    HUB_GRAFANA_WEBHOOK_NAMESPACES: "api,jobs",
  };
  const source = structuredClone(jenkins);
  const hub = await createV20Hub(t, {
    clock: () => now,
    integrationsEnv,
    integrationsConfig: { jenkins: source },
    integrationsFetch: async (url, init) => {
      reads.push(url);
      assert.equal(init.method, "GET");
      assert.equal(init.redirect, "error");
      if (url === jobUrl + "43/api/json") return readBuild(init.signal);
      if (url === jobUrl + "44/api/json")
        return Response.json({
          number: 44,
          building: false,
          result: "SUCCESS",
        });
      const target = new URL(url);
      assert.equal(target.origin + target.pathname, jobUrl + "api/json");
      assert.match(target.searchParams.get("tree"), /^lastStableBuild\[/);
      return Response.json({ lastStableBuild });
    },
  });
  const configs = join(hub.rootDir, "configs");
  const config = JSON.parse(
    await readFile(join(configs, "healing-config.example.json"), "utf8"),
  );
  const monitoring = {
    grafana: {
      baseUrl: "https://grafana.invalid",
      dashboardUid: "dash",
      orgId: 1,
    },
    datasource: { type: "prometheus", uid: "prom", name: "main" },
    namespaces: ["api"],
  };
  const rule = {
    id: "repair-ci",
    name: "Repair CI",
    enabled: true,
    match: { taskType: "ci-failure" },
    processor: { engine: "fast", action: "create-pr", priority: "high" },
  };
  await writeFile(
    join(configs, "healing-config.json"),
    JSON.stringify({ ...config, project, monitoring }),
  );
  await writeFile(
    join(configs, "healing-rules.json"),
    JSON.stringify({ version: "1", rules: [rule] }),
  );
  const { cookie, csrf, body } = await hub.login();
  const { configured, sourceId, sourceFingerprint } =
    body.snapshot.integrations.jenkins;
  assert.equal(configured, true);
  assert.match(sourceFingerprint, /^[a-f0-9]{64}$/);
  const input = { sourceId, sourceFingerprint, buildNumber: build.number };
  const session = { Cookie: cookie, Origin: hub.base };
  const admin = { ...session, "X-Heal-Csrf": csrf };
  const worker = bearer(hub.workerToken);
  async function http(
    path,
    body,
    headers = admin,
    expected = 200,
    method = body === undefined ? "GET" : "POST",
  ) {
    const response = await hub.request(path, { method, body, headers });
    const data = await response.json();
    assert.equal(
      response.status,
      expected,
      `${method} ${path} → ${response.status} ${data.error?.code ?? ""}`,
    );
    return data;
  }
  async function deliver(alert) {
    const payload = { alerts: [alert], groupKey: "api-latency" };
    const timestamp = String(now / 1000);
    const signature = createHmac("sha256", secret)
      .update(timestamp + ":" + JSON.stringify(payload))
      .digest("hex");
    const result = await http("/api/healing/webhooks/grafana", payload, {
      "X-Grafana-Alerting-Timestamp": timestamp,
      "X-Grafana-Alerting-Signature": signature,
    });
    assert.deepEqual(result, { accepted: 1 });
  }
  const list = () => http(findings + "?namespace=api&page=1");
  async function finding() {
    const page = await list();
    assert.equal(page.projectId, project.id);
    assert.equal(page.total, 1);
    assert.equal(page.items[0].fingerprint, firing.fingerprint);
    return page.items[0];
  }
  const snapshot = () => http("/api/healing/snapshot");
  const tasks = async () => (await snapshot()).tasks;
  async function setNamespaces(namespaces) {
    const { revision } = await snapshot();
    const saved = await http(
      "/api/healing/monitoring",
      {
        monitoring: { ...monitoring, namespaces },
        expectedRevision: revision,
      },
      admin,
      200,
      "PUT",
    );
    assert.deepEqual(saved.snapshot.monitoring.namespaces, namespaces);
  }
  await deliver(firing);
  const row = await finding();
  assertUnlinked(row, "firing");
  assert.deepEqual(await tasks(), []);
  assert.deepEqual(reads, []);
  const repair = ({
    id = row.id,
    body = input,
    headers = admin,
    expected,
  } = {}) => http(findings + "/" + id + "/repair", body, headers, expected);
  const importBuild = (buildNumber = build.number) =>
    http("/api/healing/integrations/jenkins/builds", {
      sourceId,
      buildNumber,
    });
  return {
    configs,
    http,
    input,
    repair,
    tasks,
    finding,
    list,
    deliver,
    reads,
    worker,
    session,
    snapshot,
    importBuild,
    setNamespaces,
    source,
    integrationsEnv,
    id: row.id,
    token: bearer(hub.token),
    checks: config.safety.requiredChecks,
  };
}

function assertUnlinked(row, status) {
  assert.equal(row.status, status);
  assert.equal(row.taskId, null);
  assert.equal(row.buildNumber, null);
  assert.equal(row.taskStatus, null);
  assert.ok(!row.events.some((event) => event.kind === "linked"));
}

function receipt(data, outcome, taskId) {
  assert.equal(typeof data.message, "string");
  assert.deepEqual(data, { message: data.message, outcome, taskId });
}

test("repair audit does not expose the alert or its task link after a project change", async (t) => {
  const h = await fixture(t);
  const { taskId } = await h.repair();
  const links = async () =>
    (await h.snapshot()).activity.filter(
      (e) =>
        e.action === "monitoring-repair" &&
        e.taskId === taskId &&
        e.message.includes(h.id),
    );
  assert.equal((await links()).length, 1);
  const path = join(h.configs, "healing-config.json");
  const config = JSON.parse(await readFile(path, "utf8"));
  await writeFile(
    path,
    JSON.stringify({
      ...config,
      project: { ...project, id: "other-project", repo: "other/project" },
    }),
  );
  assert.equal((await h.list()).total, 0);
  assert.equal((await links()).length, 0);
  await writeFile(path, JSON.stringify(config));
  assert.equal((await links()).length, 1);
});

test("manual repair binds only the verified Jenkins failure and queues diagnosis, never execution", async (t) => {
  const h = await fixture(t);
  const created = await h.repair();
  const { taskId } = created;
  assert.ok(typeof taskId === "string" && taskId.length > 0);
  receipt(created, "created", taskId);
  const tasks = await h.tasks();
  assert.equal(tasks.length, 1);
  const [entry] = tasks;
  assert.equal(entry.task.id, taskId);
  assert.equal(entry.task.type, "ci-failure");
  const { context, repo, branch } = entry.task.payload;
  assert.equal(repo, project.repo);
  assert.equal(branch, project.defaultBranch);
  assert.equal(context.commitSha, commitSha);
  assert.match(context.source.eventId, /^[a-f0-9]{64}$/);
  assert.deepEqual(context.source, {
    kind: "jenkins",
    sourceId: jenkins.sourceId,
    generation: jenkins.generation,
    eventId: context.source.eventId,
    jobName: "api/build",
    buildNumber: 43,
    buildUrl: jobUrl + "43/",
    repo,
    branch,
    commitSha,
    result: "FAILURE",
    observedAt: new Date(now).toISOString(),
  });
  assert.doesNotMatch(JSON.stringify(entry), /private-alert-note/);
  assert.equal(entry.findings[0].repairability, "requires-reproduction");
  assert.equal(entry.status.status, "pending");
  assert.equal(entry.execution.phase, "diagnose");
  assert.equal(entry.approvalFlow, undefined);
  const linked = await h.finding();
  assert.equal(linked.id, h.id);
  assert.equal(linked.taskId, taskId);
  assert.equal(linked.taskStatus, entry.status.status);
  assert.equal(linked.buildNumber, 43);
  assert.equal(h.reads[0], jobUrl + "43/api/json");
});

test("repair and replay cannot grant review or execution approval", async (t) => {
  const h = await fixture(t);
  const { taskId } = await h.repair({ headers: h.token });
  const workerId = "repair-worker";
  const claim = (phase) =>
    h.http(
      "/api/healing/worker/claim",
      {
        workerId,
        engineId: "fast",
        actions: ["create-pr"],
        sourceKinds: ["jenkins"],
        candidateVersions: [2],
        triageVersion: 1,
        phases: [phase],
        repo: project.repo,
        branch: project.defaultBranch,
      },
      h.worker,
    );
  assert.equal((await claim("execute")).task, null);
  const { task, lease } = await claim("diagnose");
  assert.equal(task.task.id, taskId);
  assert.equal(lease.phase, "diagnose");
  await h.http(
    `/api/healing/worker/tasks/${taskId}/proposal`,
    {
      workerId,
      leaseId: lease.id,
      submissionId: "ci-43",
      summary: "Fix failing check",
      candidate: {
        version: 2,
        baseCommitSha: commitSha,
        patchSha256: "b".repeat(64),
        artifactId: "b".repeat(64),
        treeSha: "c".repeat(40),
      },
      diff: [
        {
          path: "src/api.js",
          additions: 1,
          deletions: 0,
          lines: [{ type: "add", content: "ok" }],
        },
      ],
      evidence: {
        beforeState: {
          commitSha,
          summary: JSON.stringify(h.checks.map((id) => ({ id, exitCode: 1 }))),
        },
        testsRun: h.checks,
        checksPass: h.checks,
        checksFail: [],
      },
    },
    h.worker,
  );
  const [review] = await h.tasks();
  assert.equal(review.execution.phase, "review");
  assert.deepEqual(
    review.approvalFlow.gates.map((g) => [g.id, g.status]),
    [
      ["code-review", "pending"],
      ["execution-auth", "blocked"],
    ],
  );
  await h.deliver(resolved);
  receipt(await h.repair(), "duplicate", taskId);
  assert.deepEqual(await h.tasks(), [review]);
  assert.equal((await claim("execute")).task, null);
  const approve = (nodeId, entry) =>
    h.http(`/api/healing/approvals/${taskId}/decision`, {
      expectedRevision: entry.revision,
      round: entry.approvalFlow.round,
      nodeId,
      decision: "approve",
    });
  const reviewed = await approve("code-review", review);
  assert.equal((await claim("execute")).task, null);
  await approve("execution-auth", reviewed.snapshot.tasks[0]);
  const execution = await claim("execute");
  assert.equal(execution.task.task.id, taskId);
  assert.equal(execution.lease.phase, "execute");
});

test("repair requires a manager, CSRF for cookies and exactly the current source and build", async (t) => {
  const h = await fixture(t);
  for (const headers of [{}, h.worker]) {
    await h.repair({ headers, expected: 401 });
  }
  const denied = await h.repair({ headers: h.session, expected: 403 });
  assert.equal(denied.error.code, "CSRF_REJECTED");
  for (const patch of [
    { buildNumber: undefined },
    { buildNumber: "43" },
    { buildNumber: 0 },
    { sourceFingerprint: undefined },
    { commitSha },
    { approved: true },
    { requestId: "other" },
  ]) {
    await h.repair({ body: { ...h.input, ...patch }, expected: 400 });
  }
  for (const sourceId of [undefined, "other"]) {
    await h.repair({ body: { ...h.input, sourceId }, expected: 422 });
  }
  await h.repair({
    body: { ...h.input, sourceFingerprint: "0".repeat(64) },
    expected: 409,
  });
  assert.deepEqual(h.reads, []);
  assert.deepEqual(await h.tasks(), []);
  assertUnlinked(await h.finding(), "firing");
});

for (const [name, readBuild, status, code] of [
  [
    "missing Git evidence",
    () => Response.json({ ...build, actions: [] }),
    422,
    "SCM_PROVENANCE_UNSUPPORTED",
  ],
  [
    "wrong build",
    () => Response.json({ ...build, number: 44 }),
    502,
    "BUILD_NUMBER_MISMATCH",
  ],
  [
    "running build",
    () => Response.json({ ...build, building: true }),
    409,
    "BUILD_RUNNING",
  ],
  [
    "Jenkins unavailable",
    () => new Response(null, { status: 503 }),
    502,
    "UPSTREAM_UNAVAILABLE",
  ],
]) {
  test(`${name} leaves no task or link and permits a later verified retry`, async (t) => {
    let retry = false;
    const h = await fixture(t, {
      readBuild: () => (retry ? Response.json(build) : readBuild()),
    });
    const result = await h.repair({ expected: status });
    assert.equal(result.error.code, code);
    assert.deepEqual(h.reads, [jobUrl + "43/api/json"]);
    assert.deepEqual(await h.tasks(), []);
    assertUnlinked(await h.finding(), "firing");
    retry = true;
    const created = await h.repair();
    assert.equal(created.outcome, "created");
    assert.deepEqual(
      (await h.tasks()).map((e) => e.task.id),
      [created.taskId],
    );
    assert.equal((await h.finding()).taskId, created.taskId);
  });
}

for (const [name, options] of [
  [
    "successful build",
    { readBuild: () => Response.json({ ...build, result: "SUCCESS" }) },
  ],
  [
    "superseded failure",
    { lastStableBuild: { number: 44, building: false, result: "SUCCESS" } },
  ],
  [
    "expired failure",
    {
      readBuild: () =>
        Response.json({ ...build, timestamp: now - 25 * 3600000 }),
    },
  ],
]) {
  test(`${name} is ignored by both repair and direct import`, async (t) => {
    const h = await fixture(t, options);
    receipt(await h.repair(), "ignored", null);
    assert.equal(h.reads[0], jobUrl + "43/api/json");
    assert.equal((await h.importBuild()).outcome, "ignored");
    assert.deepEqual(await h.tasks(), []);
    assertUnlinked(await h.finding(), "firing");
  });
}

test("a direct Jenkins import and monitoring repair share one task in either order", async (t) => {
  for (const directFirst of [true, false]) {
    const h = await fixture(t);
    const [first, second] = directFirst
      ? [h.importBuild, h.repair]
      : [h.repair, h.importBuild];
    const created = await first();
    assert.equal(created.outcome, "created");
    const [original] = await h.tasks();
    assert.equal(original.task.id, created.taskId);
    assert.equal(
      (await h.finding()).taskId,
      directFirst ? null : created.taskId,
    );
    const duplicate = await second();
    assert.equal(duplicate.outcome, "duplicate");
    assert.equal(duplicate.taskId, created.taskId);
    assert.equal((await h.finding()).taskId, created.taskId);
    const tasks = await h.tasks();
    assert.equal(tasks.length, 1);
    assert.deepEqual(tasks[0].task, original.task);
    assert.deepEqual(tasks[0].findings, original.findings);
    assert.equal(tasks[0].triggerEvent.count, 2);
    assert.equal(
      tasks[0].triggerEvent.fingerprint,
      original.triggerEvent.fingerprint,
    );
  }
});

// Pause just the first external read. Other HTTP requests must finish before it resumes.
async function duringJenkinsRead(t, expected, intervene) {
  let started, resume;
  const entered = new Promise((resolve) => {
    started = resolve;
  });
  const paused = new Promise((resolve) => {
    resume = resolve;
  });
  let first = true;
  const h = await fixture(t, {
    async readBuild(signal) {
      if (first) {
        first = false;
        started(signal);
        await paused;
      }
      return Response.json(build);
    },
  });
  const pending = h.repair({ expected });
  const signal = await Promise.race([
    entered,
    pending.then(() =>
      assert.fail("Repair completed without consulting Jenkins"),
    ),
  ]);
  let result;
  try {
    await intervene(h);
    assert.equal(
      signal.aborted,
      false,
      "Jenkins timed out before the intervening operation finished",
    );
  } finally {
    resume();
    result = await pending;
  }
  return { h, result };
}

test("concurrent repair and replays of one finding produce a single delivery, task and link", async (t) => {
  const { h, result } = await duringJenkinsRead(t, 200, async (h) => {
    assert.deepEqual(await h.tasks(), []);
    const created = await h.repair({ headers: h.token });
    assert.equal(created.outcome, "created");
    assert.equal((await h.finding()).taskId, created.taskId);
  });
  const [entry] = await h.tasks();
  const taskId = entry.task.id;
  receipt(result, "duplicate", taskId);
  assert.equal(entry.triggerEvent.count, 1);
  const reads = h.reads.length;
  receipt(await h.repair(), "duplicate", taskId);
  await h.repair({ body: { ...h.input, buildNumber: 44 }, expected: 409 });
  await h.deliver(resolved);
  receipt(await h.repair(), "duplicate", taskId);
  assert.equal(h.reads.length, reads);
  assert.deepEqual(await h.tasks(), [entry]);
  const row = await h.finding();
  assert.equal(row.status, "resolved");
  assert.equal(row.taskId, taskId);
  assert.equal(row.buildNumber, 43);
  assert.deepEqual(
    row.events.map((e) => [e.kind, e.count]),
    [
      ["firing", 1],
      ["linked", 1],
      ["resolved", 1],
    ],
  );
  const audit = (await h.snapshot()).activity.filter(
    (e) => e.action === "monitoring-repair",
  );
  assert.deepEqual(
    audit.map((e) => e.taskId),
    [taskId],
  );
});

test("different findings submitted concurrently for one build share its original task", async (t) => {
  const h = await fixture(t);
  await h.deliver({ ...firing, fingerprint: "another-incident" });
  const { items } = await h.list();
  assert.equal(new Set(items.map((row) => row.id)).size, 2);
  const results = await Promise.all(items.map(({ id }) => h.repair({ id })));
  assert.deepEqual(results.map((r) => r.outcome).sort(), [
    "created",
    "duplicate",
  ]);
  const tasks = await h.tasks();
  assert.equal(tasks.length, 1);
  const taskId = tasks[0].task.id;
  assert.deepEqual(
    results.map((r) => r.taskId),
    [taskId, taskId],
  );
  const linked = (await h.list()).items;
  assert.deepEqual(
    linked.map((row) => row.id).sort(),
    items.map((row) => row.id).sort(),
  );
  for (const row of linked) {
    assert.equal(row.taskId, taskId);
    assert.equal(row.buildNumber, build.number);
    receipt(await h.repair({ id: row.id }), "duplicate", taskId);
  }
  assert.deepEqual(await h.tasks(), tasks);
});

test("a newer success imported directly supersedes an in-flight repair even with stale Jenkins history", async (t) => {
  const { h, result } = await duringJenkinsRead(t, 200, async (h) => {
    assert.equal((await h.importBuild(44)).outcome, "ignored");
    assert.deepEqual(await h.tasks(), []);
  });
  receipt(result, "ignored", null);
  receipt(await h.repair(), "ignored", null);
  assertUnlinked(await h.finding(), "firing");
  assert.deepEqual(await h.tasks(), []);
});

test("a resolved finding rejects repair before any Jenkins read, even after late firing", async (t) => {
  const h = await fixture(t);
  await h.deliver(resolved);
  await h.repair({ expected: 409 });
  await h.deliver(firing);
  await h.repair({ expected: 409 });
  assert.deepEqual(h.reads, []);
  assertUnlinked(await h.finding(), "resolved");
  assert.deepEqual(await h.tasks(), []);
});

test("resolution commits while Jenkins is pending and a late verified failure cannot create a task", async (t) => {
  const { h } = await duringJenkinsRead(t, 409, async (h) => {
    await h.deliver(resolved);
    assertUnlinked(await h.finding(), "resolved");
    assert.deepEqual(await h.tasks(), []);
  });
  const row = await h.finding();
  assert.equal(row.id, h.id);
  assertUnlinked(row, "resolved");
  assert.deepEqual(await h.tasks(), []);
});

test("namespace withdrawal during a Jenkins read blocks the late repair and subsequent retries", async (t) => {
  const { h, result } = await duringJenkinsRead(t, 403, (h) =>
    h.setNamespaces(["jobs"]),
  );
  assert.equal(result.error.code, "MONITORING_SCOPE_DENIED");
  const reads = h.reads.length;
  await h.repair({ expected: 403 });
  assert.equal(h.reads.length, reads);
  assert.deepEqual(await h.tasks(), []);
  await h.setNamespaces(["api"]);
  assertUnlinked(await h.finding(), "firing");
});

test("revoking Jenkins read access while a valid build is in flight prevents task creation", async (t) => {
  const { h } = await duringJenkinsRead(t, 409, async (h) => {
    delete h.integrationsEnv.TEST_CI_TOKEN;
    assert.equal((await h.snapshot()).integrations.jenkins.configured, false);
  });
  const reads = h.reads.length;
  await h.repair({ expected: 409 });
  assert.equal(h.reads.length, reads);
  assert.deepEqual(await h.tasks(), []);
  assertUnlinked(await h.finding(), "firing");
});

test("SCM rebinding with an unchanged public Jenkins fingerprint discards the pending build", async (t) => {
  const { h } = await duringJenkinsRead(t, 409, async (h) => {
    h.source.scmRemoteUrls = ["https://git.invalid/owner/replacement.git"];
    assert.equal(
      (await h.snapshot()).integrations.jenkins.sourceFingerprint,
      h.input.sourceFingerprint,
    );
  });
  assert.deepEqual(await h.tasks(), []);
  assertUnlinked(await h.finding(), "firing");
});
