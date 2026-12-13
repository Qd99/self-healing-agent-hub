import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";

const root = new URL("..", import.meta.url).pathname;
const snapshotPath = join(root, "docs/reconciliation/sl-01-baseline-20261213.snapshot.json");

async function snapshot() {
  return JSON.parse(await readFile(snapshotPath, "utf8"));
}

async function runSnapshot(t, mutate) {
  const dir = await mkdtemp(join(tmpdir(), "sl01-reconcile-negative-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const value = await snapshot();
  mutate(value);
  const input = join(dir, "snapshot.json");
  await writeFile(input, JSON.stringify(value, null, 2) + "\n");
  return spawnSync(
    process.execPath,
    ["scripts/sl01-reconcile.mjs", "--input", input, "--output-dir", join(dir, "out")],
    { cwd: root, encoding: "utf8" },
  );
}

test("generates a deterministic 21-issue reconciliation report", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "sl01-reconcile-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const input = join(dir, "snapshot.json");
  const output = join(dir, "out");
  await writeFile(input, JSON.stringify(await snapshot(), null, 2) + "\n");
  const run = () =>
    spawnSync(
      process.execPath,
      ["scripts/sl01-reconcile.mjs", "--input", input, "--output-dir", output],
      { cwd: root, encoding: "utf8" },
    );

  const first = run();
  assert.equal(first.status, 0, first.stderr || first.stdout);
  const report = await readFile(join(output, "sl-01-baseline.md"), "utf8");
  assert.match(report, /21\/21/);
  assert.match(report, /B-02/);
  const firstJson = await readFile(join(output, "sl-01-baseline.json"), "utf8");
  const second = run();
  assert.equal(second.status, 0, second.stderr || second.stdout);
  assert.equal(await readFile(join(output, "sl-01-baseline.md"), "utf8"), report);
  assert.equal(await readFile(join(output, "sl-01-baseline.json"), "utf8"), firstJson);
});

test("rejects a snapshot bound to an old plan or code baseline", async (t) => {
  const oldPlan = await runSnapshot(t, (value) => {
    value.plan.sha256 = "0".repeat(64);
  });
  assert.notEqual(oldPlan.status, 0);
  assert.match(oldPlan.stderr, /integrity/);

  const oldBaseline = await runSnapshot(t, (value) => {
    value.baseline = "f".repeat(40);
  });
  assert.notEqual(oldBaseline.status, 0);
  assert.match(oldBaseline.stderr, /integrity/);
});

test("rejects missing evidence instead of silently marking an issue successful", async (t) => {
  const missing = await runSnapshot(t, (value) => {
    value.issues[0].evidenceRefs = [];
  });
  assert.notEqual(missing.status, 0);
  assert.match(missing.stderr, /integrity/);
});

test("rejects an empty or incomplete issue matrix", async (t) => {
  const empty = await runSnapshot(t, (value) => {
    value.issues = [];
  });
  assert.notEqual(empty.status, 0);
  assert.match(empty.stderr, /integrity/);

  const duplicate = await runSnapshot(t, (value) => {
    value.issues[1].number = value.issues[0].number;
  });
  assert.notEqual(duplicate.status, 0);
  assert.match(duplicate.stderr, /integrity/);
});

test("rejects every mutable fact when the protected snapshot digest no longer matches", async (t) => {
  const mutations = [
    ["issue status", (value) => (value.issues[0].status = "implemented")],
    ["issue evidence", (value) => (value.issues[0].evidenceRefs = ["forged:evidence"])],
    ["issue owner", (value) => (value.issues[0].owner = "伪造主体")],
    ["issue source", (value) => (value.issues[0].sourceRefs = ["forged:source"])],
    ["issue gap", (value) => (value.issues[0].gap = "伪造为无差距")],
    ["test count", (value) => (value.checks.testCounts.values[0] = 999)],
    ["ci status", (value) => (value.checks.ci.status = "implemented")],
    ["PR base", (value) => (value.pullRequests.find((pr) => pr.number === 28).baseSha = "0".repeat(40))],
    ["PR head", (value) => (value.pullRequests.find((pr) => pr.number === 28).headSha = "0".repeat(40))],
    ["PR state", (value) => (value.pullRequests.find((pr) => pr.number === 28).state = "closed")],
    ["PR draft", (value) => (value.pullRequests.find((pr) => pr.number === 28).draft = false)],
    ["PR mergeability", (value) => (value.pullRequests.find((pr) => pr.number === 28).mergeableState = "clean")],
    ["PR field deletion", (value) => delete value.pullRequests.find((pr) => pr.number === 28).headSha],
    ["collector identity", (value) => (value.integrity.collectorId = "untrusted-input")],
    ["protected digest", (value) => (value.integrity.factsDigest = "0".repeat(64))],
    ["integrity deletion", (value) => delete value.integrity],
  ];
  for (const [name, mutate] of mutations) {
    const result = await runSnapshot(t, mutate);
    assert.notEqual(result.status, 0, name);
    assert.match(result.stderr, /integrity|digest/i, name);
  }
});
