import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { createApiClient } from "../apps/console/public/api-client.js";
import { createRnd98Controller } from "../apps/console/public/rnd98-controller.js";
import { renderTrace98 } from "../apps/console/public/rnd98-views.js";
import { createHubClient } from "../apps/healing-worker/src/hub-client.mjs";
import { createV20Hub } from "./helpers/v20-hub.mjs";

test("real HTTP Trace UI records the quality task, persists monitoring and rejects conflicting merge", async t => {
  t.mock.method(globalThis, "FormData", function(form) { return new Map(Object.entries(form.fields || {})); });
  const hub = await createV20Hub(t, { integrationsEnv: { HUB_ADVANCED_ENABLED: "1",
    HUB_TRACE_QUALITY_JSON: JSON.stringify({ windowMs: 1000, minRuns: 2, failureCount: 2 }) } });
  const { cookie, csrf, body } = await hub.login();
  const worker = createHubClient({ hub: { url: hub.base, token: hub.workerToken } });
  const headers = { Cookie: cookie, Origin: hub.base, "X-Heal-CSRF": csrf };
  for (let i = 0; i < 2; i++) {
    const created = await hub.request("/api/healing/trigger", { method: "POST", headers, body: { title: "隔离失败样本 " + i, type: "lint-error", priority: "high" } });
    assert.equal(created.status, 201); const { taskId } = await created.json();
    const claimed = await worker.claim({ workerId: "isolated-quality", engineId: "fast" });
    assert.equal(claimed.task.task.id, taskId);
    await worker.complete(taskId, { workerId: "isolated-quality", leaseId: claimed.lease.id,
      result: { success: false, action: "failed", logs: [] },
      qualityTrace: { version: 1, model: null, usage: null, truncated: false, steps: [{ stage: "checkout", state: "start" }, { stage: "checkout", state: "error" }] } });
  }
  const requests = [], notices = [];
  const api = createApiClient({ fetch: (path, init) => { requests.push([init.method, path]); return fetch(hub.base + path, { ...init, headers: { ...init.headers, Cookie: cookie, Origin: hub.base } }); } });
  api.setSnapshot(body.snapshot);
  const state = { mode: "live", view: "trace", snapshot: body.snapshot, pendingAction: "" };
  let pending;
  const controller = createRnd98Controller({ state, api, render() {}, toast: (message, tone) => notices.push([message, tone]), runMutation(key, request, options) {
    pending = (async () => { try { options.onSuccess?.(await request()); } catch (error) { options.onError?.(error); } })(); return pending;
  } });
  await controller.sync(); const [task] = state.rnd98.quality.tasks; assert.ok(task?.id);
  controller.handleClick(null, { dataset: { action: "rnd98-merge-open", id: task.id } });
  const commitSha = "c".repeat(40);
  controller.handleSubmit({ preventDefault() {}, target: { id: "rnd98-merge-form", dataset: { context: state.rnd98.mergeIntent.token }, checkValidity: () => true,
    fields: { qualityTaskId: task.id, commitSha, confirm: "on" } } });
  await pending;
  assert.equal(state.rnd98.mergeReceipt.task.id, task.id);
  assert.equal(state.rnd98.mergeReceipt.task.status, "monitoring");
  assert.match(renderTrace98(state), /监测中 · 业务待验/);
  const persisted = JSON.parse(await readFile(join(hub.rootDir, "data/trace-quality/console-state.json"), "utf8"));
  assert.equal(persisted.tasks[0].merge.commitSha, commitSha); assert.equal(persisted.tasks[0].status, "monitoring");
  assert.ok(persisted.activity.some(event => event.action === "merged" && event.taskId === task.id));
  const mergeBody = { projectId: body.snapshot.project.id, repo: body.snapshot.project.repo, id: task.id, commitSha };
  const before = await api.readAdvanced("trace-quality");
  await assert.rejects(api.writeAdvanced("trace-quality/merged", { ...mergeBody, commitSha: "d".repeat(40) }), error => error.status === 409 && error.code === "TRACE_MERGE_CONFLICT");
  await assert.rejects(api.writeAdvanced("trace-quality/merged", { ...mergeBody, projectId: "other" }), error => error.status === 403);
  assert.deepEqual(await api.readAdvanced("trace-quality"), before);
  assert.equal(notices.filter(([, tone]) => tone === "success").length, 1);
  assert.equal(requests.filter(([method, path]) => method === "POST" && path.endsWith("/trace-quality/merged")).length, 3);
});
