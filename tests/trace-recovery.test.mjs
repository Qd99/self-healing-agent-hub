import assert from "node:assert/strict";
import {
  copyFile,
  mkdir,
  mkdtemp,
  readFile,
  rename,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createHealingService } from "../apps/healing-hub/src/console-service.mjs";
import { result } from "./fixtures/worker/fixture.mjs";

const worker = { id: "worker", name: "Worker", workerId: "w" };
const policy = { windowMs: 1000, minRuns: 2, failureCount: 1 };
const healthy = {
  version: 1,
  model: null,
  usage: null,
  truncated: false,
  steps: [{ stage: "checkout", state: "returned" }],
};
const failure = { success: false, action: "failed", logs: ["private-output"] };

async function fixture(t) {
  const rootDir = await mkdtemp(join(tmpdir(), "hub-recovery-"));
  const dataDir = join(rootDir, "data");
  const ledger = join(dataDir, "trace-quality");
  await mkdir(join(rootDir, "configs"));
  for (const file of [
    "healing-config.example.json",
    "healing-rules.example.json",
  ])
    await copyFile(
      new URL("../configs/" + file, import.meta.url),
      join(rootDir, "configs", file),
    );
  let time = 1800000000000;
  const create = (settings) =>
    createHealingService({
      rootDir,
      dataDir,
      leaseMs: 300,
      clock: () => time,
      integrationsConfig: {},
      integrationsEnv: {
        HUB_ADVANCED_ENABLED: "1",
        HUB_TRACE_QUALITY_JSON: JSON.stringify(settings),
      },
    });
  let hub = create(policy);
  t.after(async () => {
    await hub.close();
    await rm(rootDir, { recursive: true, force: true });
  });
  const project = await hub.advancedProject();
  async function lease() {
    const { taskId } = await hub.trigger(
      { title: "Repair", type: "lint-error", priority: "high" },
      "manager",
    );
    const grant = await hub.claim(
      { workerId: worker.workerId, engineId: "fast" },
      worker,
    );
    assert.equal(grant.task.task.id, taskId);
    const body = {
      workerId: worker.workerId,
      leaseId: grant.lease.id,
      qualityTrace: healthy,
    };
    return {
      taskId,
      body,
      complete: (result = failure, qualityTrace = healthy) =>
        hub.complete(taskId, { ...body, result, qualityTrace }, worker),
      cancel: () =>
        hub.taskAction(
          taskId,
          "cancel",
          { expectedRevision: grant.task.revision },
          "manager",
        ),
      confirm: () => hub.acknowledgeCancellation(taskId, body, worker),
    };
  }
  const disk = async (dir) =>
    JSON.parse(await readFile(join(dir, "console-state.json"), "utf8"));
  return {
    lease,
    ledger,
    primary: () => disk(dataDir),
    recorded: () => disk(ledger),
    tick: (ms) => {
      time += ms;
    },
    restart: async (settings = policy) => {
      await hub.close();
      hub = create(settings);
    },
    read: (id) => hub.traceQuality.read(project, id),
    merge: (id) =>
      hub.traceQuality.merged(
        project,
        {
          id,
          projectId: project.id,
          repo: project.repo,
          commitSha: "a".repeat(40),
        },
        "manager",
      ),
    async propose() {
      const { taskId, body } = await lease();
      const { summary, diff } = result();
      const checks = (await hub.snapshot()).safety.requiredChecks;
      await hub.proposal(
        taskId,
        {
          ...body,
          summary,
          diff,
          evidence: { testsRun: checks, checksPass: checks, checksFail: [] },
        },
        worker,
      );
      return taskId;
    },
  };
}

test("first terminal report wins despite conflicting later evidence and ACK replay", async (t) => {
  const f = await fixture(t);
  await (await f.lease()).complete();
  const [ticket] = (await f.read()).tasks;
  await f.merge(ticket.id);
  await f.propose();
  const late = await f.lease();
  f.tick(1000);
  const success = { success: true, action: "retry" };
  const ack = await late.complete(success);
  await late.complete(failure, null);
  assert.deepEqual(await late.complete(success), ack);
  const { runs, tasks } = await f.read();
  assert.deepEqual(
    runs.map((r) => r.result),
    ["failed", "proposed", "failed"],
  );
  assert.equal(runs.at(-1).score, 0);
  assert.equal(tasks[0].status, "monitoring");
  assert.equal(tasks[0].recovery, null);
  const cancelled = await f.lease();
  await cancelled.cancel();
  f.tick(301);
  const confirmation = await cancelled.confirm();
  await cancelled.complete();
  assert.deepEqual(await cancelled.confirm(), confirmation);
  assert.deepEqual(
    (await f.read()).runs.slice(3).map((r) => r.result),
    ["cancelled"],
  );
});

test("unavailable ledger preserves sanitized scores across restart and policy change", async (t) => {
  const f = await fixture(t);
  const first = await f.lease();
  await writeFile(f.ledger, "blocked");
  const ack = await first.complete();
  assert.equal(ack.taskId, first.taskId);
  const second = await f.lease();
  const invalid = { ...healthy, model: "secret:" + "x".repeat(50000) };
  await second.complete(failure, invalid);
  const pending = (await f.primary()).pendingTraceScores;
  assert.equal(pending.runs.length, 2);
  const serialized = JSON.stringify(pending);
  assert.ok(serialized.length < 5000);
  for (const raw of [
    first.body.leaseId,
    second.body.leaseId,
    "private-output",
    "secret:",
    "qualityTrace",
  ])
    assert.ok(!serialized.includes(raw));
  f.tick(5000);
  await f.restart({ ...policy, failureCount: 4 });
  await rename(f.ledger, f.ledger + ".old");
  const { runs, tasks } = await f.read();
  assert.deepEqual(
    runs.map((r) => [r.taskId, r.score]),
    [
      [first.taskId, 0],
      [second.taskId, null],
    ],
  );
  assert.equal(runs[0].at, new Date(1800000000000).toISOString());
  assert.equal((await f.read(runs[0].id)).policy.failureCount, 1);
  assert.equal(tasks.length, 1);
  assert.equal((await f.primary()).pendingTraceScores, undefined);
  assert.deepEqual(await first.complete(), ack);
  assert.deepEqual((await f.read()).runs, runs);
});

test("merge drains earlier proposals before monitoring and the next receipt drains intervening failures", async (t) => {
  const f = await fixture(t);
  await (await f.lease()).complete();
  const [ticket] = (await f.read()).tasks;
  const block = () =>
    rename(f.ledger, f.ledger + ".saved").then(() =>
      writeFile(f.ledger, "blocked"),
    );
  const unblock = async () => {
    await rename(f.ledger, f.ledger + ".block");
    await rename(f.ledger + ".saved", f.ledger);
  };
  await block();
  await f.propose();
  await unblock();
  await f.merge(ticket.id);
  assert.deepEqual(
    (await f.recorded()).activity.map((a) => a.action),
    ["scored", "opened", "scored", "merged"],
  );
  await f.propose();
  f.tick(500);
  await block();
  const failed = await f.lease();
  await failed.complete();
  await unblock();
  f.tick(500);
  const last = await f.propose();
  const { runs, tasks } = await f.recorded();
  assert.deepEqual(
    runs.slice(-2).map((r) => r.taskId),
    [failed.taskId, last],
  );
  assert.equal(tasks[0].status, "monitoring");
  assert.equal(tasks[0].alert, "firing");
  f.tick(1000);
  await f.propose();
  assert.equal((await f.read()).tasks[0].status, "closed");
});
