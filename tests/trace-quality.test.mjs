import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import test from "node:test";
import { createTraceQuality } from "../apps/healing-hub/src/trace-quality.mjs";
import { projectScope } from "../apps/healing-hub/src/advanced-model.mjs";

const project = { id: "cart", repo: "org/cart" };
const other = { ...project, id: "sibling" };
const configured = {
  windowMs: 1000,
  cooldownMs: 5000,
  minScore: 80,
  minRuns: 2,
  failureCount: 2,
};
async function fixture(t, overrides = {}, primary) {
  const dataDir = await mkdtemp(join(tmpdir(), "hub-trace-quality-"));
  let time = 1000000;
  const create = () =>
    createTraceQuality({
      dataDir,
      primary,
      enabled: true,
      env: {
        HUB_TRACE_QUALITY_JSON: JSON.stringify({ ...configured, ...overrides }),
      },
      clock: () => time,
    });
  let service = create();
  t.after(async () => {
    await service.close();
    await rm(dataDir, { recursive: true, force: true });
  });
  return {
    get service() {
      return service;
    },
    tick(ms) {
      time += ms;
    },
    async restart() {
      await service.close();
      service = create();
    },
    report(id, result = "failed", patch = {}) {
      return service.record({
        scope: projectScope(project),
        taskId: "t-" + id,
        taskType: "ci-failure",
        workerId: "w",
        phase: "diagnose",
        leaseId: "private-lease-" + id,
        retryCount: 0,
        result,
        qualityTrace: {
          version: 1,
          model: null,
          steps: [
            { stage: "checkout", state: "start" },
            {
              stage: "checkout",
              state: result === "failed" ? "error" : "returned",
            },
          ],
          usage: null,
          truncated: false,
        },
        ...patch,
      });
    },
    merge(id, sha = "a".repeat(40)) {
      return service.merged(
        project,
        { projectId: project.id, repo: project.repo, id, commitSha: sha },
        "manager",
      );
    },
  };
}

test("a full primary store cannot hide committed evidence or report a false merge failure", async (t) => {
  const state = {};
  let full = true;
  const primary = {
    read: async () => structuredClone(state),
    async transact(operation) {
      const next = structuredClone(state);
      const result = operation(next);
      if (full) throw Object.assign(new Error("full"), { code: "STORE_FULL" });
      if (result.changed) state.pendingTraceScores = next.pendingTraceScores;
    },
  };
  const f = await fixture(t, { failureCount: 1 }, primary);
  f.service.enqueue(state, {
    scope: projectScope(project),
    taskId: "t1",
    taskType: "ci-failure",
    workerId: "w",
    phase: "diagnose",
    leaseId: "L1",
    retryCount: 0,
    result: "failed",
    qualityTrace: {
      version: 1,
      model: null,
      steps: [{ stage: "checkout", state: "error" }],
      usage: null,
      truncated: false,
    },
  });
  await f.service.flushAfterReceipt(projectScope(project));
  const { tasks, runs } = await f.service.read(project);
  assert.equal(tasks.length, 1);
  assert.equal((await f.service.read(project, runs[0].id)).run.id, runs[0].id);
  assert.equal((await f.merge(tasks[0].id)).task.status, "monitoring");
  assert.ok(state.pendingTraceScores);
  full = false;
  const saved = await f.service.read(project);
  assert.equal(saved.runs.length, 1);
  assert.equal(saved.activity.filter((e) => e.action === "merged").length, 1);
  assert.equal(state.pendingTraceScores, undefined);
});

test("trace quality isolates tenants and phases, deduplicates receipts and links durable evidence", async (t) => {
  const f = await fixture(t);
  await Promise.all([
    f.report(1),
    f.report(1),
    f.report(2, "failed", { scope: projectScope(other) }),
    f.report(3, "failed", { phase: "execute" }),
  ]);
  const initial = await f.service.read(project);
  assert.equal(initial.runs.length, 2);
  assert.equal(initial.tasks.length, 0);
  await Promise.all([f.report(4), f.report(5)]);
  await f.restart();
  const { tasks, activity } = await f.service.read(project);
  assert.equal(tasks.length, 1);
  const [task] = tasks;
  assert.equal(task.alert, "firing");
  assert.equal(task.status, "open");
  assert.equal(task.evidence.length, 2);
  assert.equal(activity.filter((a) => a.action === "opened").length, 1);
  const { runId, url } = task.evidence[0];
  assert.equal(url, "/api/healing/advanced/trace-quality?runId=" + runId);
  const { run } = await f.service.read(project, runId);
  assert.equal(run.id, runId);
  assert.ok(
    !JSON.stringify(await f.service.read(project)).includes("private-lease"),
  );
  await assert.rejects(f.service.read(other, runId), { status: 404 });
  await assert.rejects(
    f.service.merged(
      other,
      {
        projectId: project.id,
        repo: project.repo,
        id: task.id,
        commitSha: "1".repeat(40),
      },
      "M",
    ),
    { status: 403 },
  );
});

test("post-merge recovery needs fresh uninterrupted healthy coverage; cooldown excludes a second ticket", async (t) => {
  const f = await fixture(t);
  const current = async () => (await f.service.read(project)).tasks;
  await f.report(1);
  await f.report(2);
  const [{ id }] = await current();
  await f.report(3, "succeeded");
  f.tick(1000);
  await f.report(4, "succeeded");
  assert.equal((await current())[0].status, "open");
  await f.merge(id);
  await f.report(5, "succeeded");
  f.tick(900);
  await f.merge(id);
  await assert.rejects(f.merge(id, "b".repeat(40)), { status: 409 });
  await f.report(6);
  await f.report(7, "succeeded");
  f.tick(600);
  await f.report(8, "succeeded", { qualityTrace: null });
  f.tick(500);
  await f.report(9, "succeeded");
  assert.equal((await current())[0].alert, "firing");
  await f.restart();
  f.tick(1000);
  await f.report(10, "succeeded");
  const [resolved] = await current();
  assert.equal(resolved.status, "closed");
  assert.equal(resolved.alert, "resolved");
  await f.report(11);
  await f.report(12);
  assert.equal((await current()).length, 1);
  f.tick(5001);
  await f.report(13);
  await f.report(14);
  assert.equal((await current()).length, 2);
});

test("scores use the configured window, not historical breaches", async (t) => {
  const f = await fixture(t, { failureCount: 10 });
  await f.report(1);
  f.tick(1001);
  await f.report(2);
  assert.equal((await f.service.read(project)).tasks.length, 0);
  await f.report(3);
  const [task] = (await f.service.read(project)).tasks;
  assert.equal(task.trigger, "score");
  assert.equal(task.evidence.length, 2);
});
test("cluster opens independently of the average threshold", async (t) => {
  const f = await fixture(t, { minRuns: 5 });
  await f.report(1);
  await f.report(2);
  const [task] = (await f.service.read(project)).tasks;
  assert.equal(task.trigger, "cluster");
});
