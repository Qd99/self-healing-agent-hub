import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { projectScope } from "../apps/healing-hub/src/advanced-model.mjs";
import { createTraceQuality } from "../apps/healing-hub/src/trace-quality.mjs";

const project = { id: "cart", repo: "org/cart" };
const rate = { inputMicrosPerMillion: 1, outputMicrosPerMillion: 1 };
const step = (stage, state) => ({ stage, state });
const failedBase = [step("base-check", "start"), step("worker", "error")];
const base = [step("base-check", "start"), step("base-check", "returned")];
const model = [step("model", "start"), step("model", "returned")];

async function fixture(t) {
  const dataDir = await mkdtemp(join(tmpdir(), "trace-pre-model-"));
  let time = 1000000;
  let sequence = 0;
  const ledger = createTraceQuality({
    dataDir,
    enabled: true,
    clock: () => time,
    env: {
      HUB_TRACE_QUALITY_JSON: JSON.stringify({
        minRuns: 2,
        failureCount: 2,
        windowMs: 1000,
        prices: { a: rate, b: rate },
      }),
    },
  });
  t.after(async () => {
    await ledger.close();
    await rm(dataDir, { recursive: true, force: true });
  });
  const read = () => ledger.read(project);
  function report(steps, name = "a", options = {}) {
    const id = String(++sequence);
    return ledger.record({
      taskId: id,
      leaseId: id,
      scope: projectScope(project),
      taskType: "ci-failure",
      phase: "diagnose",
      workerId: "w",
      retryCount: 0,
      result: "proposed",
      qualityTrace: {
        version: 1,
        steps,
        model: name,
        usage: name ? { input: 1, output: 1 } : null,
        truncated: false,
      },
      ...options,
    });
  }
  return {
    read,
    report,
    tick: (ms) => (time += ms),
    async open(steps = failedBase, name = null, second = steps) {
      await report(steps, name, { result: "failed" });
      await report(second, name, { result: "failed" });
      const { id } = (await read()).tasks.at(-1);
      await ledger.merged(
        project,
        {
          id,
          projectId: project.id,
          repo: project.repo,
          commitSha: "a".repeat(40),
        },
        "manager",
      );
    },
  };
}

test("baseline checks returning before a failed diagnosis still need successful baseline coverage", async (t) => {
  const f = await fixture(t);
  const checked = [
    ...base,
    step("baseline-checks", "start"),
    step("baseline-checks", "returned"),
  ];
  await f.open([...checked, step("worker", "error")]);
  await f.report([...base, ...model]);
  f.tick(1000);
  await f.report([...base, ...model]);
  assert.equal((await f.read()).tasks[0].status, "monitoring");
  await f.report([...checked, ...model]);
  f.tick(1000);
  await f.report([...checked, ...model]);
  assert.equal((await f.read()).tasks[0].status, "closed");
});

test("one receipt can prove base recovery and its own model's recovery only", async (t) => {
  const f = await fixture(t);
  await f.open();
  const failed = [...base, step("model", "error")];
  await f.open(failed, "a");
  await f.open(failed, "b");
  await f.report([...base, ...model]);
  f.tick(999);
  await f.report([...base, ...model]);
  const [pending] = (await f.read()).tasks;
  assert.equal(pending.status, "monitoring");
  assert.equal(pending.recovery?.count, 2);
  f.tick(1);
  await f.report([...base, ...model]);
  const { tasks, runs, activity } = await f.read();
  assert.deepEqual(
    tasks.map(({ model, status }) => [model, status]),
    [
      [null, "closed"],
      ["a", "closed"],
      ["b", "monitoring"],
    ],
  );
  assert.equal(runs.length, 9);
  assert.equal(activity.filter((a) => a.action === "scored").length, 9);
  for (const task of tasks.slice(0, 2)) {
    assert.equal(task.alert, "resolved");
    assert.equal(task.recoveredBy.runId, runs.at(-1).id);
  }
});

test("a high score cannot replace a matching pre-model return", async (t) => {
  const f = await fixture(t);
  await f.open();
  for (const patch of [
    { scope: projectScope({ ...project, id: "other" }) },
    { taskType: "format-error" },
    { phase: "execute" },
  ]) {
    await f.report([...base, ...model], "a", patch);
  }
  await f.report(model);
  await f.report([base[0], ...model]);
  await f.report([...model, ...base]);
  await f.report([step("checkout", "returned")], null);
  f.tick(1000);
  await f.report([step("checkout", "returned")], null);
  const { tasks, runs } = await f.read();
  assert.ok(runs.slice(2).every((run) => run.score === 100));
  assert.equal(tasks[0].status, "monitoring");
  assert.equal(tasks[0].recovery?.count ?? 0, 0);
});

test("checkout relapse restarts the window and an earlier base return is insufficient", async (t) => {
  const f = await fixture(t);
  const broken = [...base, step("checkout", "error")];
  const success = [...base, step("checkout", "returned"), ...model];
  await f.open(broken);
  await f.report([...base, ...model]);
  f.tick(1000);
  await f.report(success);
  assert.equal((await f.read()).tasks[0].recovery?.count, 1);
  f.tick(500);
  await f.report(broken, null, { result: "failed" });
  f.tick(500);
  await f.report(success);
  assert.equal((await f.read()).tasks[0].status, "monitoring");
  f.tick(1000);
  await f.report(success);
  assert.equal((await f.read()).tasks[0].status, "closed");
});

test("a missing model name alone cannot establish a pre-model failure", async (t) => {
  const f = await fixture(t);
  await f.open([...base, step("model", "error"), step("worker", "error")]);
  await f.report([...base, ...model]);
  f.tick(1000);
  await f.report([...base, ...model]);
  assert.equal((await f.read()).tasks[0].status, "monitoring");
});

test("each sample must cover every implicated stage and retries count once", async (t) => {
  const f = await fixture(t);
  const checkout = step("checkout", "returned");
  await f.open(failedBase, null, [...base, step("checkout", "error")]);
  await f.report([...base, ...model]);
  f.tick(1000);
  await f.report([checkout, ...model]);
  const success = [...base, checkout, ...model];
  const receipt = { taskId: "one", leaseId: "attempt" };
  await f.report(success, "a", receipt);
  f.tick(1000);
  await f.report(success, "a", receipt);
  const [pending] = (await f.read()).tasks;
  assert.equal(pending.status, "monitoring");
  assert.equal(pending.recovery?.count, 1);
  await f.report(success);
  assert.equal((await f.read()).tasks[0].status, "closed");
});

test("unknown cost interrupts otherwise attributable recovery", async (t) => {
  const f = await fixture(t);
  await f.open();
  const success = [...base, ...model];
  await f.report(success);
  f.tick(500);
  await f.report(success, "unpriced");
  assert.equal((await f.read()).runs.at(-1).score, null);
  f.tick(500);
  await f.report(success);
  assert.equal((await f.read()).tasks[0].status, "monitoring");
  f.tick(1000);
  await f.report(success);
  assert.equal((await f.read()).tasks[0].status, "closed");
});
