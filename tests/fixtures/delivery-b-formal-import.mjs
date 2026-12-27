import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { createHealingService } from "../../apps/healing-hub/src/console-service.mjs";
import { bindingFor, createdAt, facts, generatedAt, project as defaultProject, scope } from "./delivery-b-evidence.mjs";

const actor = { id: "fixture-admin", name: "Fixture manager" };
const completedAt = "2026-05-01T08:45:00.000Z";

// Positive controls use the same business path as an ordinary authorized import.
// The in-process adapters supply build/SCM facts; only Hub may issue the freeze.
export async function openFormalCandidate(t, {
  checkCi = false, inventory = () => facts(), project = defaultProject, prNumber = 7,
  context = "tests", creator = "fixture-ci", ciResult = "passed", buildNumber = 7, head = "d".repeat(40),
} = {}) {
  const rootDir = await mkdtemp(join(tmpdir(), "qa-formal-history-"));
  const dataDir = join(rootDir, "data"), filename = join(dataDir, "console-state.json");
  let service, taskId, input = facts(), now = createdAt;
  const denyNetwork = () => assert.fail("unexpected network use in formal control");
  const fetch = t.mock.method(globalThis, "fetch", denyNetwork);
  const connect = t.mock.method(Socket.prototype, "connect", denyNetwork);
  let closed = false;
  const close = async () => {
    if (closed) return;
    closed = true;
    try { await service?.close(); } finally {
      await rm(rootDir, { recursive: true, force: true });
      fetch.mock.restore(); connect.mock.restore();
    }
    assert.equal(fetch.mock.callCount() + connect.mock.callCount(), 0);
  };
  t.after(close);
  await mkdir(dataDir); await mkdir(join(rootDir, "configs"));
  await writeFile(join(rootDir, "configs", "healing-config.json"), JSON.stringify({
    project, engines: { fast: { type: "pull-worker" } }, safety: { requiredChecks: ["tests"] }, triggers: {},
  }));
  await writeFile(join(rootDir, "configs", "healing-rules.json"), JSON.stringify({ version: "1", rules: [{
    id: "ci", name: "Fixture CI", enabled: true, match: { taskType: "ci-failure" },
    processor: { engine: "fast", action: "create-pr", priority: "high" },
  }] }));
  const base = "a".repeat(40), tree = "c".repeat(40);
  const worker = { id: "fixture-worker", name: "Fixture worker" };
  const jenkins = { enabled: true, sourceId: "fixture-ci", generation: "1", baseUrl: "https://ci.invalid/",
    jobSegments: ["fixture"], repo: project.repo, branch: "main", scmBranch: "origin/main",
    scmRemoteUrls: ["https://git.invalid/" + project.repo + ".git"] };
  const revision = { SHA1: base, branch: [{ name: "origin/main", SHA1: base }] };
  const build = { number: buildNumber, building: false, result: "FAILURE", actions: [{ _class: "hudson.plugins.git.util.BuildData",
    remoteUrls: jenkins.scmRemoteUrls, lastBuiltRevision: revision,
    buildsByBranchName: { "origin/main": { buildNumber, revision, marked: revision } } }] };
  const apiBase = "/repos/" + project.repo;
  service = createHealingService({ rootDir, dataDir, clock: () => new Date(now),
    managementIdentity: () => ({ projectScope: scope(project) }),
    integrationsConfig: { jenkins, githubVerification: { enabled: true, tokenEnv: "QA_OFFLINE",
      requiredStatusContexts: [context], trustedStatusCreators: [creator] } }, integrationsEnv: { QA_OFFLINE: "fixture-only" },
    integrationsFetch: async (address) => {
      const url = new URL(String(address));
      if (url.origin === "https://ci.invalid") return Response.json(build);
      assert.equal(checkCi, true); assert.equal(url.origin, "https://api.github.com");
      const path = url.pathname;
      if (path === apiBase + "/pulls/" + prNumber) return Response.json({ number: prNumber, state: "open", merged: false, changed_files: 1,
        base: { sha: base, ref: "main", repo: { full_name: project.repo } },
        head: { sha: head, ref: "heal/" + taskId, repo: { full_name: project.repo } } });
      if (path === apiBase + "/pulls/" + prNumber + "/files") return Response.json([{ filename: "src/a.js" }]);
      if (path === apiBase + "/commits/" + head) return Response.json({ sha: head, parents: [{ sha: base }], commit: { tree: { sha: tree } } });
      if (path === apiBase + "/commits/" + head + "/statuses") return Response.json([{ context, state: { passed: "success", pending: "pending", failed: "failure" }[ciResult],
        id: 1, updated_at: generatedAt, creator: { login: creator } }]);
      assert.fail("unexpected offline adapter request");
    },
    deliveryEvidenceProvider: { read(binding) {
      return input.builds.length && isDeepStrictEqual(binding, input.builds[0].binding) ? structuredClone(input) : facts();
    } },
  });
  ({ taskId } = await service.importJenkinsBuild({ sourceId: "fixture-ci", buildNumber }, actor));
  const getTask = async () => (await service.snapshot(scope(project))).tasks.find((r) => r.task.id === taskId);
  const frozen = (await getTask()).deliveryBinding.policyOrigin;
  assert.equal(frozen?.status, "confirmed", "a formal import issued the policy freeze");
  const claim = { engineId: "fast", workerId: "fixture-worker", actions: ["create-pr"], sourceKinds: ["jenkins"],
    candidateVersions: [2], triageVersion: 1 };
  now = "2026-05-01T08:29:59.000Z";
  const diagnosis = await service.claim(claim, worker);
  now = "2026-05-01T08:30:00.000Z";
  const evidence = { beforeState: { commitSha: base, summary: JSON.stringify([{ id: "tests", exitCode: 1 }]) },
    testsRun: ["tests"], checksPass: ["tests"], checksFail: [] };
  const proposal = await service.proposal(taskId, { workerId: claim.workerId, leaseId: diagnosis.lease.id,
    submissionId: "fixture-plan", summary: "Fixture change", candidate: { version: 2, baseCommitSha: base,
      patchSha256: "b".repeat(64), artifactId: "b".repeat(64), treeSha: tree },
    diff: [{ path: "src/a.js", additions: 1, deletions: 0, lines: [{ type: "add", content: "ok" }] }], evidence }, worker);
  for (const nodeId of ["code-review", "execution-auth"])
    await service.decide(taskId, { expectedRevision: (await getTask()).revision, round: 1, nodeId, decision: "approve",
      comment: "Fixture approval" }, { id: "fixture-" + nodeId, name: nodeId });
  now = "2026-05-01T08:44:59.000Z";
  const exec = await service.claim(claim, worker);
  now = completedAt;
  await service.complete(taskId, { workerId: claim.workerId, leaseId: exec.lease.id, proposalId: proposal.proposal.id,
    contentHash: proposal.proposal.contentHash, result: { success: true, action: "pr-created",
      changes: { files: ["src/a.js"], pr: prNumber, commit: head }, evidence } }, worker);
  now = generatedAt;
  if (checkCi) {
    const proof = await service.verifyResult(taskId, { expectedRevision: (await getTask()).revision }, actor);
    assert.equal(proof.verification.status, ciResult, "CI assertion is backed by the verifier, not a seeded status");
  }
  assert.deepEqual((await getTask()).deliveryBinding.policyOrigin, frozen);
  const entry = JSON.parse(await readFile(filename, "utf8")).tasks.find((r) => r.task.id === taskId);
  assert.equal(entry.result.timings.completedAt, completedAt);
  input = inventory(bindingFor(entry));
  return { service, filename, entry, close };
}

// A real captured record, without manufacturing a freeze or changing the old delivered() helper.
export async function issuedEntry(t, options) {
  const h = await openFormalCandidate(t, options);
  try { return h.entry; } finally { await h.close(); }
}
