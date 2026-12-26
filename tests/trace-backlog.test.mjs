import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { projectScope } from "../apps/healing-hub/src/advanced-model.mjs";
import { createTraceQuality } from "../apps/healing-hub/src/trace-quality.mjs";

const project = { id: "cart", repo: "org/cart" };
const other = { ...project, id: "other" };
const rate = { inputMicrosPerMillion: 1, outputMicrosPerMillion: 1 };

async function fixture(t, settings = {}) {
  const dataDir = await mkdtemp(join(tmpdir(), "trace-backlog-"));
  const state = {};
  let now = 0;
  const ledger = createTraceQuality({
    dataDir,
    enabled: true,
    clock: () => now,
    env: {
      HUB_TRACE_QUALITY_JSON: JSON.stringify({
        windowMs: 1000,
        minRuns: 2,
        failureCount: 2,
        cooldownMs: 500,
        prices: { a: rate, b: rate },
        ...settings,
      }),
    },
    primary: {
      read: () => structuredClone(state),
      transact: (operation) => operation(state),
    },
  });
  t.after(async () => {
    await ledger.close();
    await rm(dataDir, { recursive: true, force: true });
  });
  return {
    ledger,
    read: () => ledger.read(project),
    enqueue(id, at, result = "succeeded", model = null, tenant = project) {
      now = at;
      const input = {
        scope: projectScope(tenant),
        taskId: String(id),
        leaseId: "private-" + id,
        taskType: "ci-failure",
        phase: "diagnose",
        workerId: "w",
        retryCount: 0,
        result,
        qualityTrace: {
          version: 1,
          model,
          usage: model ? { input: 1, output: 1 } : null,
          truncated: false,
          steps: [
            {
              stage: "checkout",
              state: result === "failed" ? "error" : "returned",
            },
          ],
        },
      };
      ledger.enqueue(state, input);
      return input;
    },
  };
}

test("a healthy backlog does not revisit each prior receipt for every score", async (t) => {
  const f = await fixture(t);
  const size = 300;
  for (let i = 0; i < size; i++) f.enqueue(i, i);
  const parse = t.mock.method(Date, "parse");
  const { runs, tasks, activity } = await f.read();
  const parses = parse.mock.callCount();
  parse.mock.restore();
  assert.equal(activity.length, size);
  assert.equal(runs.at(-1).sequence, size);
  assert.deepEqual(tasks, []);
  assert.ok(parses < size * 10, `parsed ${parses} dates for ${size} receipts`);
});

test("backfill preserves inclusive and out-of-order windows, first receipt and latest three failures", async (t) => {
  const f = await fixture(t, { minRuns: 10, failureCount: 4 });
  f.enqueue(0, 0, "failed");
  f.enqueue(1, 1000, "failed");
  await f.read();
  f.enqueue(1, 1500);
  f.enqueue(2, 1500, "failed");
  f.enqueue(3, 2600, "failed");
  f.enqueue(4, 2000, "skipped");
  const last = f.enqueue(5, 2000, "failed");
  f.enqueue(5, 2000);
  await f.ledger.record(last);
  const { tasks, runs, activity } = await f.read();
  assert.equal(runs.length, 6);
  assert.equal(activity.length, 7);
  assert.equal(tasks.length, 1);
  const [task] = tasks;
  assert.equal(task.trigger, "cluster");
  assert.equal(task.samples, 5);
  assert.equal(task.failures, 4);
  assert.equal(task.average, 0);
  assert.deepEqual(
    task.evidence.map((e) => e.runId),
    [2, 3, 5].map((i) => runs[i].id),
  );
});

test("one batch can close a pre-model alert, cool down and reopen on fresh scores only", async (t) => {
  const f = await fixture(t, { failureCount: 5 });
  f.enqueue(1, 0, "failed");
  f.enqueue(2, 0, "failed");
  const [opened] = (await f.read()).tasks;
  await f.ledger.merged(
    project,
    {
      projectId: project.id,
      repo: project.repo,
      id: opened.id,
      commitSha: "a".repeat(40),
    },
    "manager",
  );
  f.enqueue(3, 0, "succeeded", "a");
  f.enqueue(4, 1000, "succeeded", "a", other);
  f.enqueue(5, 1000, "succeeded", "b");
  f.enqueue(6, 1000, "succeeded", "a");
  f.enqueue(7, 1000, "failed");
  f.enqueue(8, 1000, "failed");
  f.enqueue(9, 1500);
  const { tasks, runs, activity } = await f.read();
  assert.equal(tasks.length, 2);
  assert.equal(tasks[0].status, "closed");
  assert.equal(tasks[0].recoveredBy.runId, runs[3].id);
  assert.equal(tasks[0].recovery.count, 2);
  assert.equal(activity.filter((a) => a.action === "cooldown").length, 1);
  assert.equal(tasks[1].trigger, "score");
  assert.equal(tasks[1].samples, 3);
  assert.equal(tasks[1].average, 100 / 3);
  assert.deepEqual(
    tasks[1].evidence.map((e) => e.runId),
    runs.slice(-3, -1).map((r) => r.id),
  );
  assert.deepEqual((await f.ledger.read(other)).tasks, []);
});
