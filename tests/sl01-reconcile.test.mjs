import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";

const root = new URL("..", import.meta.url).pathname;
const ids = [...Array.from({ length: 19 }, (_, index) => index + 3), 24, 25];
const sha = (char) => char.repeat(40);

function snapshot() {
  return {
    schemaVersion: 1,
    plan: {
      id: "HUB-FLOW-20261212",
      version: "v1.1",
      sha256: "fa94a49d6a975c71842f9297f6222e5c13e0ba5810284ddb2683ce82b78bb593",
    },
    repository: "Qd99/self-healing-agent-hub",
    baseline: "2727b074706229f93511cd683bd12c4acdd1351a",
    tree: "5dfdbb2d2ab2463e05bcb104a14770bf31457c9c",
    queriedAt: "2026-12-13T14:29:50+08:00",
    issues: ids.map((number) => ({
      number,
      title: `[需求] #${number}`,
      url: `https://github.com/Qd99/self-healing-agent-hub/issues/${number}`,
      status: "partial",
      enabled: "unverified",
      acceptance: "unverified",
      gap: "需要按当前基线补充核验。",
      decision: "supplement",
      owner: "开发",
      sourceRefs: [`issues/${number}`],
      evidenceRefs: [`baseline:${sha("2")}`],
    })),
    pullRequests: [
      { number: 2, state: "closed", merged: true, url: "https://github.com/Qd99/self-healing-agent-hub/pull/2" },
      { number: 23, state: "closed", merged: true, url: "https://github.com/Qd99/self-healing-agent-hub/pull/23" },
      { number: 22, state: "open", draft: true, merged: false, url: "https://github.com/Qd99/self-healing-agent-hub/pull/22" },
      { number: 28, state: "open", draft: true, merged: false, mergeableState: "dirty", url: "https://github.com/Qd99/self-healing-agent-hub/pull/28" },
    ],
    checks: {
      ci: { status: "unverified", evidence: ["GitHub root workflow/status snapshot"], gap: "外部 Jenkins 未核验。" },
      testCounts: { status: "blocked", values: [812, 818, 710], evidence: ["历史报告"], gap: "版本、环境和发现范围未解释。" },
    },
    blockers: ["B-01", "B-02", "B-03", "B-04", "B-05", "B-06", "B-07", "B-08"],
  };
}

async function runSnapshot(t, mutate) {
  const dir = await mkdtemp(join(tmpdir(), "sl01-reconcile-negative-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const value = snapshot();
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
  await writeFile(input, JSON.stringify(snapshot(), null, 2) + "\n");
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
  assert.match(oldPlan.stderr, /plan\.sha256/);

  const oldBaseline = await runSnapshot(t, (value) => {
    value.baseline = "f".repeat(40);
  });
  assert.notEqual(oldBaseline.status, 0);
  assert.match(oldBaseline.stderr, /baseline/);
});

test("rejects missing evidence instead of silently marking an issue successful", async (t) => {
  const missing = await runSnapshot(t, (value) => {
    value.issues[0].evidenceRefs = [];
  });
  assert.notEqual(missing.status, 0);
  assert.match(missing.stderr, /evidenceRefs/);
});

test("rejects an empty or incomplete issue matrix", async (t) => {
  const empty = await runSnapshot(t, (value) => {
    value.issues = [];
  });
  assert.notEqual(empty.status, 0);
  assert.match(empty.stderr, /exactly 21/);

  const duplicate = await runSnapshot(t, (value) => {
    value.issues[1].number = value.issues[0].number;
  });
  assert.notEqual(duplicate.status, 0);
  assert.match(duplicate.stderr, /ordered/);
});
