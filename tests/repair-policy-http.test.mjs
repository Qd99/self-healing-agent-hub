import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { createV20Hub } from "./helpers/v20-hub.mjs";

const policyPath = "/api/healing/repair-policy";
const proposePath = policyPath + "/propose";
const decisionPath = policyPath + "/decision";
const empty = { active: null, pending: null };

const errors = {
  AUTH_REQUIRED: 401,
  CSRF_REJECTED: 403,
  ORIGIN_REJECTED: 403,
  REPAIR_SCOPE_DENIED: 403,
  INVALID_REQUEST: 400,
  STATE_CONFLICT: 409,
};

async function fixture(t, options) {
  const hub = await createV20Hub(t, options);
  const { cookie, csrf, body } = await hub.login();
  const { project, safety } = body.snapshot;
  const scope = { projectId: project.id, repo: project.repo };
  const session = { Cookie: cookie, Origin: hub.base };
  const admin = { ...session, "X-Heal-CSRF": csrf };
  const worker = { Authorization: `Bearer ${hub.workerToken}` };
  const policy = {
    revision: 1,
    repo: project.repo,
    branch: project.defaultBranch,
    checks: safety.requiredChecks.map((id, i) => ({
      id,
      digest: (i + 1).toString(16).padStart(64, "0"),
    })),
    prepareDigest: null,
    writePaths: ["src/", "README.md"],
    allowPublish: false,
  };
  const { revision, ...fields } = policy;
  const proposal = {
    ...scope,
    ...fields,
    expectedRevision: revision - 1,
    reason: "限制 Jenkins 修复范围",
  };
  const decide = (id, decision = "approve") => ({
    ...scope,
    id,
    decision,
    reason: "已核对修复范围",
  });

  async function http(path, payload, headers = admin, errorCode) {
    const method = payload === undefined ? "GET" : "POST";
    const response = await hub.request(path, {
      method,
      body: payload,
      headers,
    });
    const result = await response.json();
    assert.equal(
      response.status,
      errorCode ? errors[errorCode] : 200,
      `${method} ${path} → ${response.status} ${result.error?.code ?? ""}`,
    );
    if (errorCode) assert.equal(result.error.code, errorCode);
    return result;
  }
  const read = () => http(policyPath, undefined, session);
  const denied = (path, payload, code, headers = admin) =>
    http(path, payload, headers, code);
  return {
    hub,
    session,
    admin,
    worker,
    policy,
    proposal,
    decide,
    http,
    read,
    denied,
  };
}

test("anonymous clients and Worker credentials have no repair policy access", async (t) => {
  const { worker, proposal, decide, denied } = await fixture(t);
  for (const headers of [{}, worker]) {
    await denied(policyPath, undefined, "AUTH_REQUIRED", headers);
    await denied(proposePath, proposal, "AUTH_REQUIRED", headers);
    await denied(decisionPath, decide(randomUUID()), "AUTH_REQUIRED", headers);
  }
});

test("a session needs matching CSRF to propose and approve a repair policy", async (t) => {
  const {
    session,
    admin,
    worker,
    policy,
    proposal,
    decide,
    http,
    read,
    denied,
  } = await fixture(t);
  assert.deepEqual(await read(), empty);

  async function denyWrites(path, payload) {
    await denied(path, payload, "AUTH_REQUIRED", worker);
    await denied(path, payload, "CSRF_REJECTED", session);
    await denied(path, payload, "CSRF_REJECTED", {
      ...session,
      "X-Heal-CSRF": randomUUID(),
    });
    await denied(path, payload, "ORIGIN_REJECTED", {
      ...admin,
      Origin: "https://other.example",
    });
  }

  await denyWrites(proposePath, proposal);
  assert.deepEqual(await read(), empty);
  const change = await http(proposePath, proposal);
  assert.ok(change.id);
  assert.deepEqual(change, { id: change.id, policy });
  const approval = decide(change.id);
  await denyWrites(decisionPath, approval);
  assert.deepEqual(await read(), { active: null, pending: change });
  await http(decisionPath, approval);
  assert.deepEqual(await read(), { active: policy, pending: null });
});

test("invalid repair proposals cannot persist command arguments or escape the project", async (t) => {
  const { http, read, proposal, denied } = await fixture(t);
  const marker = "private-command-argument";
  const [first, ...rest] = proposal.checks;
  for (const patch of [
    { projectId: "another-project" },
    { repo: "another/repo" },
    { branch: "other-branch" },
  ]) {
    await denied(proposePath, { ...proposal, ...patch }, "REPAIR_SCOPE_DENIED");
    assert.deepEqual(await read(), empty);
  }
  for (const patch of [
    { writePaths: ["src/../deploy/"] },
    { checks: [{ ...first, digest: "bad" }, ...rest] },
    { checks: [{ ...first, argv: ["node", marker] }, ...rest] },
    { allowPublish: "true" },
    { revision: 50 },
  ]) {
    const result = await denied(
      proposePath,
      { ...proposal, ...patch },
      "INVALID_REQUEST",
    );
    assert.ok(!JSON.stringify(result).includes(marker));
    assert.deepEqual(await read(), empty);
  }
  const snapshot = await http("/api/healing/snapshot");
  assert.ok(!JSON.stringify(snapshot.activity).includes(marker));
});

test("decisions bind to the pending proposal and cannot replace its permissions", async (t) => {
  const { http, read, proposal, decide, policy, denied } = await fixture(t);
  const { id } = await http(proposePath, proposal);
  const before = await read();
  const approval = decide(id);
  for (const patch of [
    { projectId: "another-project" },
    { repo: "another/repo" },
  ]) {
    await denied(
      decisionPath,
      { ...approval, ...patch },
      "REPAIR_SCOPE_DENIED",
    );
    assert.deepEqual(await read(), before);
  }
  for (const patch of [
    { decision: "publish" },
    { allowPublish: true },
    { policy: { ...policy, writePaths: ["deploy/"] } },
  ]) {
    await denied(decisionPath, { ...approval, ...patch }, "INVALID_REQUEST");
    assert.deepEqual(await read(), before);
  }
  await http(decisionPath, approval);
  assert.deepEqual(await read(), { active: policy, pending: null });
});

test("only approval advances the active revision and stale requests cannot overwrite it", async (t) => {
  const { http, read, proposal, decide, policy, denied, claim, taskId } =
    await queuedBuild(t);
  const first = await http(proposePath, proposal);
  await denied(
    proposePath,
    { ...proposal, allowPublish: true },
    "STATE_CONFLICT",
  );
  assert.deepEqual(await read(), { active: null, pending: first });
  await http(decisionPath, decide(first.id));
  const initial = { active: policy, pending: null };
  assert.deepEqual(await read(), initial);
  await denied(proposePath, proposal, "STATE_CONFLICT");
  assert.deepEqual(await read(), initial);

  const changes = {
    writePaths: ["lib/"],
    checks: proposal.checks.map((check) => ({
      ...check,
      digest: "d".repeat(64),
    })),
    prepareDigest: "e".repeat(64),
    allowPublish: true,
  };
  const update = { ...proposal, ...changes, expectedRevision: 1 };
  const rejected = await http(proposePath, update);
  assert.deepEqual((await read()).active, policy);
  await http(decisionPath, decide(rejected.id, "reject"));
  assert.deepEqual(await read(), initial);

  const second = await http(proposePath, update);
  const next = { ...policy, ...changes, revision: 2 };
  assert.notEqual(second.id, rejected.id);
  assert.deepEqual(second.policy, next);
  await denied(decisionPath, decide(rejected.id), "STATE_CONFLICT");
  const state = await read();
  assert.deepEqual(state.active, policy);
  assert.equal(state.pending.id, second.id);
  assert.deepEqual(state.pending.policy, next);
  await http(decisionPath, decide(second.id));
  assert.deepEqual(await read(), { active: next, pending: null });
  const granted = await claim(1);
  assert.equal(granted.task.task.id, taskId);
  assert.deepEqual(granted.context.safety.repairPolicy, next);
});

async function queuedBuild(t) {
  const jenkins = {
    enabled: true,
    sourceId: "ci",
    generation: "1",
    baseUrl: "https://ci.example/",
    jobSegments: ["test"],
    repo: "owner/repo-name",
    branch: "main",
    scmBranch: "origin/main",
    scmRemoteUrls: ["https://git.example/owner/repo-name.git"],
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
  const f = await fixture(t, {
    integrationsConfig: { jenkins },
    integrationsFetch: async () => Response.json(build),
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
  const { taskId } = await f.http("/api/healing/integrations/jenkins/builds", {
    sourceId: jenkins.sourceId,
    buildNumber: build.number,
  });
  assert.ok(taskId);
  function claim(version, target) {
    return f.http(
      "/api/healing/worker/claim",
      {
        workerId: "http-worker",
        engineId: "fast",
        repo: f.policy.repo,
        branch: f.policy.branch,
        ...target,
        actions: ["create-pr"],
        phases: ["diagnose"],
        triageVersion: 1,
        candidateVersions: [2],
        sourceKinds: ["jenkins"],
        repairPolicyVersion: version,
      },
      f.worker,
    );
  }
  async function assertDenied(version, target) {
    const result = await claim(version, target);
    const label = `v${version} repo=${target?.repo} branch=${target?.branch}`;
    assert.equal(result.task, null, label);
    assert.equal(result.lease, undefined, label);
    assert.equal(result.reason, "REPAIR_SCOPE_DENIED", label);
  }
  return { ...f, taskId, claim, assertDenied };
}

test("changing project IDs on the same repo leaves the previous queue untouched", async (t) => {
  const f = await queuedBuild(t);
  const config = JSON.parse(
    await readFile(
      join(f.hub.rootDir, "configs/healing-config.example.json"),
      "utf8",
    ),
  );
  const file = join(f.hub.rootDir, "configs/healing-config.json");
  await writeFile(
    file,
    JSON.stringify({
      ...config,
      project: { ...config.project, id: "different" },
    }),
  );
  assert.equal((await f.claim(1)).task, null);
  await writeFile(file, JSON.stringify(config));
  assert.equal((await f.claim(1)).task.task.id, f.taskId);
});

test("managed projects explicitly refuse manual code changes without Jenkins provenance", async (t) => {
  const f = await fixture(t);
  const p = await f.http(proposePath, { ...f.proposal, allowPublish: true });
  await f.http(decisionPath, f.decide(p.id));
  const trigger = await f.hub.request("/api/healing/trigger", {
    method: "POST",
    headers: f.admin,
    body: { title: "Manual lint", type: "lint-error", priority: "high" },
  });
  assert.equal(trigger.status, 201);
  const { taskId } = await trigger.json();
  const result = await f.http(
    "/api/healing/worker/claim",
    {
      engineId: "fast",
      workerId: "manual",
      repo: f.policy.repo,
      branch: f.policy.branch,
      phases: ["diagnose"],
      candidateVersions: [1],
    },
    f.worker,
  );
  assert.equal(result.task, null);
  const snapshot = await f.http("/api/healing/snapshot");
  const task = snapshot.tasks.find((item) => item.task.id === taskId);
  assert.equal(task.status.status, "failed");
  assert.equal(task.result.error.code, "REPAIR_SCOPE_DENIED");
  assert.ok(
    snapshot.activity.some(
      (e) => e.taskId === taskId && e.action === "repair-action-denied",
    ),
  );
});

async function managedBuild(t) {
  const f = await queuedBuild(t);
  const pending = await f.http(proposePath, f.proposal);
  await f.http(decisionPath, f.decide(pending.id));
  const { lease, task } = await f.claim(1);
  return { ...f, task, auth: { leaseId: lease.id, workerId: "http-worker" } };
}

test("managed proposals reject extra check evidence before approval", async (t) => {
  const f = await managedBuild(t);
  const checks = f.policy.checks.map((check) => check.id);
  const base = f.task.task.payload.context.commitSha;
  const result = await f.hub.request(
    "/api/healing/worker/tasks/" + f.taskId + "/proposal",
    {
      method: "POST",
      headers: f.worker,
      body: {
        ...f.auth,
        submissionId: randomUUID(),
        summary: "Extra check",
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
            summary: JSON.stringify(checks.map((id) => ({ id, exitCode: 1 }))),
          },
          testsRun: [...checks, "extra"],
          checksPass: [...checks, "extra"],
          checksFail: [],
        },
      },
    },
  );
  assert.equal(result.status, 422);
  assert.equal((await result.json()).error.code, "REPAIR_SCOPE_DENIED");
  const snapshot = await f.http("/api/healing/snapshot");
  assert.equal(snapshot.tasks[0].proposal, undefined);
  assert.ok(
    snapshot.activity.some(
      (e) => e.taskId === f.taskId && e.action === "repair-action-denied",
    ),
  );
});

for (const endpoint of ["complete", "cancelled"]) {
  test(
    "denial stays in the owning project exactly once on " + endpoint,
    async (t) => {
      const f = await managedBuild(t);
      if (endpoint === "cancelled")
        await f.http("/api/healing/tasks/" + f.taskId + "/cancel", {
          expectedRevision: f.task.revision,
        });
      const config = JSON.parse(
        await readFile(
          join(f.hub.rootDir, "configs/healing-config.example.json"),
          "utf8",
        ),
      );
      const file = join(f.hub.rootDir, "configs/healing-config.json");
      const count = async () =>
        (await f.http("/api/healing/snapshot")).activity.filter(
          (e) => e.action === "repair-action-denied" && e.taskId === f.taskId,
        ).length;
      await writeFile(
        file,
        JSON.stringify({
          ...config,
          project: { ...config.project, id: "another" },
        }),
      );
      const body = {
        ...f.auth,
        result: {
          success: false,
          action: "failed",
          error: { code: "REPAIR_SCOPE_DENIED", message: "blocked" },
        },
      };
      for (let i = 0; i < 2; i++)
        await f.http(
          "/api/healing/worker/tasks/" + f.taskId + "/" + endpoint,
          body,
          f.worker,
        );
      assert.equal(await count(), 0);
      await writeFile(file, JSON.stringify(config));
      assert.equal(await count(), 1);
    },
  );
}

test("scope denial removes private parameters from task and receipts", async (t) => {
  const f = await queuedBuild(t);
  const p = await f.http(proposePath, f.proposal);
  await f.http(decisionPath, f.decide(p.id));
  const { lease } = await f.claim(1);
  const secret = "private-argv";
  await f.http(
    "/api/healing/worker/tasks/" + f.taskId + "/complete",
    {
      leaseId: lease.id,
      workerId: "http-worker",
      result: {
        success: false,
        action: "failed",
        logs: [secret],
        evidence: { beforeState: secret },
        error: {
          code: "REPAIR_SCOPE_DENIED",
          message: secret,
          retriable: true,
        },
      },
    },
    f.worker,
  );
  const snapshot = await f.http("/api/healing/snapshot");
  assert.equal(snapshot.tasks[0].result.error.retriable, false);
  assert.ok(!JSON.stringify(snapshot).includes(secret));
});

test("repeated identical pending polls share one audit record and do not block activation", async (t) => {
  const f = await queuedBuild(t);
  const p = await f.http(proposePath, f.proposal);
  for (let i = 0; i < 5; i++) await f.assertDenied(1);
  const snapshot = await f.http("/api/healing/snapshot");
  assert.equal(
    snapshot.activity.filter((e) => e.action === "repair-action-denied").length,
    1,
  );
  await f.http(decisionPath, f.decide(p.id));
  assert.equal((await f.claim(1)).task.task.id, f.taskId);
});

test("before opt-in a legacy Worker can claim a Jenkins diagnosis", async (t) => {
  const { taskId, claim } = await queuedBuild(t);
  const legacy = await claim();
  assert.equal(legacy.task.task.id, taskId);
  assert.equal(legacy.lease.phase, "diagnose");
});

test("a first proposal locks queued Jenkins work even after rejection until v1 approval", async (t) => {
  const { http, read, proposal, policy, decide, claim, taskId, assertDenied } =
    await queuedBuild(t);
  const first = await http(proposePath, proposal);
  await assertDenied();
  await assertDenied(1);
  await http(decisionPath, decide(first.id, "reject"));
  assert.deepEqual(await read(), empty);
  await assertDenied();
  await assertDenied(1);

  const retry = await http(proposePath, proposal);
  await http(decisionPath, decide(retry.id));
  const granted = await claim(1);
  assert.equal(granted.task.task.id, taskId);
  assert.deepEqual(granted.context.safety.repairPolicy, policy);
});

test("managed Jenkins claims require v1 and an explicit matching repo and branch", async (t) => {
  const { http, proposal, policy, decide, claim, taskId, assertDenied } =
    await queuedBuild(t);
  const { id } = await http(proposePath, proposal);
  await http(decisionPath, decide(id));
  await assertDenied();
  for (const target of [
    { repo: undefined, branch: undefined },
    { repo: undefined },
    { branch: undefined },
    { repo: "another/repo" },
    { branch: "other-branch" },
  ]) {
    await assertDenied(1, target);
  }
  const granted = await claim(1);
  assert.equal(granted.task.task.id, taskId);
  assert.equal(granted.lease.phase, "diagnose");
  assert.deepEqual(granted.context.safety.repairPolicy, policy);
});
