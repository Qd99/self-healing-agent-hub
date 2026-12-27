import { issuedEntry } from "./fixtures/delivery-b-formal-import.mjs";
import assert from "node:assert/strict";
import test from "node:test";
import { renderDelivery } from "../apps/console/public/v20/domains/operations/index.js";
import {
  bindingFor, buildPair, chart, delivered, facts, generatedAt, git, manifest, observation, observedAt,
  packager, runtimeBytes, runtimeHash, scope, selectedAt, selection, sha256, sibling,
} from "./fixtures/delivery-b-evidence.mjs";
import { openHub } from "./fixtures/delivery-b-http.mjs";

const binding = () => bindingFor(delivered());
const env = (evidence, name) => {
  const matches = evidence.environments.filter((row) => row.environment === name && row.application === "paper-app");
  assert.equal(matches.length, 1, "expected one row for " + name);
  return matches[0];
};
const stage = (html, name) => {
  const part = html.split("<h3>" + name + "</h3>")[1];
  assert.ok(part, name);
  return part.split(/<h3>|<\/details>/)[0].replace(/<[^>]+>/g, " ");
};

test("only an explicit pinned selection establishes a target, and only an independent observation establishes runtime", async (t) => {
  const entry = await issuedEntry(t);
  const h = await openHub(t, { tasks: [entry] });
  const pair = buildPair(bindingFor(entry));
  h.input = facts(pair);
  h.input.targets.push(selection(pair), selection(pair, "paper-west", chart));
  const desired = await h.evidence();
  for (const [name, revision] of [["paper-east", git], ["paper-west", chart]]) {
    const row = env(desired, name);
    assert.deepEqual(row.target, { state: "selected", ref: pair.build.ref, revision, selectedAt });
    assert.equal(row.runtime.state, "unverified");
  }
  h.input.observations.push(observation(pair));
  const data = await h.read(), evidence = data.tasks[0].deliveryEvidence;
  assert.deepEqual(env(evidence, "paper-east").runtime, {
    state: "verified", revision: git, runtimeSha256: runtimeHash, observedAt,
  });
  assert.deepEqual(env(evidence, "paper-west"), env(desired, "paper-west"));
  const html = renderDelivery(data, { taskHref: (id) => "#tasks/" + id });
  assert.deepEqual([...html.matchAll(/<h3>([^<]+)<\/h3>/g)].map((m) => m[1]),
    ["需求", "开发", "独立 QA / Review", "CI", "制品", "发布"]);
  assert.match(stage(html, "制品"), /合成/);
  assert.ok(stage(html, "制品").includes(runtimeHash));
  assert.match(stage(html, "发布"), /运行已核验/);
  assert.match(stage(html, "独立 QA / Review"), /未核验/);
  assert.match(stage(html, "CI"), /未核验/);
});

test("target selection checks the selected manifest bytes, runtime digest and fixed revision independently of the archive copy", async (t) => {
  const h = await openHub(t);
  const pair = buildPair(binding());
  for (const [label, change, reason] of [
    ["same name, unrelated product", (s) => { s.manifest = manifest("ff".repeat(20), runtimeHash); }, "target-product-mismatch"],
    ["different package", (s) => { s.manifest = manifest(binding().target.headCommitSha, "55".repeat(32)); }, "target-digest-mismatch"],
    ["floating branch", (s) => { s.revision = { gitRevision: "main" }; }, "target-unpinned"],
    ["chart without digest", (s) => { s.revision = { chartVersion: chart.chartVersion }; }, "target-unpinned"],
  ]) {
    const s = selection(pair); change(s);
    h.input = { ...facts(pair), targets: [s], observations: [observation(pair)] };
    const evidence = await h.evidence();
    assert.equal(evidence.artifacts.length, 1, label);
    assert.deepEqual(evidence.environments, [], label);
    assert.ok(evidence.reasons.includes(reason), label);
  }
});

test("two packagings of one formally imported candidate remain distinct when the selected build changes", async (t) => {
  const entry = await issuedEntry(t), key = bindingFor(entry);
  const h = await openHub(t, { tasks: [entry] });
  const first = buildPair(key);
  for (const [packagerSha, runtime] of [["fa".repeat(20), runtimeBytes()], [packager, runtimeBytes(true)]]) {
    const second = buildPair(key, { buildNumber: 42, packagerSha, runtime });
    const runFirst = observation(first);
    h.input = { ...facts(first, second), targets: [selection(first)], observations: [runFirst] };
    const before = await h.evidence();
    assert.deepEqual(before.artifacts.map((a) => [a.ref.buildNumber, a.packagerSha, a.runtimeSha256]).sort(),
      [[41, packager, runtimeHash], [42, packagerSha, sha256(runtime)]]);
    assert.ok(before.artifacts.every((a) => a.productSha === key.target.headCommitSha && a.treeSha === key.target.expectedTreeSha));
    assert.deepEqual(env(before, "paper-east").target.ref, first.build.ref);
    assert.equal(env(before, "paper-east").runtime.state, "verified");
    h.input.targets = [selection(second)];
    const after = await h.evidence();
    assert.deepEqual(after.artifacts, before.artifacts);
    assert.deepEqual(env(after, "paper-east").target.ref, second.build.ref);
    assert.equal(env(after, "paper-east").runtime.state, "unverified");
    h.input.observations = [observation(second)];
    const observed = env(await h.evidence(), "paper-east");
    assert.deepEqual(observed.target.ref, second.build.ref);
    assert.equal(observed.runtime.state, "verified");
    assert.equal(observed.runtime.runtimeSha256, sha256(runtime));
  }
});

test("repackaging keeps two distinct verified builds and prevents carry-over across selections", async (t) => {
  const h = await openHub(t);
  const first = buildPair(binding());
  for (const [packagerSha, runtime] of [["fa".repeat(20), runtimeBytes()], [packager, runtimeBytes(true)]]) {
    const second = buildPair(binding(), { buildNumber: 42, packagerSha, runtime });
    const selectFirst = selection(first), selectSecond = selection(second), runFirst = observation(first);
    h.input = { ...facts(first, second), targets: [selectFirst], observations: [runFirst] };
    const both = await h.evidence();
    assert.deepEqual(both.artifacts.map((a) => [a.ref.buildNumber, a.packagerSha, a.runtimeSha256]).sort(),
      [[41, packager, runtimeHash], [42, packagerSha, sha256(runtime)]]);
    assert.deepEqual(env(both, "paper-east").target.ref, first.build.ref);
    assert.equal(env(both, "paper-east").runtime.state, "verified");
    h.input.targets = [selectSecond];
    const switched = env(await h.evidence(), "paper-east");
    assert.deepEqual(switched.target.ref, second.build.ref);
    assert.equal(switched.runtime.state, "unverified");
    if (sha256(runtime) === runtimeHash) {
      delete selectSecond.ref.buildNumber;
      const ambiguous = await h.evidence();
      assert.equal(ambiguous.artifacts.length, 2);
      assert.deepEqual(ambiguous.environments, []);
      assert.ok(ambiguous.reasons.includes("artifact-ambiguous"));
    }
  }
});

test("mismatch, proxy health and out-of-window observations cannot upgrade a valid target", async (t) => {
  const h = await openHub(t);
  const pair = buildPair(binding());
  for (const [label, revision, change] of [
    ["other environment", git, (o) => { o.environment = "paper-west"; }],
    ["other app", git, (o) => { o.application = "paper-crane"; }],
    ["other revision", git, (o) => { o.revision.gitRevision = "01".repeat(20); }],
    ["other chart digest", chart, (o) => { o.revision.chartSha256 = "02".repeat(32); }],
    ["other runtime", git, (o) => { o.runtimeSha256 = "03".repeat(32); }],
    ["expected annotations only", git, (o) => { delete o.runtimeSha256; o.annotations = { "hub.source/sha256": runtimeHash }; }],
    ["namespace healthy", git, (o) => { delete o.ready; o.metrics = { healthy: true }; }],
    ["Jenkins node ready", git, (o) => { delete o.ready; o.nodeReady = true; }],
    ["not ready", git, (o) => { o.ready = false; }],
    ["before target", git, (o) => { o.observedAt = "2026-05-01T09:00:59.999Z"; }],
    ["after snapshot", git, (o) => { o.observedAt = "2026-05-01T09:03:00.001Z"; }],
  ]) {
    const actual = observation(pair, "paper-east", revision); change(actual);
    h.input = { ...facts(pair), targets: [selection(pair, "paper-east", revision)], observations: [actual] };
    const evidence = await h.evidence();
    assert.equal(evidence.artifacts.length, 1, label);
    assert.equal(evidence.environments.length, 1, label);
    const row = env(evidence, "paper-east");
    assert.equal(row.target.state, "selected", label);
    assert.equal(row.runtime.state, "unverified", label);
  }
});

test("both time boundaries are inclusive and the latest failure wins even when older success arrives last", async (t) => {
  const entry = await issuedEntry(t);
  const h = await openHub(t, { tasks: [entry] });
  const pair = buildPair(bindingFor(entry));
  const good = observation(pair, "paper-east", chart);
  h.input = { ...facts(pair), targets: [selection(pair, "paper-east", chart)], observations: [good] };
  for (const at of [selectedAt, generatedAt]) {
    good.observedAt = at;
    const runtime = env(await h.evidence(), "paper-east").runtime;
    assert.equal(runtime.state, "verified");
    assert.deepEqual(runtime.revision, chart);
    assert.equal(runtime.observedAt, at);
  }
  good.observedAt = observedAt;
  const failed = { ...good, observedAt: generatedAt, ready: false };
  for (const sequence of [[failed, good], [good, failed]]) {
    h.input.observations = sequence;
    const row = env(await h.evidence(), "paper-east");
    assert.equal(row.target.state, "selected");
    assert.equal(row.runtime.state, "unverified");
  }
});

test("matching build refs cannot bridge an independently misbound target or observation", async (t) => {
  const h = await openHub(t);
  const pair = buildPair(binding());
  for (const change of [(b) => { b.projectScope = scope(sibling); }, (b) => { b.target.policyHash = "01".repeat(32); }]) {
    const desired = selection(pair), actual = observation(pair);
    change(desired.binding);
    h.input = { ...facts(pair), targets: [desired], observations: [actual] };
    const rejected = await h.evidence();
    assert.equal(rejected.artifacts.length, 1);
    assert.deepEqual(rejected.environments, []);
    h.input.targets = [selection(pair)];
    change(actual.binding);
    const row = env(await h.evidence(), "paper-east");
    assert.equal(row.target.state, "selected");
    assert.equal(row.runtime.state, "unverified");
  }
});
