import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createHealingService } from "../apps/healing-hub/src/console-service.mjs";
import { normalizeVerificationPolicy } from "../apps/healing-hub/src/github-verification.mjs";
import {
  bindingFor, buildPair, createdAt, facts, generatedAt, observation, project, runtimeHash, scope, selection, task,
} from "./fixtures/delivery-b-evidence.mjs";

const actor = { id: "qa-manager", name: "Fixture manager" };
const worker = { id: "qa-worker", name: "Fixture worker" };
const base = "a".repeat(40);
const policy = { requiredStatusContexts: ["tests"], trustedStatusCreators: ["qa-ci"] };
const claim = { engineId: "fast", workerId: "fixture-worker", actions: ["create-pr"],
  sourceKinds: ["jenkins"], candidateVersions: [2], triageVersion: 1 };
const jenkins = { enabled: true, sourceId: "fixture-ci", generation: "1", baseUrl: "https://ci.invalid/",
  jobSegments: ["fixture"], repo: project.repo, branch: "main", scmBranch: "origin/main",
  scmRemoteUrls: ["https://git.invalid/fixture/paper-kite.git"] };
const revision = { SHA1: base, branch: [{ name: "origin/main", SHA1: base }] };
const build = { number: 7, building: false, result: "FAILURE", actions: [{
  _class: "hudson.plugins.git.util.BuildData", remoteUrls: jenkins.scmRemoteUrls,
  lastBuiltRevision: revision, buildsByBranchName: { "origin/main": { buildNumber: 7, revision, marked: revision } },
}] };
const monitoring = { grafana: { baseUrl: "https://monitor.invalid", dashboardUid: "fixture" },
  datasource: { uid: "fixture" }, namespaces: ["default"] };

async function fixture(t, historical) {
  const rootDir = await mkdtemp(join(tmpdir(), "hub-policy-origin-"));
  const dataDir = join(rootDir, "data");
  const stateFile = join(dataDir, "console-state.json");
  let current;
  let instant = Date.parse(createdAt);
  let inventory = facts();
  const forbidden = () => assert.fail("This fixture cannot access the network");
  const net = t.mock.method(Socket.prototype, "connect", forbidden);
  const fetch = t.mock.method(globalThis, "fetch", forbidden);
  t.after(async () => {
    try { await current?.close(); }
    finally { await rm(rootDir, { recursive: true, force: true }); }
    assert.equal(net.mock.callCount() + fetch.mock.callCount(), 0);
  });
  await mkdir(join(rootDir, "configs")); await mkdir(dataDir);
  await writeFile(join(rootDir, "configs/healing-config.json"), JSON.stringify({ project,
    engines: { fast: { type: "pull-worker" } }, safety: { requiredChecks: ["tests"] },
    triggers: { manual: { enabled: true } } }));
  await writeFile(join(rootDir, "configs/healing-rules.json"), JSON.stringify({ version: "1", rules: [{
    id: "ci", name: "Fixture CI", enabled: true, match: { taskType: "ci-failure" },
    processor: { engine: "fast", action: "create-pr", priority: "high" },
  }] }));
  if (historical) await writeFile(stateFile, JSON.stringify({ schemaVersion: 1, revision: 12,
    configRevisions: { rules: 0, monitoring: 0 }, tasks: [historical], activity: [], workers: [], requests: [],
    ruleOverrides: [], monitoring: null, pathPolicies: [{ repo: project.repo, revision: 0, protectedPaths: [] }] }));
  const open = () => createHealingService({ rootDir, dataDir, clock: () => new Date(instant),
    managementIdentity: () => ({ projectScope: scope(project) }),
    integrationsConfig: { jenkins, githubVerification: { ...policy, enabled: true, tokenEnv: "FIXTURE_VERIFY" } },
    integrationsEnv: { FIXTURE_VERIFY: "offline-fixture-value" },
    // In-process adapter only. No remote authentication, GitHub status or HTTP service.
    integrationsFetch: async (url) => {
      assert.equal(new URL(String(url)).origin, "https://ci.invalid");
      return Response.json(build);
    },
    deliveryEvidenceProvider: { read: () => structuredClone(inventory) } });
  current = open();
  return {
    get service() { return current; },
    time: (at) => { instant = Date.parse(at); },
    setArchive: (pair) => { inventory = { ...facts(pair), targets: [selection(pair)], observations: [observation(pair)] }; },
    saved: async () => JSON.parse(await readFile(stateFile, "utf8")),
    reopen: async () => { await current.close(); current = open(); },
    save: async () => {
      const s = await current.snapshot(scope(project));
      await current.saveMonitoring({ expectedConfigRevision: s.configRevisions.monitoring, monitoring }, actor);
      const changed = JSON.parse(await readFile(stateFile, "utf8"));
      assert.equal(changed.configRevisions.monitoring, s.configRevisions.monitoring + 1);
    },
    row: async (id) => {
      const view = await current.readDelivery(scope(project));
      assert.equal(view.tasks.length, 1);
      const [entry] = view.tasks;
      assert.equal(entry.task.id, id);
      return entry;
    },
  };
}

test("authorized import fixes policy origin across an unrelated save and cold reopen", async (t) => {
  const h = await fixture(t);
  const { taskId } = await h.service.importJenkinsBuild({ sourceId: "fixture-ci", buildNumber: 7 }, actor);
  const expectedHash = normalizeVerificationPolicy(policy).policyHash;
  const first = (await h.row(taskId)).deliveryBinding;
  assert.equal(first.policyHash, expectedHash);
  const origin = first.policyOrigin;
  assert.equal(origin?.status, "confirmed", "formal import publishes its confirmed freeze origin");
  assert.equal(origin.reasonCode, null);
  assert.equal(typeof origin.recordRef, "string");
  assert.ok(origin.recordRef.trim().length > 0, "a source record reference is present");
  assert.ok(!origin.recordRef.includes("offline-fixture-value"), "the public reference contains no fixture credential");
  assert.ok(Number.isSafeInteger(origin.frozenRevision) && origin.frozenRevision > 0);
  const expectedOrigin = { status: "confirmed", recordRef: origin.recordRef,
    frozenRevision: origin.frozenRevision, reasonCode: null };
  // Only the known, correctly scoped imported task follows its public lifecycle.
  const d = await h.service.claim(claim, worker);
  const evidence = { beforeState: { commitSha: base, summary: JSON.stringify([{ id: "tests", exitCode: 1 }]) },
    testsRun: ["tests"], checksPass: ["tests"], checksFail: [] };
  h.time("2026-05-01T08:00:01Z");
  const ack = await h.service.proposal(taskId, { workerId: claim.workerId, leaseId: d.lease.id,
    submissionId: "fixture-plan", summary: "Fixture change",
    candidate: { version: 2, baseCommitSha: base, patchSha256: "b".repeat(64), artifactId: "b".repeat(64), treeSha: "c".repeat(40) },
    diff: [{ path: "src/a.js", additions: 1, deletions: 0, lines: [{ type: "add", content: "ok" }] }], evidence }, worker);
  for (const nodeId of ["code-review", "execution-auth"]) {
    const row = (await h.service.snapshot(scope(project))).tasks.find((entry) => entry.task.id === taskId);
    await h.service.decide(taskId, { expectedRevision: row.revision, round: 1, nodeId, decision: "approve",
      comment: "Local fixture" }, { id: "fixture-" + nodeId, name: nodeId });
  }
  const e = await h.service.claim(claim, worker);
  h.time("2026-05-01T08:00:02Z");
  await h.service.complete(taskId, { workerId: claim.workerId, leaseId: e.lease.id,
    proposalId: ack.proposal.id, contentHash: ack.proposal.contentHash,
    result: { success: true, action: "pr-created", changes: { files: ["src/a.js"], pr: 7, commit: "d".repeat(40) }, evidence } }, worker);
  const issued = (await h.saved()).tasks.find((entry) => entry.task.id === taskId);
  assert.equal(issued.task.id, taskId);
  h.setArchive(buildPair(bindingFor(issued)));
  h.time(generatedAt);
  const check = async () => {
    const row = await h.row(taskId);
    assert.equal(row.deliveryBinding.policyHash, expectedHash);
    assert.deepEqual(row.deliveryBinding.policyOrigin, expectedOrigin,
      "the same source record and frozen revision survive completion, ordinary save and cold reopen");
    assert.deepEqual(row.deliveryEvidence.artifacts.map((a) => a.ref.buildNumber), [41]);
    assert.deepEqual(row.deliveryEvidence.environments.map((e) => [e.target.state, e.runtime.state, e.runtime.runtimeSha256]),
      [["selected", "verified", runtimeHash]]);
  };
  await check(); await h.save(); await check(); await h.reopen(); await check();
});

test("an ordinary legacy pending task remains visible without acquiring a new freeze on save or reopen", async (t) => {
  // A pre-upgrade, pending row: no proposal, verification, archive, credential, external input or active lease.
  const old = task(23);
  old.verificationPolicy = normalizeVerificationPolicy(policy);
  const h = await fixture(t, old);
  const check = async () => {
    const entry = await h.row(old.task.id);
    assert.equal(entry.task.metadata.createdAt, old.task.metadata.createdAt);
    assert.equal(entry.status.status, "pending");
    assert.deepEqual(entry.deliveryBinding.policyOrigin, {
      status: "unverified", recordRef: null, frozenRevision: null, reasonCode: "policy-origin-missing",
    }, "an ordinary historical row explains the absence of a freeze origin, independently of archive availability");
    assert.equal(entry.deliveryBinding.policyHash, null, "storage compatibility does not certify a new freeze");
    assert.deepEqual(entry.deliveryEvidence.artifacts, []);
    assert.deepEqual(entry.deliveryEvidence.environments, []);
  };
  await check(); await h.save(); await check(); await h.reopen(); await check();
});
