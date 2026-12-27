import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { deliveryList } from "../apps/console/public/v20/domains/operations/delivery-model.js";
import { validateExisting as browserValidate } from "../apps/console/public/v20/api/contract.generated.js";
import { validateExisting } from "../packages/contract/src/validate.mjs";
import {
  bindingFor, buildPair, delivered, facts, observation, project, runtimeBytes, runtimeHash,
  scope, selection, sha256, sibling,
} from "./fixtures/delivery-b-evidence.mjs";
import { openHub } from "./fixtures/delivery-b-http.mjs";

const selectedFacts = (pair) => ({
  ...facts(pair), targets: [selection(pair)], observations: [observation(pair)],
});
const levels = (ev) => ({
  artifacts: ev.artifacts.map((a) => a.runtimeSha256),
  targets: ev.environments.map((e) => e.target.state),
  runs: ev.environments.map((e) => e.runtime.state),
});
const green = { artifacts: [runtimeHash], targets: ["selected"], runs: ["verified"] };
const noArtifact = { artifacts: [], targets: [], runs: [] };
const noTarget = { artifacts: [runtimeHash], targets: [], runs: [] };
const noRun = { ...green, runs: ["unverified"] };

// Permanent version of the independent scope-probe. Change only the owning scope
// on the source-repository task. Its event, proposal and candidate keep their own repo.
test("scope probe across the ordinary and dedicated reads", async (t) => {
  const primary = delivered(1), repo = "fixture/atlas";
  const source = delivered(2, { ...project, repo });
  source.projectScope = scope(project);
  const outside = delivered(3, sibling);
  const h = await openHub(t, { tasks: [primary, source, outside] });
  const own = bindingFor(source);
  assert.equal(own.target.repo, repo);
  h.input = selectedFacts(buildPair(own));
  const ids = (data, deliveryQuery = "") =>
    deliveryList(data, { deliveryQuery }).rows.map((row) => row.entry.task.id).sort();
  const expected = [primary.task.id, source.task.id].sort();
  const ordinary = await h.get("/api/healing/snapshot");
  assert.equal(ordinary.status, 200);
  assert.deepEqual(ids(ordinary.body), expected);
  assert.deepEqual(ids(ordinary.body, repo), [source.task.id]);
  const before = sha256(await readFile(h.statePath));
  const data = await h.read();
  assert.equal(sha256(await readFile(h.statePath)), before);
  await t.test("other project with the default repo stays out of rows and provider calls", () => {
    assert.ok(!data.tasks.some((row) => row.task.id === outside.task.id));
    assert.ok(!h.calls.some((b) => b.projectScope === scope(sibling)));
    assert.deepEqual(ids(data, outside.task.id), []);
  });
  await t.test("same project keeps and finds the source task", () => {
    assert.deepEqual({ all: ids(data), found: ids(data, repo) }, { all: expected, found: [source.task.id] });
  });
  await t.test("source task uses its own candidate for provider evidence", () => {
    assert.deepEqual(h.calls.filter((b) => b.taskId === own.taskId), [own]);
    assert.deepEqual(levels(data.tasks.find((r) => r.task.id === own.taskId).deliveryEvidence), green);
    assert.deepEqual(data.tasks.find((r) => r.task.id === primary.task.id).deliveryEvidence.artifacts, []);
  });
  const projected = (row) => ({ ...row,
    deliveryEvidence: { mode: "fixture", artifacts: [], environments: [], reasons: ["archive-missing"] } });
  const legal = { ...data, tasks: ordinary.body.tasks.filter((r) => r.task.id === own.taskId).map(projected) };
  assert.equal(legal.tasks.length, 1);
  const foreign = structuredClone({ ...data, tasks: [data.tasks.find((r) => r.task.id === primary.task.id)] });
  foreign.tasks[0].deliveryBinding.projectScope = scope(sibling);
  for (const [name, validate] of [["source", validateExisting], ["generated", browserValidate]]) {
    await t.test(name + " contract admits the scoped source task", () => {
      validate("deliveryRead", data);
      assert.throws(() => validate("deliveryRead", foreign), { code: "INVALID_RESPONSE" });
      validate("deliveryRead", legal);
    });
  }
});

test("build instance binding across independent inventory, archive, selection and observation", async (t) => {
  const h = await openHub(t), binding = bindingFor(delivered());
  const later = "2026-05-01T09:00:30.000Z";
  const fresh = () => selectedFacts(buildPair(binding));
  await t.test("fully bound control verifies all three levels", async () => {
    h.input = fresh();
    for (const channel of ["builds", "archives", "targets", "observations"])
      assert.equal(h.input[channel][0].archivedAt, "2026-05-01T09:00:00.000Z");
    assert.equal(h.input.builds[0].runtimeSha256, runtimeHash);
    assert.equal(h.input.observations[0].runtimeSha256, runtimeHash);
    assert.deepEqual(levels(await h.evidence()), green);
  });
  // Only T2 survives in inventory. T1 keeps all six self-consistent sums.
  for (const legacy of [false, true]) {
    await t.test("reused build number with older bytes and " + (legacy ? "omitted pins" : "explicit conflicting pins"), async () => {
      const old = buildPair(binding);
      const newer = buildPair(binding, { runtime: runtimeBytes(true) });
      newer.build.archivedAt = newer.archive.archivedAt = later;
      assert.deepEqual(newer.build.ref, old.build.ref);
      assert.deepEqual(newer.build.binding, old.build.binding);
      assert.equal(newer.build.packagerSha, old.build.packagerSha);
      assert.notEqual(newer.build.runtimeSha256, old.build.runtimeSha256);
      h.input = selectedFacts(newer);
      assert.deepEqual(levels(await h.evidence()), { ...green, artifacts: [newer.build.runtimeSha256] });
      h.input = selectedFacts(old);
      h.input.builds = [newer.build];
      if (legacy) {
        delete newer.build.runtimeSha256;
        for (const original of [old.archive, h.input.targets[0], h.input.observations[0]]) delete original.archivedAt;
      }
      assert.deepEqual(levels(await h.evidence()), noArtifact);
    });
  }
  for (const [channel, field, expected] of [
    ["builds", "archivedAt", noArtifact], ["builds", "runtimeSha256", noArtifact],
    ["archives", "archivedAt", noArtifact], ["targets", "archivedAt", noTarget],
    ["observations", "archivedAt", noRun],
  ]) {
    await t.test(channel + " missing " + field, async () => {
      h.input = fresh();
      delete h.input[channel][0][field];
      assert.deepEqual(levels(await h.evidence()), expected);
    });
  }
  for (const [channel, expected] of [["archives", noArtifact], ["targets", noTarget], ["observations", noRun]]) {
    await t.test(channel + " points to another instance time", async () => {
      h.input = fresh();
      h.input[channel][0].archivedAt = later;
      assert.deepEqual(levels(await h.evidence()), expected);
    });
  }
  for (const [label, change] of [
    ["different job", (input) => { input.archives[0].ref.jobName = "other-job"; }],
    ["different source", (input) => { input.archives[0].ref.sourceFingerprint = "07".repeat(32); }],
    ["different inventory digest", (input) => { input.builds[0].runtimeSha256 = sha256(runtimeBytes(true)); }],
  ]) {
    await t.test("same member names and number, " + label, async () => {
      h.input = fresh();
      change(h.input);
      assert.deepEqual(levels(await h.evidence()), noArtifact);
    });
  }
});

test("unrelated project inventory cannot displace scoped evidence", async (t) => {
  const h = await openHub(t), pair = buildPair(bindingFor(delivered()));
  h.input = selectedFacts(pair);
  const baseline = await h.read();
  assert.deepEqual(levels(baseline.tasks[0].deliveryEvidence), green);
  const other = buildPair({ ...pair.build.binding, projectScope: scope(sibling) }).build;
  h.input.builds.push(...Array.from({ length: 4095 }, (_, i) => ({
    ...other, ref: { ...other.ref, buildNumber: i + 1 },
  })));
  assert.deepEqual(await h.read(), baseline, "foreign inventory within the 4096-record input limit");
  t.diagnostic("4096 total build records retained the scoped baseline");
  h.input.builds.push({ ...other, ref: { ...other.ref, buildNumber: 4096 } });
  assert.deepEqual(await h.read(), baseline);
});

test("synchronous provider returning good evidence after the read budget cannot verify it", async (t) => {
  const h = await openHub(t), input = selectedFacts(buildPair(bindingFor(delivered())));
  h.input = input;
  assert.deepEqual(levels(await h.evidence()), green);
  let elapsed = 0;
  Object.defineProperty(h, "input", { get() {
    const start = performance.now();
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1050);
    elapsed = performance.now() - start;
    return input;
  } });
  const evidence = await h.evidence();
  t.diagnostic("synchronous fixture provider elapsed " + elapsed.toFixed(1) + " ms");
  assert.ok(elapsed >= 1000);
  assert.deepEqual(levels(evidence), noArtifact);
});
