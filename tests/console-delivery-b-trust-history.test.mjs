import { openFormalCandidate } from "./fixtures/delivery-b-formal-import.mjs";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { isDeepStrictEqual } from "node:util";
import { deliveryList } from "../apps/console/public/v20/domains/operations/delivery-model.js";
import { createHealingService } from "../apps/healing-hub/src/console-service.mjs";
import {
  bindingFor, buildPair, createdAt, delivered, facts, generatedAt, observation,
  project, runtimeHash, scope, selection,
} from "./fixtures/delivery-b-evidence.mjs";

const completedAt = "2026-05-01T08:45:00.000Z";
const actor = { id: "fixture-admin", name: "Fixture manager" };

function candidate(at = completedAt) {
  const entry = delivered();
  entry.proposal.submittedAt = "2026-05-01T08:30:00.000Z";
  entry.result.timings.completedAt = entry.status.completedAt = at;
  entry.result.timings.durationMs = Date.parse(at) - Date.parse(createdAt);
  return entry;
}

function archiveFacts(...pairs) {
  return { ...facts(...pairs),
    targets: pairs.map((p) => ({ ...selection(p, "paper-" + p.build.ref.buildNumber), selectedAt: generatedAt })),
    observations: pairs.map((p) => ({ ...observation(p, "paper-" + p.build.ref.buildNumber), observedAt: generatedAt })),
  };
}

// Only the local business/store API is constructed. Model the file left by an older writer.
async function fixture(t, entry, input) {
  const rootDir = await mkdtemp(join(tmpdir(), "qa-trust-history-"));
  const dataDir = join(rootDir, "data");
  const filename = join(dataDir, "console-state.json");
  const denyNetwork = () => assert.fail("unexpected network use in local fixture");
  const fetch = t.mock.method(globalThis, "fetch", denyNetwork);
  const connect = t.mock.method(Socket.prototype, "connect", denyNetwork);
  let service;
  t.after(async () => {
    try { await service?.close(); }
    finally { await rm(rootDir, { recursive: true, force: true }); }
    assert.equal(fetch.mock.callCount() + connect.mock.callCount(), 0);
  });
  await mkdir(dataDir);
  await mkdir(join(rootDir, "configs"));
  await writeFile(join(rootDir, "configs", "healing-config.json"), JSON.stringify({
    project, engines: { fast: { type: "pull-worker" } }, safety: { protectedPaths: [] }, triggers: {},
  }));
  await writeFile(join(rootDir, "configs", "healing-rules.json"), '{"version":"1","rules":[]}');
  await writeFile(filename, JSON.stringify({ schemaVersion: 1, revision: 12, configRevisions: { rules: 0, monitoring: 0 },
    tasks: [entry], activity: [], workers: [], requests: [], ruleOverrides: [], monitoring: null,
    pathPolicies: [{ repo: project.repo, revision: 0, protectedPaths: [] }] }));
  service = createHealingService({
    rootDir, dataDir, clock: () => new Date(generatedAt), integrationsConfig: {}, integrationsEnv: {},
    managementIdentity: () => ({ projectScope: scope(project) }),
    deliveryEvidenceProvider: { read(binding) {
      return isDeepStrictEqual(binding, input.builds[0].binding) ? structuredClone(input) : facts();
    } },
  });
  return observations(service, filename, entry);
}

// Both green controls read the task produced by the normal import/approval lifecycle.
async function formalControl(t, options) {
  const { service, filename, entry } = await openFormalCandidate(t, options);
  return observations(service, filename, entry);
}

function observations(service, filename, entry) {
  async function read() {
    const view = await service.readDelivery(scope(project));
    const { rows } = deliveryList(view);
    assert.deepEqual(rows.map((row) => row.entry.task.id), [entry.task.id], "candidate remains in delivery list");
    const [{ ci, entry: { deliveryEvidence: evidence } }] = rows;
    assert.equal(evidence.mode, "fixture");
    return {
      ciPassed: ci.state === "passed",
      artifacts: evidence.artifacts.map((a) => a.ref.buildNumber).sort((a, b) => a - b),
      releases: evidence.environments.map((e) => [e.environment, e.target.ref.buildNumber, e.target.state,
        e.runtime.state, e.runtime.runtimeSha256]).sort(),
    };
  }
  async function saveUnrelatedSetting() {
    const ordinary = await service.snapshot(scope(project));
    assert.equal(ordinary.storage.status, "ready");
    await service.saveMonitoring({ expectedConfigRevision: ordinary.configRevisions.monitoring, monitoring: {
      grafana: { baseUrl: "https://monitor.invalid", dashboardUid: "fixture" },
      datasource: { uid: "fixture" }, namespaces: ["default"],
    } }, actor);
    const saved = JSON.parse(await readFile(filename, "utf8"));
    assert.equal(saved.configRevisions.monitoring, ordinary.configRevisions.monitoring + 1);
    assert.deepEqual(saved.tasks.map((row) => [row.task.id, row.proposal, row.result]),
      [[entry.task.id, entry.proposal, entry.result]], "same candidate and completion after unrelated save");
  }
  return { read, saveUnrelatedSetting };
}

const unverified = { ciPassed: false, artifacts: [], releases: [] };
function verified(builds, ciPassed) {
  return { ciPassed, artifacts: builds, releases: builds.map((n) => ["paper-" + n, n, "selected", "verified", runtimeHash]) };
}
function compare(t, actual, expected) {
  t.diagnostic(JSON.stringify({ expected, actual }));
  assert.deepEqual(actual, expected);
}

for (const original of ["missing", "mismatched", "valid"]) {
  test("frozen policy " + original, async (t) => {
    let h;
    if (original === "valid") {
      h = await formalControl(t, { checkCi: true, inventory: (binding) => archiveFacts(buildPair(binding)) });
    } else {
      const entry = candidate();
      const binding = bindingFor(entry);
      const input = archiveFacts(buildPair(binding));
      entry.verification = { schemaVersion: 1, provider: "github", status: "passed", checkedAt: generatedAt,
        target: binding.target, checks: { pullRequest: "pass", commit: "pass", files: "pass", ci: "pass" },
        statuses: [{ context: "fixture", state: "success", id: 1, updatedAt: generatedAt }], message: "Fixture CI" };
      if (original === "missing") delete entry.verificationPolicy.policyHash;
      if (original === "mismatched") entry.verificationPolicy.policyHash = "71".repeat(32);
      h = await fixture(t, entry, input);
    }
    const before = await h.read();
    await h.saveUnrelatedSetting();
    const after = await h.read();
    const expected = original === "valid" ? verified([41], true) : unverified;
    compare(t, { before, after }, { before: expected, after: expected });
  });
}

test("missing completion keeps matching evidence unverified", async (t) => {
  const entry = candidate();
  delete entry.result.timings.completedAt;
  delete entry.result.timings.durationMs;
  delete entry.status.completedAt;
  const h = await fixture(t, entry, archiveFacts(buildPair(bindingFor(entry))));
  compare(t, await h.read(), unverified);
});

test("completion before proposal keeps matching evidence unverified", async (t) => {
  const entry = candidate("2026-05-01T08:29:59.999Z");
  const h = await fixture(t, entry, archiveFacts(buildPair(bindingFor(entry))));
  compare(t, await h.read(), unverified);
});

test("trusted completion admits only the closed archive window", async (t) => {
  const h = await formalControl(t, { checkCi: false, inventory(binding) {
    // Build 41 is the identical interior control used by the missing-completion case.
    const instants = [null, "2026-05-01T08:44:59.999Z", completedAt, generatedAt, "2026-05-01T09:03:00.001Z"];
    const pairs = instants.map((at, i) => {
      const pair = buildPair(binding, { buildNumber: 41 + i });
      if (at) pair.build.archivedAt = pair.archive.archivedAt = at;
      return pair;
    });
    return archiveFacts(...pairs);
  } });
  compare(t, await h.read(), verified([41, 43, 44], false));
});
