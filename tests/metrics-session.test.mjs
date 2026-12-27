import assert from "node:assert/strict";
import test from "node:test";
import { createApiClient } from "../apps/console/public/api-client.js";
import { createWorkbenchController } from "../apps/console/public/workbench-controller.js";
import { workbenchScope } from "../apps/console/public/workbench-model.js";
import { renderWorkbenchPage } from "../apps/console/public/workbench-views.js";

const end = Date.parse("2026-12-25T01:00:00Z");
const series = (value) => Response.json({
  namespace: "api", metric: "cpu", range: "1h", unit: "cores",
  start: end - 3600000, end, points: [[end, value]],
});
const expired = () => Response.json({ error: { message: "Expired" } }, { status: 401 });

function panel() {
  const state = {
    mode: "live", view: "metrics",
    snapshot: {
      csrfToken: "fixture-session-one",
      project: { id: "a", repo: "team/app" },
      monitoring: { namespaces: ["api"] },
    },
  };
  const reads = [];
  const api = createApiClient({
    fetch: (path, { signal }) => new Promise((resolve) => {
      reads.push({ path, signal, resolve });
    }),
  });
  const controller = createWorkbenchController({
    state, api, render() {}, now: () => end,
    requireAuthentication() { state.authRequired = true; },
  });
  return { state, reads, sync: controller.sync, html: () => renderWorkbenchPage(state) };
}

for (const [name, change] of [
  ["session", { csrfToken: "fixture-session-two" }],
  ["project", { project: { id: "b", repo: "team/app" } }],
]) {
  for (const status of [200, 401]) {
    test(`metrics ignores late ${status} after a ${name} switch during polling`, async () => {
      const { state, reads, sync, html } = panel();
      const old = sync();
      state.snapshot = { ...state.snapshot, ...change };
      const current = sync();
      reads[0].resolve(status === 200 ? series(2.375) : expired());
      await old;
      assert.ok(!state.authRequired);
      assert.ok(!html().includes("2.375"));
      assert.ok(reads[0].signal.aborted);
      assert.equal(reads.length, 2);
      assert.ok(state.workbench.loading);
      reads[1].resolve(series(8.125));
      await current;
      assert.ok(html().includes("8.125"));
    });
  }
}

test("metrics hides cached samples before sync and refreshes immediately on session replacement", async () => {
  const { state, reads, sync, html } = panel();
  const first = sync();
  reads[0].resolve(series(2.375));
  await first;
  assert.ok(html().includes("2.375"));
  state.snapshot = { ...state.snapshot, csrfToken: "fixture-session-two" };
  assert.ok(!html().includes("2.375"));
  const next = sync();
  assert.equal(reads.length, 2);
  reads[1].resolve(series(8.125));
  await next;
  assert.ok(html().includes("8.125"));
});

test("same-session snapshots keep active reads and cache, manual refresh and current 401 still work", async () => {
  const { state, reads, sync, html } = panel();
  const first = sync();
  state.snapshot = structuredClone(state.snapshot);
  await sync();
  assert.equal(reads.length, 1);
  assert.ok(!reads[0].signal.aborted);
  reads[0].resolve(series(2.375));
  await first;
  await sync();
  assert.equal(reads.length, 1);
  const refresh = sync(true);
  reads[1].resolve(series(8.125));
  await refresh;
  assert.ok(html().includes("8.125"));
  const denied = sync(true);
  reads[2].resolve(expired());
  await denied;
  assert.ok(state.authRequired);
  assert.ok(!html().includes("8.125"));
});

test("session markers stay out of scope keys, workbench data, markup, request URLs and logs", async (t) => {
  const { state, reads, sync, html } = panel();
  const logs = [];
  for (const method of ["log", "debug", "info", "warn", "error"]) {
    t.mock.method(console, method, (...args) => logs.push(args));
  }
  for (const token of ["fixture-session-one", "fixture-session-two"]) {
    state.snapshot = { ...state.snapshot, csrfToken: token };
    const pending = sync(true);
    reads.at(-1).resolve(series(8.125));
    await pending;
    const output = JSON.stringify([workbenchScope(state), state.workbench, html(), reads, logs]);
    assert.ok(!output.includes("fixture-session-"));
  }
});
