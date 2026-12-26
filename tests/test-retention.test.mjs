import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  copyFile,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createHealingService } from "../apps/healing-hub/src/console-service.mjs";

const manager = { id: "admin", name: "Reviewer" };
const scope = { projectId: "sample", repo: "org/cart" };
const content = "test('cart sentinel', () => checkCart());\n";
const baseline = {
  passed: true,
  durationMs: 100,
  coveredLines: ["src/cart.js:1"],
  coveredBranches: [],
  killedMutants: ["old"],
  survivedMutants: ["a", "b", "c", "d", "e"],
};
const candidate = {
  ...baseline,
  durationMs: 30100,
  coveredBranches: ["src/cart.js:3:0:1"],
  killedMutants: ["old", "a", "b", "c", "d"],
  survivedMutants: ["e"],
};
const request = {
  ...scope,
  requestId: "ci-1",
  baselineSha: "a".repeat(40),
  policyVersion: 0,
  test: {
    path: "tests/cart.test.mjs",
    content,
    sha256: createHash("sha256").update(content).digest("hex"),
  },
  baseline,
  candidate,
};
const proposal = {
  ...scope,
  expectedVersion: 0,
  minNewCoverage: 2,
  minMutationPercent: 95,
  maxAddedMs: 100,
  reason: "Require deeper coverage",
};

test("nested test code and spec files cannot inflate production coverage", async (t) => {
  const f = await fixture(t);
  for (const path of [
    "src/__tests__/cart.test.mjs",
    "packages/cart/tests/foo.js",
    "src/cart.spec.ts",
    "lib/cart.test.js",
    "src/cart_test.py",
  ]) {
    await assert.rejects(
      f.gate.submit({
        ...request,
        candidate: {
          ...candidate,
          coveredBranches: [],
          coveredLines: [...baseline.coveredLines, path + ":1"],
        },
      }),
      { status: 400 },
    );
  }
  assert.equal((await f.gate.read()).decisions.length, 0);
});

for (const [name, edit] of [
  [
    "rejected proposal becomes approved",
    (s) => {
      s.testRetention[1].type = "approve";
    },
  ],
  [
    "artifact moved between projects",
    (s) => {
      s.testRetention[2].scope = JSON.stringify(["other", scope.repo]);
    },
  ],
  [
    "replayed counts altered",
    (s) => {
      s.testRetention[2].metrics.newKills = 5;
    },
  ],
  [
    "discarded test resurrected",
    (s) => {
      const row = s.testRetention[3];
      row.metrics.newLines = 1;
      row.test.content = content;
    },
  ],
  ["missing rejection audit", (s) => s.activity.shift()],
  [
    "audit message changed",
    (s) => {
      s.activity[0].message = "accepted";
    },
  ],
  ["history truncated", (s) => s.testRetention.pop()],
]) {
  test("restore refuses inconsistent retention history: " + name, async (t) => {
    const f = await fixture(t);
    const { id } = await f.gate.propose(proposal, manager);
    await f.gate.decide(
      { ...scope, id, decision: "reject", reason: "No change" },
      manager,
    );
    await f.gate.submit(request);
    await f.gate.submit({
      ...request,
      requestId: "no-gain",
      candidate: { ...candidate, coveredBranches: [] },
    });
    await f.restart(edit);
    await assert.rejects(f.gate.read(), { code: "STORE_INVALID" });
  });
}
async function fixture(t, options = {}) {
  const rootDir = await mkdtemp(join(tmpdir(), "test-retention-"));
  const cfg = join(rootDir, "configs");
  await mkdir(cfg);
  await copyFile(
    new URL("../configs/healing-rules.example.json", import.meta.url),
    join(cfg, "healing-rules.example.json"),
  );
  const config = JSON.parse(
    await readFile(
      new URL("../configs/healing-config.example.json", import.meta.url),
      "utf8",
    ),
  );
  const use = async (id) => {
    config.project = { ...config.project, id, repo: scope.repo };
    await writeFile(join(cfg, "healing-config.json"), JSON.stringify(config));
  };
  await use(scope.projectId);
  const open = () =>
    createHealingService({
      rootDir,
      integrationsEnv: { HUB_ADVANCED_ENABLED: "1" },
      ...options,
    });
  let service = open();
  t.after(async () => {
    await service.close();
    await rm(rootDir, { recursive: true, force: true });
  });
  assert.ok(service.testRetention);
  return {
    use,
    get gate() {
      return service.testRetention;
    },
    snapshot: () => service.snapshot(),
    claim: () =>
      service.claim({ workerId: "qa-idle", engineId: "fast" }, "idle"),
    file: join(rootDir, ".healing/test-retention/console-state.json"),
    async restart(edit) {
      await service.close();
      if (edit) {
        const state = JSON.parse(await readFile(this.file, "utf8"));
        edit(state);
        await writeFile(this.file, JSON.stringify(state));
      }
      service = open();
    },
  };
}

test("a damaged retained test cannot disable task claims or the management snapshot", async (t) => {
  const f = await fixture(t);
  await f.gate.submit(request);
  await f.restart((state) => {
    state.testRetention[0].test.content += "x";
  });
  await assert.rejects(f.gate.read(), { code: "STORE_INVALID" });
  assert.equal((await f.claim()).task, null);
  assert.equal((await f.snapshot()).testRetentionError, "STORE_INVALID");
});

test("a pending policy can always be resolved after new reports exhaust their quota", async (t) => {
  const f = await fixture(t, { maxBytes: 24000 });
  const { id } = await f.gate.propose(proposal, manager);
  let blocked = false;
  for (let i = 0; i < 30; i++) {
    try {
      await f.gate.submit({ ...request, requestId: "report-" + i });
    } catch (error) {
      assert.equal(error.code, "TEST_RETENTION_FULL");
      blocked = true;
      break;
    }
  }
  assert.ok(blocked);
  await f.gate.decide(
    { ...scope, id, decision: "reject", reason: "退回".repeat(140) },
    manager,
  );
  assert.equal((await f.gate.read()).pending, null);
  assert.equal((await f.claim()).task, null);
});

test("the measured request and persisted reply are independent of caller mutations", async (t) => {
  const f = await fixture(t);
  const body = structuredClone(request);
  const pending = f.gate.submit(body);
  body.test.path = "tests/unmeasured.test.js";
  const result = await pending;
  result.metrics.newKills = 0;
  assert.deepEqual((await f.gate.read(result.id)).test, request.test);
  assert.equal((await f.gate.submit(request)).metrics.newKills, 4);
});

test("rejects zero coverage and already-killed mutants without retaining test content", async (t) => {
  const f = await fixture(t);
  for (const [requestId, changes, reason] of [
    ["no-delta", { coveredBranches: [] }, "NO_COVERAGE_GAIN"],
    [
      "dead",
      {
        killedMutants: baseline.killedMutants,
        survivedMutants: baseline.survivedMutants,
      },
      "NO_NEW_KILLS",
    ],
    [
      "weak",
      { killedMutants: ["old", "a"], survivedMutants: ["b", "c", "d", "e"] },
      "MUTATION_BELOW_THRESHOLD",
    ],
    ["red", { passed: false }, "TEST_FAILED"],
    ["lost", { coveredLines: [] }, "COVERAGE_REGRESSION"],
    [
      "revived",
      { killedMutants: ["a", "b", "c", "d", "e"], survivedMutants: ["old"] },
      "MUTATION_REGRESSION",
    ],
  ]) {
    const result = await f.gate.submit({
      ...request,
      requestId,
      candidate: { ...candidate, ...changes },
    });
    assert.equal(result.retained, false);
    assert.ok(result.reasons.includes(reason));
    assert.equal((await f.gate.read(result.id)).test.content, undefined);
    assert.ok(
      (await f.snapshot()).activity.some(
        (e) => e.action === "test-discarded" && e.message.includes(reason),
      ),
    );
  }
  assert.ok(!(await readFile(f.file, "utf8")).includes("cart sentinel"));
});

test("exact 80% and a branch gain retain bytes, time overrun only warns, replay survives restart", async (t) => {
  const f = await fixture(t);
  const results = await Promise.all(
    Array.from({ length: 6 }, () => f.gate.submit(request)),
  );
  for (const r of results) assert.deepEqual(r, results[0]);
  const [pass] = results;
  assert.equal(pass.retained, true);
  assert.equal(pass.warning, false);
  assert.equal(pass.metrics.newKills, 4);
  assert.equal(pass.metrics.newBranches, 1);
  assert.equal(pass.metrics.newLines, 0);
  assert.equal(pass.test.content, undefined);
  assert.equal((await f.gate.read()).decisions.length, 1);
  assert.equal(
    (await f.snapshot()).activity.filter((e) => e.action === "test-retained")
      .length,
    1,
  );
  await f.restart();
  assert.deepEqual(await f.gate.submit(request), pass);
  assert.deepEqual((await f.gate.read(pass.id)).test, request.test);
  await assert.rejects(
    f.gate.submit({ ...request, baselineSha: "b".repeat(40) }),
    { status: 409 },
  );
  const slow = await f.gate.submit({
    ...request,
    requestId: "slow",
    candidate: { ...candidate, durationMs: 30101 },
  });
  assert.equal(slow.retained, true);
  assert.equal(slow.warning, true);
  assert.ok(
    (await f.snapshot()).activity.some(
      (e) =>
        e.action === "test-retained" &&
        e.level === "warning" &&
        e.message.includes("30001"),
    ),
  );
  for (const response of [await f.gate.read(), await f.snapshot()])
    assert.ok(!JSON.stringify(response).includes("cart sentinel"));
});

test("disabled retention never opens a ledger or changes the task snapshot", async (t) => {
  const f = await fixture(t, { integrationsEnv: {} });
  await assert.rejects(f.gate.read(), { status: 403 });
  await assert.rejects(f.gate.submit(request), { status: 403 });
  await assert.rejects(f.gate.propose(proposal, manager), { status: 403 });
  await assert.rejects(readFile(f.file), { code: "ENOENT" });
  assert.equal((await f.snapshot()).testRetentionError, undefined);
});

test("no surviving baseline mutants cannot count as a perfect mutation score", async (t) => {
  const f = await fixture(t);
  const result = await f.gate.submit({
    ...request,
    baseline: { ...baseline, survivedMutants: [] },
    candidate: {
      ...candidate,
      killedMutants: baseline.killedMutants,
      survivedMutants: [],
    },
  });
  assert.deepEqual(result.reasons, ["NO_NEW_KILLS"]);
  assert.equal(result.retained, false);
});

test("a decision is pinned to an immutable threshold proposal and stale submissions fail closed", async (t) => {
  const f = await fixture(t);
  const change = await f.gate.propose(proposal, manager);
  const decision = {
    ...scope,
    id: change.id,
    decision: "approve",
    reason: "Verified",
  };
  assert.equal((await f.gate.read()).policy.version, 0);
  await assert.rejects(
    f.gate.propose({ ...proposal, minNewCoverage: 4 }, manager),
    { status: 409 },
  );
  await assert.rejects(
    f.gate.decide({ ...decision, minNewCoverage: 0 }, manager),
    { status: 400 },
  );
  const original = await f.gate.submit(request);
  await f.restart();
  await f.gate.decide(decision, manager);
  const policy = (await f.gate.read()).policy;
  assert.equal(policy.version, 1);
  assert.equal(policy.minMutationPercent, 95);
  const events = (await f.snapshot()).activity;
  assert.equal(
    events.filter((e) => e.action === "test-policy-approved").length,
    1,
  );
  assert.equal(
    events.filter((e) => e.action === "test-policy-proposed").length,
    1,
  );
  assert.equal(
    events.some((e) => e.retentionDigest !== undefined),
    false,
  );
  await assert.rejects(f.gate.decide(decision, manager), { status: 409 });
  await assert.rejects(f.gate.propose(proposal, manager), { status: 409 });
  assert.deepEqual(await f.gate.submit(request), original);
  await assert.rejects(f.gate.submit({ ...request, requestId: "new" }), {
    status: 409,
  });
  const denied = await f.gate.submit({
    ...request,
    requestId: "new",
    policyVersion: 1,
  });
  assert.deepEqual(denied.reasons, [
    "COVERAGE_BELOW_THRESHOLD",
    "MUTATION_BELOW_THRESHOLD",
  ]);
  assert.deepEqual(denied.policy, policy);
});

test("untrusted values and incomparable evidence never enter the ledger", async (t) => {
  const f = await fixture(t);
  for (const change of [
    { test: { ...request.test, content: content + " " } },
    { test: { ...request.test, path: "tests/../cart.test.js" } },
    { repo: "other/repo" },
    { projectId: "other" },
    { retained: true },
    {
      candidate: {
        ...candidate,
        killedMutants: ["a", "b", "c", "d", "e", "old", "a"],
      },
    },
    { candidate: { ...candidate, survivedMutants: [] } },
    { candidate: { ...candidate, survivedMutants: ["e", "old"] } },
    { candidate: { ...candidate, coveredLines: ["src/cart.js:01"] } },
    { candidate: { ...candidate, coveredLines: ["tests/cart.test.mjs:1"] } },
    { baseline: { ...baseline, passed: false } },
    { baselineSha: "" },
    { candidate: { ...candidate, durationMs: -1 } },
  ])
    await assert.rejects(f.gate.submit({ ...request, ...change }));
  for (const change of [
    { minNewCoverage: 0 },
    { minMutationPercent: 0 },
    { minMutationPercent: 101 },
    { maxAddedMs: -1 },
    { reason: "" },
  ])
    await assert.rejects(f.gate.propose({ ...proposal, ...change }, manager));
  assert.equal((await f.gate.read()).decisions.length, 0);
  assert.equal((await f.gate.read()).pending, null);
});

test("project switch hides decisions, artifacts, policy requests and audit even on the same repo", async (t) => {
  const f = await fixture(t);
  const item = await f.gate.submit(request);
  const change = await f.gate.propose(proposal, manager);
  await f.use("other");
  assert.equal((await f.gate.read()).decisions.length, 0);
  assert.equal((await f.gate.read()).pending, null);
  await assert.rejects(f.gate.read(item.id), { status: 404 });
  await assert.rejects(
    f.gate.decide(
      {
        ...scope,
        projectId: "other",
        id: change.id,
        decision: "approve",
        reason: "wrong",
      },
      manager,
    ),
  );
  assert.ok(
    !(await f.snapshot()).activity.some((e) => e.action.startsWith("test-")),
  );
  await f.use(scope.projectId);
  assert.equal((await f.gate.read()).pending.id, change.id);
});
