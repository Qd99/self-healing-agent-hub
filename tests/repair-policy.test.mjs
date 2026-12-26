import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import test from "node:test";
import {
  createRepairPolicyService,
  repairPolicyFor,
  validateRepairPolicies,
} from "../apps/healing-hub/src/repair-policy.mjs";
import { projectOf } from "../apps/healing-hub/src/workbench-records.mjs";

const manager = { id: "manager", name: "Reviewer" };
const project = { id: "cart", repo: "org/cart", defaultBranch: "main" };
const scope = { projectId: project.id, repo: project.repo };
const proposal = {
  ...scope,
  branch: "main",
  expectedRevision: 0,
  checks: [{ id: "unit", digest: "a".repeat(64) }],
  prepareDigest: null,
  writePaths: ["src/cart/", "tests/cart.mjs"],
  allowPublish: false,
  reason: "npm run private-check",
};
const denied = { code: "REPAIR_SCOPE_DENIED" };
const conflict = { code: "STATE_CONFLICT" };
const invalid = { code: "INVALID_REQUEST" };
const decision = (id, choice = "approve") => ({
  ...scope,
  id,
  decision: choice,
  reason: "private review",
});

function fixture() {
  const state = { tasks: [], activity: [] };
  const config = { project: { ...project } };
  const service = createRepairPolicyService({
    store: { read: async () => state },
    loadConfig: async () => config,
    async mutate(actor, operation, snapshot) {
      assert.equal(snapshot, false);
      await Promise.resolve();
      const draft = structuredClone(state);
      const result = operation(draft, config, actor, new Date());
      assert.equal(result.changed, true);
      validateRepairPolicies(draft);
      Object.assign(state, draft);
      return result.value;
    },
    audit(draft, action, message, actor, at) {
      assert.equal(actor, manager);
      draft.activity.unshift({ action, message, actor: actor.name, at });
    },
  });
  return { service, state, config };
}

function leased(owner = project, phase = "diagnose") {
  return {
    projectScope: projectOf(owner),
    task: {
      payload: { repo: owner.repo, context: { source: { kind: "jenkins" } } },
    },
    lease: { phase, expiresAt: "2099-01-01T00:00:00Z" },
  };
}

test("first rejection stays managed and re-proposal needs a fresh decision", async () => {
  const { service, state } = fixture();
  validateRepairPolicies(state);
  assert.equal(repairPolicyFor(state, project), undefined);
  assert.deepEqual(await service.read(), { active: null, pending: null });
  const first = await service.propose(proposal, manager);
  assert.equal(repairPolicyFor(state, project), null);
  assert.deepEqual(await service.read(), { active: null, pending: first });
  await assert.rejects(service.propose(proposal, manager), conflict);
  await service.decide(decision(first.id, "reject"), manager);
  assert.deepEqual(await service.read(), { active: null, pending: null });
  assert.equal(
    repairPolicyFor(JSON.parse(JSON.stringify(state)), project),
    null,
  );
  const second = await service.propose(proposal, manager);
  assert.notEqual(second.id, first.id);
  assert.equal(second.policy.revision, 1);
  await assert.rejects(service.decide(decision(first.id), manager), conflict);
  await service.decide(decision(second.id), manager);
  assert.deepEqual(repairPolicyFor(state, project), second.policy);
  await assert.rejects(service.decide(decision(second.id), manager), conflict);
});

test("approval freezes submitted values and rejects extra fields, malformed input and stale revisions", async () => {
  const { service, state } = fixture();
  for (const patch of [
    { revision: 8 },
    { reason: " " },
    { expectedRevision: "0" },
    { writePaths: ["src/../private"] },
    { checks: [{ id: "unit", digest: "npm run private-check" }] },
    { allowPublish: 1 },
  ]) {
    await assert.rejects(
      service.propose({ ...proposal, ...patch }, manager),
      invalid,
    );
  }
  assert.equal(repairPolicyFor(state, project), undefined);
  const input = structuredClone(proposal);
  const request = service.propose(input, manager);
  input.writePaths[0] = "other/";
  const pending = await request;
  const expected = {
    revision: 1,
    repo: project.repo,
    branch: proposal.branch,
    checks: proposal.checks,
    prepareDigest: null,
    writePaths: proposal.writePaths,
    allowPublish: false,
  };
  assert.deepEqual(pending.policy, expected);
  pending.policy.checks[0].digest = "b".repeat(64);
  (await service.read()).pending.policy.allowPublish = true;
  for (const patch of [
    { allowPublish: true },
    { policy: expected },
    { decision: "edit" },
    { reason: "" },
  ]) {
    await assert.rejects(
      service.decide({ ...decision(pending.id), ...patch }, manager),
      invalid,
    );
  }
  await service.decide(decision(pending.id), manager);
  assert.deepEqual(await service.read(), { active: expected, pending: null });
  await assert.rejects(service.propose(proposal, manager), conflict);
  const changed = {
    ...proposal,
    expectedRevision: 1,
    allowPublish: true,
    prepareDigest: "b".repeat(64),
  };
  const rejected = await service.propose(changed, manager);
  assert.deepEqual(repairPolicyFor(state, project), expected);
  await service.decide(decision(rejected.id, "reject"), manager);
  assert.deepEqual(repairPolicyFor(state, project), expected);
  const approved = await service.propose(changed, manager);
  await service.decide(decision(approved.id), manager);
  assert.deepEqual(repairPolicyFor(state, project), {
    ...expected,
    revision: 2,
    allowPublish: true,
    prepareDigest: changed.prepareDigest,
  });
});

test("audit messages contain only the revision and the proposed policy digest", async () => {
  const { state, service } = fixture();
  const rejected = await service.propose(proposal, manager);
  await service.decide(decision(rejected.id, "reject"), manager);
  const pending = await service.propose(proposal, manager);
  await service.decide(decision(pending.id), manager);
  const hash = createHash("sha256")
    .update(JSON.stringify(pending.policy))
    .digest("hex");
  assert.equal(state.activity.length, 4);
  for (const event of state.activity) {
    assert.equal(event.projectScope, projectOf(project));
    assert.equal(event.message, `v1 · ${hash}`);
  }
  assert.doesNotMatch(JSON.stringify(state), /private-check|private review/);
});

test("scopes isolate project and repository, including pending approvals", async () => {
  const { service, config, state } = fixture();
  const first = await service.propose(proposal, manager);
  for (const other of [
    { ...project, id: "other" },
    { ...project, repo: "org/other" },
  ]) {
    config.project = other;
    const otherScope = { projectId: other.id, repo: other.repo };
    assert.equal(repairPolicyFor(state, other), undefined);
    assert.deepEqual(await service.read(), { active: null, pending: null });
    await assert.rejects(service.propose(proposal, manager), denied);
    await assert.rejects(service.decide(decision(first.id), manager), denied);
    const pending = await service.propose(
      { ...proposal, ...otherScope },
      manager,
    );
    await assert.rejects(
      service.decide({ ...decision(first.id), ...otherScope }, manager),
      conflict,
    );
    await service.decide({ ...decision(pending.id), ...otherScope }, manager);
    assert.deepEqual(repairPolicyFor(state, other), pending.policy);
    assert.equal(repairPolicyFor(state, project), null);
  }
  config.project = project;
  assert.deepEqual((await service.read()).pending, first);
});

test("branch changes neither reset management nor revive stale revisions", async () => {
  const { service, config, state } = fixture();
  const first = await service.propose(proposal, manager);
  await service.decide(decision(first.id), manager);
  const change = { ...proposal, expectedRevision: 1 };
  const stale = await service.propose(change, manager);
  config.project.defaultBranch = "next";
  assert.equal(repairPolicyFor(state, config.project), null);
  assert.deepEqual(await service.read(), {
    active: first.policy,
    pending: stale,
  });
  await assert.rejects(service.decide(decision(stale.id), manager), denied);
  await service.decide(decision(stale.id, "reject"), manager);
  await assert.rejects(service.propose(change, manager), denied);
  const next = await service.propose({ ...change, branch: "next" }, manager);
  await service.decide(decision(next.id), manager);
  assert.equal(repairPolicyFor(state, config.project).revision, 2);
  assert.equal(repairPolicyFor(state, project), null);
});

test("Jenkins leases block enrollment and activation, including leases acquired after proposal", async () => {
  const { service, state } = fixture();
  state.tasks.push(leased());
  await assert.rejects(service.propose(proposal, manager), conflict);
  assert.equal(repairPolicyFor(state, project), undefined);
  delete state.tasks[0].projectScope;
  await assert.rejects(service.propose(proposal, manager), conflict);
  state.tasks = [
    leased({ ...project, id: "other" }),
    leased({ ...project, repo: "org/other" }),
  ];
  const manual = leased();
  delete manual.task.payload.context.source;
  state.tasks.push(manual);
  const first = await service.propose(proposal, manager);
  await service.decide(decision(first.id), manager);
  const next = await service.propose(
    { ...proposal, expectedRevision: 1 },
    manager,
  );
  state.tasks.push(leased(project, "execute"));
  await assert.rejects(service.decide(decision(next.id), manager), conflict);
  assert.deepEqual(await service.read(), {
    active: first.policy,
    pending: next,
  });
  assert.equal(state.activity.length, 3);
  const task = state.tasks.at(-1);
  task.terminalLease = task.lease;
  delete task.lease;
  await service.decide(decision(next.id), manager);
  assert.deepEqual(repairPolicyFor(state, project), next.policy);
});

test("stored policies reject malformed rows, duplicate scopes and mismatched next revisions", async () => {
  const { service, state } = fixture();
  const first = await service.propose(proposal, manager);
  await service.decide(decision(first.id), manager);
  await service.propose({ ...proposal, expectedRevision: 1 }, manager);
  const saved = JSON.parse(JSON.stringify(state));
  validateRepairPolicies(saved);
  const [row] = saved.repairPolicies;
  for (const repairPolicies of [
    null,
    {},
    [row, row],
    [{ ...row, active: { ...row.active, repo: "org/other" } }],
    [{ ...row, pending: { ...row.pending, policy: row.active } }],
    [{ ...row, pending: { ...row.pending, id: "bad" } }],
    [
      {
        ...row,
        pending: {
          id: randomUUID(),
          policy: { ...row.pending.policy, checks: null },
        },
      },
    ],
  ]) {
    assert.throws(
      () => validateRepairPolicies({ ...saved, repairPolicies }),
      invalid,
    );
  }
});

test("competing proposals and decisions recheck the state at transaction time", async () => {
  const { service, state } = fixture();
  const [first, other] = await Promise.allSettled([
    service.propose(proposal, manager),
    service.propose({ ...proposal, allowPublish: true }, manager),
  ]);
  assert.equal(first.status, "fulfilled");
  assert.equal(other.status, "rejected");
  assert.equal(other.reason.code, conflict.code);
  assert.deepEqual((await service.read()).pending, first.value);
  const approve = decision(first.value.id);
  const [accepted, replay] = await Promise.allSettled([
    service.decide(approve, manager),
    service.decide({ ...approve, decision: "reject" }, manager),
  ]);
  assert.equal(accepted.status, "fulfilled");
  assert.equal(replay.status, "rejected");
  assert.equal(replay.reason.code, conflict.code);
  assert.deepEqual(repairPolicyFor(state, project), first.value.policy);
  assert.equal(state.activity.length, 2);
});

test("changing owner or repository case after rejection never restores legacy claims", async () => {
  const { service, state } = fixture();
  const pending = await service.propose(proposal, manager);
  await service.decide(decision(pending.id, "reject"), manager);
  const saved = JSON.parse(JSON.stringify(state));
  for (const repo of ["Org/cart", "org/Cart", "ORG/CART"]) {
    assert.equal(repairPolicyFor(saved, { ...project, repo }), null);
  }
  assert.equal(repairPolicyFor(saved, { ...project, id: "Cart" }), undefined);
});

test("a new spelling requires approval at the next revision, never an implicit grant or reset", async () => {
  const { service, state, config } = fixture();
  const first = await service.propose(proposal, manager);
  await service.decide(decision(first.id), manager);
  const repo = "Org/Cart";
  config.project.repo = repo;
  assert.equal(repairPolicyFor(state, config.project), null);
  assert.deepEqual((await service.read()).active, first.policy);
  await assert.rejects(
    service.propose({ ...proposal, repo }, manager),
    conflict,
  );
  const next = await service.propose(
    { ...proposal, repo, expectedRevision: 1 },
    manager,
  );
  assert.equal(repairPolicyFor(state, config.project), null);
  await assert.rejects(service.decide(decision(next.id), manager), denied);
  await service.decide({ ...decision(next.id), repo }, manager);
  assert.deepEqual(repairPolicyFor(state, config.project), {
    ...first.policy,
    repo,
    revision: 2,
  });
  assert.equal(repairPolicyFor(state, project), null);
  assert.equal(state.repairPolicies.length, 1);
});

test("case variants share one pending slot but only the exact configuration can approve", async () => {
  const { service, state, config } = fixture();
  const first = await service.propose(proposal, manager);
  const repo = "ORG/cart";
  config.project.repo = repo;
  assert.deepEqual((await service.read()).pending, first);
  await assert.rejects(
    service.propose({ ...proposal, repo }, manager),
    conflict,
  );
  await assert.rejects(
    service.decide({ ...decision(first.id), repo }, manager),
    denied,
  );
  await service.decide({ ...decision(first.id, "reject"), repo }, manager);
  assert.equal(repairPolicyFor(state, project), null);
  const next = await service.propose({ ...proposal, repo }, manager);
  assert.equal(next.policy.revision, 1);
  assert.equal(state.repairPolicies.length, 1);
});

test("old spelling leases block enrollment and concurrently attempted activation across case variants", async () => {
  const { service, state, config } = fixture();
  const repo = "Org/CART";
  config.project.repo = repo;
  const input = { ...proposal, repo };
  state.tasks.push(leased());
  await assert.rejects(service.propose(input, manager), conflict);
  delete state.tasks[0].projectScope;
  await assert.rejects(service.propose(input, manager), conflict);
  state.tasks = [leased({ ...project, id: "Cart" })];
  const first = await service.propose(input, manager);
  const approval = { ...decision(first.id), repo };
  const request = service.decide(approval, manager);
  state.tasks.push(leased(project, "execute"));
  await assert.rejects(request, conflict);
  assert.deepEqual(await service.read(), { active: null, pending: first });
  state.tasks.pop();
  await service.decide(approval, manager);
  assert.deepEqual(repairPolicyFor(state, config.project), first.policy);
});

test("stored scopes differing only in repository case are ambiguous even with no policies", () => {
  const row = { ...scope, active: null, pending: null };
  assert.throws(
    () =>
      validateRepairPolicies({
        repairPolicies: [row, { ...row, repo: "ORG/Cart" }],
      }),
    invalid,
  );
});
