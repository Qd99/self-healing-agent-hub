import { issuedEntry } from "./fixtures/delivery-b-formal-import.mjs";
import assert from "node:assert/strict";
import test from "node:test";
import { deliveryList } from "../apps/console/public/v20/domains/operations/delivery-model.js";
import { existingOperations, operations } from "../packages/contract/src/console-p1.mjs";
import {
  bindingFor, buildPair, delivered, facts, generatedAt, observation, packager, project,
  runtimeHash, scope, selection, sha256, sibling, sums,
} from "./fixtures/delivery-b-evidence.mjs";
import { deliveryPath, openHub } from "./fixtures/delivery-b-http.mjs";

test("control: existing A lists the fixture candidate and the fixture archive has six valid byte sums", async (t) => {
  const entry = await issuedEntry(t, { prNumber: 17 });
  const h = await openHub(t, { tasks: [entry] });
  const r = await h.get(operations.snapshotRead.path);
  assert.equal(r.status, 200);
  const [row] = deliveryList(r.body, { deliveryQuery: "#17" }).rows;
  assert.deepEqual(row.target, bindingFor(entry).target);
  assert.equal(row.ci.state, "unknown");
  const { members } = buildPair(bindingFor(entry)).archive;
  const records = members.SHA256SUMS.toString().trimEnd().split("\n").map((line) => line.split("  "));
  assert.deepEqual(records.map(([, name]) => name).sort(), ["PACKAGER_SHA", "SHA", "TREE", "behavior.json", "release/deploy.yaml", "release/runtime.tgz"]);
  for (const [digest, name] of records) assert.equal(sha256(members[name]), digest);
  assert.equal(sha256(members["release/runtime.tgz"]), runtimeHash);
  assert.deepEqual(h.outbound, []);
});

test("session-gated GET exposes A task fields and only a verified synthetic archive summary", async (t) => {
  const entry = await issuedEntry(t, { prNumber: 17 }), binding = bindingFor(entry);
  const h = await openHub(t, { tasks: [entry] });
  const pair = buildPair(binding);
  h.input = facts(pair);
  const data = await h.read();
  const { deliveryEvidence, ...publicFields } = data.tasks[0];
  assert.deepEqual(publicFields, h.login.tasks[0]);
  assert.deepEqual(h.calls, [binding]);
  assert.equal(existingOperations.deliveryRead?.path, deliveryPath);
  assert.equal(existingOperations.deliveryRead.method, "GET");
  assert.equal(existingOperations.deliveryRead.auth, "management-session");
  assert.deepEqual(deliveryEvidence.artifacts, [{
    ref: pair.build.ref, productSha: binding.target.headCommitSha, treeSha: binding.target.expectedTreeSha,
    packagerSha: packager, runtimeSha256: runtimeHash, checkedAt: generatedAt,
  }]);
  assert.equal(deliveryEvidence.mode, "fixture");
  assert.deepEqual(deliveryEvidence.environments, []);
  assert.ok(deliveryEvidence.reasons.includes("target-unconfirmed"));
  assert.doesNotMatch(JSON.stringify(data), /unpublished-fixture-archive|SHA256SUMS|hub\.source\/sha256|"members"/);
  assert.equal(deliveryList(data).rows[0].ci.state, "unknown");
});

test("authorization, method and untrusted scope parameters are checked before the provider", async (t) => {
  const h = await openHub(t);
  for (const headers of [{}, { authorization: "Bearer paper-fixture-worker" }, { cookie: "heal_session=unknown" }]) {
    assert.equal((await h.request(deliveryPath, { headers })).status, 401);
  }
  assert.equal((await h.request(deliveryPath, { headers: { cookie: h.cookie, origin: "https://foreign.invalid" } })).status, 403);
  assert.ok([401, 403].includes((await h.request(deliveryPath, { headers: { authorization: "Bearer paper-fixture-manager" } })).status));
  assert.equal((await h.get(deliveryPath + "?projectId=paper-boat")).status, 400);
  assert.equal((await h.request(deliveryPath, { method: "POST", headers: { cookie: h.cookie, "x-heal-csrf": h.csrf } })).status, 405);
  assert.deepEqual(h.calls, []);
  await h.read();
  const count = h.calls.length;
  assert.equal((await h.request(operations.sessionDelete.path, { method: "DELETE", headers: { cookie: h.cookie, "x-heal-csrf": h.csrf } })).status, 200);
  assert.equal((await h.get()).status, 401);
  assert.equal(h.calls.length, count);
});

test("each archive member, checksum inventory, behavior report and independent build identity is checked", async (t) => {
  const h = await openHub(t);
  const binding = bindingFor(delivered());
  h.input = facts(buildPair(binding));
  assert.equal((await h.evidence()).artifacts[0].runtimeSha256, runtimeHash, "valid control before single-fault variants");
  const cases = [];
  for (const name of ["SHA", "TREE", "PACKAGER_SHA", "behavior.json", "release/deploy.yaml", "release/runtime.tgz"]) {
    cases.push(["byte change in " + name, "checksum-mismatch", ({ archive }) => {
      const bytes = archive.members[name];
      // Keep semantics unchanged for text members, forcing verification of original bytes.
      if (name.endsWith(".tgz")) bytes[4] ^= 1;
      else archive.members[name] = Buffer.concat([bytes, Buffer.from("\n")]);
    }]);
  }
  cases.push(
    ["missing member with otherwise valid sums", "archive-incomplete", ({ archive: { members } }) => {
      delete members["release/deploy.yaml"]; members.SHA256SUMS = sums(members);
    }],
    ["missing checksum", "checksum-inventory", ({ archive: { members } }) => {
      members.SHA256SUMS = Buffer.from(members.SHA256SUMS.toString().replace(/^.* {2}TREE\n/m, ""));
    }],
    ["duplicate checksum", "checksum-inventory", ({ archive: { members } }) => {
      members.SHA256SUMS = Buffer.concat([members.SHA256SUMS, Buffer.from(sha256(members.SHA) + "  SHA\n")]);
    }],
    ["other job, same number", "build-mismatch", ({ archive }) => { archive.ref.jobName = "sibling-job"; }],
    ["other source", "build-mismatch", ({ archive }) => { archive.ref.sourceFingerprint = "07".repeat(32); }],
    ["other build", "build-mismatch", ({ archive }) => { archive.ref.buildNumber++; }],
    ["self-attested inventory", "build-mismatch", (_pair, input) => { input.builds.length = 0; }],
    ["file names and green stage", "archive-incomplete", ({ archive }) => {
      archive.fileNames = Object.keys(archive.members); delete archive.members; archive.stage = "SUCCESS"; archive.accepted = true;
    }],
  );
  for (const [name, contents, reason] of [
    ["SHA", "fa".repeat(20), "candidate-mismatch"], ["TREE", "fe".repeat(20), "candidate-mismatch"],
    ["PACKAGER_SHA", "af".repeat(20), "packager-mismatch"],
    ["behavior.json", '{"accepted":true}', "behavior-invalid"], ["behavior.json", '{"mode":"live","accepted":true}', "behavior-invalid"],
    ["behavior.json", '{"mode":"fixture","accepted":false}', "behavior-invalid"],
  ]) cases.push(["self-consistent " + contents, reason, ({ archive: { members } }) => {
    members[name] = Buffer.from(contents + "\n"); members.SHA256SUMS = sums(members);
  }]);
  for (const [label, reason, change] of cases) await t.test(label, async () => {
    const pair = buildPair(binding);
    h.input = facts(pair);
    h.input.targets = [selection(pair)];
    h.input.observations = [observation(pair)];
    change(pair, h.input);
    const evidence = await h.evidence();
    assert.deepEqual(evidence.artifacts, []);
    assert.deepEqual(evidence.environments, []);
    assert.ok(evidence.reasons.includes(reason), JSON.stringify(evidence.reasons));
  });
});

test("scoping precedes provider access and projection, including collisions on repo, PR and task ID", async (t) => {
  const current = delivered(), foreign = delivered(2, sibling);
  foreign.title = "private-boat-record";
  const h = await openHub(t, { tasks: [foreign, current] });
  const binding = bindingFor(current);
  const pair = buildPair(binding);
  const outside = buildPair({ ...binding, projectScope: scope(sibling) }, { buildNumber: 777 });
  outside.build.ref.jobName = outside.archive.ref.jobName = "private-boat-job";
  h.input = facts(pair);
  const baseline = await h.read();
  h.input = facts(pair, outside);
  h.input.targets = [selection(outside, "private-boat-environment")];
  h.input.observations = [observation(outside, "private-boat-environment")];
  const mixed = await h.read();
  assert.deepEqual(mixed, baseline, "foreign records cannot change counts, reasons or details");
  assert.deepEqual(mixed.tasks.map((row) => row.task.id), [current.task.id]);
  assert.deepEqual(h.calls, [binding, binding]);
  assert.equal(deliveryList(mixed, { deliveryQuery: "#17" }).total, 1);
  assert.equal(deliveryList(mixed, { deliveryQuery: foreign.title }).rows.length, 0);
  assert.doesNotMatch(JSON.stringify(mixed), /paper-boat|private-boat/);
});

test("a previous candidate or frozen policy cannot vouch for the current product, even with the same tree", async (t) => {
  const h = await openHub(t);
  for (const [field, value] of Object.entries({ headCommitSha: "ff".repeat(20), expectedTreeSha: "11".repeat(20),
    proposalId: "obsolete-proposal", proposalHash: "00".repeat(32), policyHash: "12".repeat(32) })) {
    const binding = bindingFor(delivered());
    binding.target[field] = value;
    const pair = buildPair(binding);
    h.input = facts(pair);
    h.input.targets = [selection(pair)]; h.input.observations = [observation(pair)];
    const evidence = await h.evidence();
    assert.deepEqual(evidence.artifacts, [], field);
    assert.deepEqual(evidence.environments, [], field);
    assert.ok(evidence.reasons.length, field);
  }
});

test("an old cookie cannot adopt another configured project, while a fresh login can read its scoped candidate", async (t) => {
  const first = delivered(), second = delivered(2, sibling);
  const h = await openHub(t, { tasks: [first, second] });
  h.input = facts(buildPair(bindingFor(first)), buildPair(bindingFor(second)));
  await h.read();
  await h.configureProject(sibling);
  const stale = await h.get();
  assert.ok([401, 403, 409].includes(stale.status));
  assert.ok(!stale.body.tasks);
  assert.deepEqual(h.calls, [bindingFor(first)]);
  const fresh = await h.request(operations.sessionCreate.path, { method: "POST", headers: { authorization: "Bearer paper-fixture-manager" } });
  assert.equal(fresh.status, 200);
  const freshCookie = fresh.headers["Set-Cookie"].split(";")[0];
  const result = await h.request(deliveryPath, { headers: { cookie: freshCookie } });
  assert.equal(result.status, 200);
  assert.deepEqual(result.body.project, sibling);
  assert.deepEqual(result.body.tasks.map((row) => row.task.id), [second.task.id]);
  assert.deepEqual(h.calls, [bindingFor(first), bindingFor(second)]);
});

test("missing provider and historical unbound candidate still yield scoped, readable rows", async (t) => {
  const current = await issuedEntry(t, { prNumber: 17 }), legacy = delivered(3, project);
  delete legacy.verificationPolicy;
  const h = await openHub(t, { tasks: [current, legacy], provider: false });
  const data = await h.read();
  assert.equal(deliveryList(data).rows.length, 2);
  const currentRow = data.tasks.find((row) => row.task.id === current.task.id);
  const legacyRow = data.tasks.find((row) => row.task.id === legacy.task.id);
  assert.equal(currentRow.deliveryBinding.policyOrigin.status, "confirmed");
  assert.ok(currentRow.deliveryEvidence.reasons.includes("archive-missing"));
  assert.equal(legacyRow.deliveryBinding.policyOrigin.status, "unverified");
  assert.ok(legacyRow.deliveryEvidence.reasons.includes("candidate-unbound"));
  for (const row of data.tasks) {
    assert.deepEqual(row.deliveryEvidence.artifacts, []);
    assert.deepEqual(row.deliveryEvidence.environments, []);
    assert.ok(row.deliveryEvidence.reasons.length);
  }
});

test("an archive carrying a previously valid policy hash cannot supply the current task's missing binding", async (t) => {
  const entry = delivered(), pair = buildPair(bindingFor(entry));
  delete entry.verificationPolicy;
  const h = await openHub(t, { tasks: [entry] });
  h.input = { ...facts(pair), targets: [selection(pair)], observations: [observation(pair)] };
  const evidence = await h.evidence();
  assert.deepEqual(evidence.artifacts, []);
  assert.deepEqual(evidence.environments, []);
  assert.ok(evidence.reasons.length);
  assert.deepEqual(h.calls, []);
});
