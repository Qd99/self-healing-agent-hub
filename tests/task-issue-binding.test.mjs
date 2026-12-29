import assert from "node:assert/strict";
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createApiClient } from "../apps/console/public/api-client.js";
import { createHealingService } from "../apps/healing-hub/src/console-service.mjs";
import { createV20Hub } from "./helpers/v20-hub.mjs";

const project = { id: "fixture", repo: "example/work", defaultBranch: "main" };
const binding = { projectId: project.id, repo: project.repo, number: 17 };
const task = { title: "Issue #86 and PR #87", type: "lint-error", priority: "high" };
const request = { ...task, issueBinding: binding, requestId: "create" };
const actor = "fixture-manager";
const invalid = { status: 400, code: "INVALID_REQUEST" };
const row = (snapshot, id) => snapshot.tasks.find((entry) => entry.task.id === id);
const context = (snapshot, id) => row(snapshot, id).task.payload.context;

async function fixture(t) {
  const rootDir = await mkdtemp(join(tmpdir(), "hub-binding-"));
  const dataDir = join(rootDir, "data");
  const filename = join(dataDir, "console-state.json");
  const integrationsFetch = t.mock.fn(() => assert.fail("unexpected upstream read"));
  const services = [];
  t.after(async () => {
    for (const service of services) await service.close();
    await rm(rootDir, { recursive: true, force: true });
    assert.equal(integrationsFetch.mock.callCount(), 0);
  });
  const open = () => {
    const service = createHealingService({
      rootDir,
      dataDir,
      integrationsEnv: {},
      integrationsConfig: {},
      integrationsFetch,
    });
    services.push(service);
    return service;
  };
  const configure = (current, enabled = true) =>
    writeFile(join(rootDir, "configs/healing-config.json"), JSON.stringify({
      project: current,
      triggers: { manual: { enabled } },
      engines: { fast: { type: "pull-worker" } },
      safety: {},
    }));
  await mkdir(join(rootDir, "configs"));
  await copyFile(
    new URL("../configs/healing-rules.example.json", import.meta.url),
    join(rootDir, "configs/healing-rules.json"),
  );
  await configure(project);
  return { service: open(), open, configure, filename };
}

test("triggerTask and retry project only the explicit issue through management HTTP", async (t) => {
  const upstream = t.mock.fn(() => assert.fail("unexpected upstream read"));
  const hub = await createV20Hub(t, { integrationsFetch: upstream });
  const { cookie } = await hub.login();
  const api = createApiClient({
    fetch: (path, init) => fetch(hub.base + path, {
      ...init,
      headers: { ...init.headers, Origin: hub.base, Cookie: cookie },
    }),
  });
  const { project: { id, repo } } = await api.getSnapshot();
  const issueBinding = { projectId: id, repo, number: 42 };
  const input = { ...task, type: "architecture-violation", issueBinding };
  await assert.rejects(api.triggerTask({
    ...input, issueBinding: { ...issueBinding, repo: "unrelated/repo" },
  }), invalid);
  const { taskId, snapshot } = await api.triggerTask(input);
  assert.equal(snapshot.tasks.length, 1);
  assert.equal(context(snapshot, taskId).issueNumber, 42);
  await api.taskAction(taskId, "cancel", { expectedRevision: 1 });
  const retry = await api.taskAction(taskId, "retry", { expectedRevision: 2 });
  assert.equal(context(await api.getSnapshot(), retry.taskId).issueNumber, 42);
  assert.equal(upstream.mock.callCount(), 0);
});

test("explicit binding survives persistence, single and bulk retries and replay", async (t) => {
  const { service, open, filename } = await fixture(t);
  const { taskId, snapshot } = await service.trigger(request, actor);
  assert.deepEqual(context(snapshot, taskId), { retryCount: 0, issueNumber: 17 });
  await service.taskAction(taskId, "cancel", { expectedRevision: 1 }, actor);
  await service.close();
  const saved = JSON.parse(await readFile(filename, "utf8"));
  assert.equal(context(saved, taskId).issueNumber, 17);

  const next = open();
  const replay = await next.trigger(request, actor);
  assert.equal(replay.taskId, taskId);
  assert.equal(context(replay.snapshot, taskId).issueNumber, 17);
  await assert.rejects(next.trigger({
    ...request, issueBinding: { ...binding, number: 18 },
  }, actor), { code: "IDEMPOTENCY_CONFLICT" });
  const retry = { expectedRevision: 2, requestId: "retry" };
  const child = await next.taskAction(taskId, "retry", retry, actor);
  assert.deepEqual(context(child.snapshot, child.taskId), {
    retryCount: 1, retryOf: taskId, issueNumber: 17,
  });
  assert.equal((await next.taskAction(taskId, "retry", retry, actor)).taskId, child.taskId);
  await next.taskAction(child.taskId, "cancel", { expectedRevision: 1 }, actor);
  const { report } = await next.bulk({
    type: "retry", items: [{ id: child.taskId, revision: 2 }],
  }, actor);
  const grandchild = report.applied[0].newId;
  await next.close();
  const restored = await open().snapshot();
  assert.equal(restored.tasks.length, 3);
  assert.deepEqual(context(restored, grandchild), {
    retryCount: 2, retryOf: child.taskId, issueNumber: 17,
  });
  for (const id of [taskId, child.taskId])
    assert.equal(context(restored, id).issueNumber, 17);
});

test("unbound tasks never infer a binding from text, PR, result or caller context", async (t) => {
  const { service, open } = await fixture(t);
  const { taskId } = await service.trigger({
    ...task, context: { issueNumber: 1 }, description: "Fixes #88",
  }, actor);
  const { lease } = await service.claim({ engineId: "fast", workerId: "test" }, "worker");
  await service.complete(taskId, {
    leaseId: lease.id,
    result: { success: false, action: "failed", changes: { pr: 89, issue: 90 } },
  }, "worker");
  await service.close();
  const snapshot = await open().snapshot();
  assert.equal(row(snapshot, taskId).result.changes.issue, 90);
  assert.deepEqual(context(snapshot, taskId), { retryCount: 0 });
});

test("only exact project, repo and positive safe integer bindings enter the queue", async (t) => {
  const { service, configure } = await fixture(t);
  const before = await service.snapshot();
  for (const issueBinding of [
    null, false, [], 17, "17", {}, { number: 17 },
    { ...binding, repo: "example/other" },
    { ...binding, projectId: "other" },
    { ...binding, projectId: " fixture" },
    { ...binding, extra: "ignored?" },
    ...[0, -1, 1.5, "17", null, true, {}, [], Number.MAX_SAFE_INTEGER + 1]
      .map((number) => ({ ...binding, number })),
  ]) {
    await assert.rejects(service.trigger({ ...task, issueBinding }, actor), invalid);
  }
  const after = await service.snapshot();
  assert.equal(after.revision, before.revision);
  assert.deepEqual(after.tasks, []);
  assert.deepEqual(after.activity, []);
  for (const number of [1, Number.MAX_SAFE_INTEGER]) {
    const { taskId, snapshot } = await service.trigger({
      ...task, issueBinding: { ...binding, number },
    }, actor);
    assert.equal(context(snapshot, taskId).issueNumber, number);
  }
  await configure(project, false);
  await assert.rejects(service.trigger(request, actor), { code: "TRIGGER_DISABLED" });
});

test("a project or repository switch hides the binding and rejects stale writes", async (t) => {
  const { service, configure } = await fixture(t);
  const { taskId } = await service.trigger(request, actor);
  await service.taskAction(taskId, "cancel", { expectedRevision: 1 }, actor);
  for (const other of [{ id: "other" }, { repo: "example/other" }]) {
    await configure({ ...project, ...other });
    const view = await service.snapshot();
    assert.deepEqual(context(view, taskId), { retryCount: 0 });
    await assert.rejects(service.trigger(request, actor), { status: 409 });
    await assert.rejects(service.taskAction(taskId, "retry", {
      expectedRevision: 2,
    }, actor), { status: 409 });
    const { report } = await service.bulk({
      type: "retry", items: [{ id: taskId, revision: 2 }],
    }, actor);
    assert.equal(report.applied.length, 0);
    assert.equal(report.skipped[0].id, taskId);
    assert.equal((await service.snapshot()).tasks.length, 1);
  }
  await configure(project);
  assert.equal(context(await service.snapshot(), taskId).issueNumber, 17);
});

for (const bulk of [false, true]) {
  test(`bound ${bulk ? "bulk" : "single"} retry receipts cannot replay across projects`, async (t) => {
    const { service, configure } = await fixture(t);
    const { taskId } = await service.trigger(request, actor);
    await service.taskAction(taskId, "cancel", { expectedRevision: 1 }, actor);
    const replay = bulk
      ? () => service.bulk({
          type: "retry", requestId: "repeat", items: [{ id: taskId, revision: 2 }],
        }, actor)
      : () => service.taskAction(taskId, "retry", {
          expectedRevision: 2, requestId: "repeat",
        }, actor);
    const result = await replay();
    assert.equal(result.snapshot.tasks.length, 2);
    await configure({ ...project, id: "other" });
    await assert.rejects(replay(), { code: "IDEMPOTENCY_CONFLICT" });
    await configure(project);
    assert.deepEqual((await replay()).snapshot.tasks, result.snapshot.tasks);
  });
}

test("retry cannot replace an existing binding or add one to legacy tasks", async (t) => {
  const { service } = await fixture(t);
  for (const input of [request, task]) {
    const { taskId } = await service.trigger(input, actor);
    await service.taskAction(taskId, "cancel", { expectedRevision: 1 }, actor);
    const issueBinding = { ...binding, number: 44 };
    await assert.rejects(service.taskAction(taskId, "retry", {
      expectedRevision: 2, issueBinding,
    }, actor), invalid);
    await assert.rejects(async () => service.bulk({
      type: "retry", items: [{ id: taskId, revision: 2, issueBinding }],
    }, actor), invalid);
    await assert.rejects(async () => service.bulk({
      type: "retry", issueBinding, items: [{ id: taskId, revision: 2 }],
    }, actor), invalid);
    const retry = await service.taskAction(taskId, "retry", { expectedRevision: 2 }, actor);
    assert.equal(context(retry.snapshot, retry.taskId).issueNumber, input.issueBinding?.number);
  }
});

test("malformed stored bindings fail closed on reload", async (t) => {
  const { service, open, filename } = await fixture(t);
  await service.trigger(request, actor);
  await service.close();
  const saved = await readFile(filename, "utf8");
  for (const mutate of [
    ...[0, -1, 2.3, "17", null, {}, Number.MAX_SAFE_INTEGER + 1].map(
      (number) => (entry) => { entry.task.payload.context.issueNumber = number; },
    ),
    (entry) => { delete entry.projectScope; },
    (entry) => { entry.task.payload.repo = "example/other"; },
  ]) {
    const state = JSON.parse(saved);
    mutate(state.tasks[0]);
    await writeFile(filename, JSON.stringify(state));
    await assert.rejects(open().snapshot(), { code: "STORE_INVALID" });
  }
});
