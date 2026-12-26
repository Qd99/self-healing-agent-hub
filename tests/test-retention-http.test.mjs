import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import test from "node:test";
import { createV20Hub } from "./helpers/v20-hub.mjs";

const runner = "/api/healing/advanced/runner/test-retention";
const manager = "/api/healing/advanced/test-retention";
const policyPath = manager + "/policy";
const decisionPath = manager + "/decision";
const defaults = {
  version: 0,
  minNewCoverage: 1,
  minMutationPercent: 80,
  maxAddedMs: 30_000,
};
const stricter = { minNewCoverage: 2, minMutationPercent: 90, maxAddedMs: 30 };
const baseline = {
  passed: true,
  durationMs: 100,
  coveredLines: ["src/cart.js:2"],
  coveredBranches: ["src/cart.js:2:0:1"],
  killedMutants: ["m1", "m2", "m3", "m4", "m5"],
  survivedMutants: ["m6", "m7", "m8", "m9", "m10"],
};

function submission(
  scope,
  {
    line = true,
    branch = false,
    kills = 4,
    addedMs = 0,
    policyVersion = 0,
  } = {},
) {
  const requestId = randomUUID();
  const content = `import test from "node:test";\ntest("购物车 privateCartSource-${requestId}", () => {});\n`;
  return {
    ...scope,
    requestId,
    baselineSha: "a".repeat(40),
    policyVersion,
    test: {
      path: "tests/cart.test.mjs",
      content,
      sha256: createHash("sha256").update(content, "utf8").digest("hex"),
    },
    baseline,
    candidate: {
      ...baseline,
      durationMs: baseline.durationMs + addedMs,
      coveredLines: line
        ? [...baseline.coveredLines, "src/cart.js:3"]
        : baseline.coveredLines,
      coveredBranches: branch
        ? [...baseline.coveredBranches, "src/cart.js:2:0:0"]
        : baseline.coveredBranches,
      killedMutants: [
        ...baseline.killedMutants,
        ...baseline.survivedMutants.slice(0, kills),
      ],
      survivedMutants: baseline.survivedMutants.slice(kills),
    },
  };
}

function assertNoSource(value) {
  assert.doesNotMatch(JSON.stringify(value), /privateCartSource|"content":/);
}

const bearer = (token) => ({ Authorization: `Bearer ${token}` });

async function fixture(t) {
  const qaToken = randomUUID();
  const hub = await createV20Hub(t, {
    integrationsEnv: {
      HUB_ADVANCED_ENABLED: "1",
      HUB_QA_RUNNER_TOKEN: qaToken,
    },
  });
  const { cookie, csrf, body } = await hub.login();
  const { id: projectId, repo } = body.snapshot.project;
  const scope = { projectId, repo };
  const qa = bearer(qaToken);
  const session = { Cookie: cookie, Origin: hub.base };
  const admin = { ...session, "X-Heal-CSRF": csrf };

  async function http(path, headers, payload, status = 200) {
    const method = payload === undefined ? "GET" : "POST";
    const response = await hub.request(path, {
      method,
      headers,
      body: payload,
    });
    const result = await response.json();
    assert.equal(
      response.status,
      status,
      `${method} ${path} → ${response.status} ${result.error?.code ?? ""}`,
    );
    return result;
  }

  async function snapshot() {
    const state = await http(manager, session);
    assertNoSource(state);
    return state;
  }

  async function submit(input, retained, warning = false) {
    const result = await http(runner, qa, input);
    assertNoSource(result);
    assert.ok(result.id);
    assert.equal(result.retained, retained);
    assert.equal(result.warning, warning);
    assert.ok(Array.isArray(result.reasons));
    if (retained) assert.deepEqual(result.reasons, []);
    else assert.ok(result.reasons.length > 0);
    return result;
  }

  return { hub, scope, qa, session, admin, http, snapshot, submit };
}

test("only an independent QA bearer may submit and it cannot access management", async (t) => {
  const { hub, scope, qa, admin, http, submit, snapshot } = await fixture(t);
  const input = submission(scope);
  for (const headers of [
    {},
    bearer(hub.workerToken),
    bearer(hub.token),
    admin,
    { ...qa, Cookie: admin.Cookie },
    { ...qa, Origin: hub.base },
  ]) {
    await http(runner, headers, input, 401);
  }
  await http(manager, qa, undefined, 401);
  assert.deepEqual((await snapshot()).decisions, []);
  const result = await submit(input, true);
  await http(
    `${manager}?id=${encodeURIComponent(result.id)}`,
    qa,
    undefined,
    401,
  );
});

test("mismatched mutant sets and altered test bytes never enter the ledger", async (t) => {
  const { scope, qa, http, snapshot } = await fixture(t);
  const differentSet = submission(scope);
  differentSet.candidate.survivedMutants = ["m11"];
  const altered = submission(scope);
  altered.test.content += " ";
  for (const input of [differentSet, altered]) {
    const error = await http(runner, qa, input, 400);
    assert.equal(error.error.code, "INVALID_REQUEST");
    assertNoSource(error);
  }
  assert.deepEqual((await snapshot()).decisions, []);
});

test("unchanged coverage and insufficient new kills each veto retention", async (t) => {
  const { scope, submit, http, session, snapshot } = await fixture(t);
  const noCoverage = await submit(
    submission(scope, { line: false, kills: 5 }),
    false,
  );
  // 8/10 overall would pass, but only 3/5 baseline survivors were newly killed.
  const lowMutation = await submit(submission(scope, { kills: 3 }), false);
  const neither = await submit(
    submission(scope, { line: false, kills: 3 }),
    false,
  );
  assert.deepEqual(noCoverage.reasons, ["NO_COVERAGE_GAIN"]);
  assert.deepEqual(lowMutation.reasons, ["MUTATION_BELOW_THRESHOLD"]);
  assert.equal(lowMutation.metrics.newKills, 3);
  assert.equal(lowMutation.metrics.survivors, 5);
  assert.deepEqual(neither.reasons, [
    ...noCoverage.reasons,
    ...lowMutation.reasons,
  ]);
  const { decisions } = await snapshot();
  for (const { id } of [noCoverage, lowMutation, neither]) {
    assert.ok(decisions.some((row) => row.id === id && row.retained === false));
    const detail = await http(
      `${manager}?id=${encodeURIComponent(id)}`,
      session,
    );
    assert.equal(detail.id, id);
    assert.equal(detail.retained, false);
    assertNoSource(detail);
  }
});

test("one new line or branch and 80% new kills retain source only in detail, warning on excess added time", async (t) => {
  const { scope, submit, http, session, snapshot } = await fixture(t);
  const atLimit = submission(scope, { addedMs: 30_000 });
  const overLimit = submission(scope, {
    line: false,
    branch: true,
    addedMs: 30_001,
  });
  const fast = await submit(atLimit, true);
  const slow = await submit(overLimit, true, true);
  assert.equal(fast.metrics.newLines, 1);
  assert.equal(fast.metrics.newBranches, 0);
  assert.equal(slow.metrics.newLines, 0);
  assert.equal(slow.metrics.newBranches, 1);
  const overview = await http("/api/healing/snapshot", session);
  assertNoSource(overview);
  assert.ok(
    overview.activity.some(
      (entry) => entry.action === "test-retained" && entry.level === "warning",
    ),
  );
  const { decisions } = await snapshot();
  for (const [result, input] of [
    [fast, atLimit],
    [slow, overLimit],
  ]) {
    assert.ok(
      decisions.some((row) => row.id === result.id && row.retained === true),
    );
    const detail = await http(
      `${manager}?id=${encodeURIComponent(result.id)}`,
      session,
    );
    assert.equal(detail.id, result.id);
    assert.equal(detail.retained, true);
    assert.equal(detail.test.content, input.test.content);
  }
});

test("session writes require CSRF and only approval activates proposed thresholds", async (t) => {
  const { scope, qa, session, admin, http, snapshot, submit } =
    await fixture(t);
  const initial = await snapshot();
  assert.deepEqual(initial.policy, defaults);
  assert.equal(initial.pending, null);
  const proposal = {
    ...scope,
    expectedVersion: 0,
    ...stricter,
    reason: "提高购物车测试入库门槛",
  };
  async function denyWrites(path, payload) {
    await http(path, qa, payload, 401);
    for (const headers of [
      session,
      { ...session, "X-Heal-CSRF": randomUUID() },
    ]) {
      const denied = await http(path, headers, payload, 403);
      assert.equal(denied.error.code, "CSRF_REJECTED");
    }
  }
  await denyWrites(policyPath, proposal);
  assert.deepEqual((await snapshot()).pending, initial.pending);
  const { id } = await http(policyPath, admin, proposal);
  assert.ok(id);
  const approve = {
    ...scope,
    id,
    decision: "approve",
    reason: "确认收紧覆盖和变异阈值",
  };
  await denyWrites(decisionPath, approve);
  const pending = await snapshot();
  assert.equal(pending.pending.id, id);
  assert.deepEqual(pending.policy, defaults);
  await submit(submission(scope), true);

  await http(decisionPath, admin, approve);
  const approved = await snapshot();
  assert.deepEqual(approved.policy, { version: 1, ...stricter });
  assert.deepEqual(approved.pending, initial.pending);
  await submit(submission(scope, { policyVersion: 1, kills: 5 }), false);
  await submit(submission(scope, { policyVersion: 1, branch: true }), false);
  await submit(
    submission(scope, {
      policyVersion: 1,
      branch: true,
      kills: 5,
      addedMs: 31,
    }),
    true,
    true,
  );
});

test("rejecting a pending proposal leaves both policy and effective gates unchanged", async (t) => {
  const { scope, admin, http, snapshot, submit } = await fixture(t);
  const before = await snapshot();
  const { id } = await http(policyPath, admin, {
    ...scope,
    expectedVersion: 0,
    ...stricter,
    reason: "提议缩短新增测试的时间预算",
  });
  assert.ok(id);
  assert.equal((await snapshot()).pending.id, id);
  await http(decisionPath, admin, {
    ...scope,
    id,
    decision: "reject",
    reason: "继续沿用现有时间预算",
  });
  const after = await snapshot();
  assert.deepEqual(after.pending, before.pending);
  assert.deepEqual(after.policy, before.policy);
  await submit(submission(scope, { addedMs: 31 }), true);
});
