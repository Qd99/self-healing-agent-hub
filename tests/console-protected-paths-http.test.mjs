import test from "node:test";
import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createV20Hub } from "./helpers/v20-hub.mjs";
import { createApiClient } from "../apps/console/public/api-client.js";
import { createOps99Controller } from "../apps/console/public/ops99-controller.js";
import { renderEngines99 } from "../apps/console/public/ops99-views.js";

test("prototype protected paths approve exact real HTTP change; stale version, denied confirm and foreign project preserve disk", async t => {
  const hub = await createV20Hub(t, { integrationsConfig: {}, integrationsEnv: {} });
  const { cookie, body } = await hub.login();
  const calls = [], persisted = [];
  const client = createApiClient({ fetch: async (path, init) => {
    const response = await fetch(hub.base + path, { ...init, headers: { ...init.headers, Cookie: cookie, Origin: hub.base } });
    if (init.method !== "GET") calls.push({ path, body: JSON.parse(init.body), status: response.status, response: await response.clone().json(),
      csrf: init.headers["X-Heal-CSRF"] === body.snapshot.csrfToken, noBearer: !init.headers.Authorization });
    return response;
  } });
  client.setSnapshot(body.snapshot);
  const original = JSON.parse(await readFile(join(hub.rootDir, "configs/healing-config.example.json"), "utf8"));
  const change = async (paths, project = original.project) => {
    await writeFile(join(hub.rootDir, "configs/healing-config.json"), JSON.stringify({ ...original, project, safety: { ...original.safety, protectedPaths: paths } }));
  };
  await change(["<infra>/"]);
  const state = { mode: "live", view: "engines", snapshot: await client.getSnapshot(), pendingAction: "" };
  let confirmed = false, pending;
  const oldWindow = Object.getOwnPropertyDescriptor(globalThis, "window");
  Object.defineProperty(globalThis, "window", { configurable: true, value: { confirm: () => confirmed } });
  t.after(() => oldWindow ? Object.defineProperty(globalThis, "window", oldWindow) : delete globalThis.window);
  t.mock.method(globalThis, "FormData", function (form) { return new Map(Object.entries(form.values)); });
  const runMutation = (key, request, handlers) => {
    state.pendingAction = key;
    pending = (async () => {
      try {
        const result = await request();
        if (handlers.isCurrent()) { state.snapshot = result.snapshot; handlers.onSuccess?.(result); }
      } catch (error) { if (handlers.isCurrent()) handlers.onError?.(error); }
      finally { state.pendingAction = ""; }
    })();
    return pending;
  };
  const controller = createOps99Controller({ state, api: client, render() {}, toast() {}, runMutation });
  const form = () => ({ id: "ops99-protected-paths-form", isConnected: true,
    dataset: { project: state.snapshot.project.id, repo: state.snapshot.project.repo, branch: state.snapshot.project.defaultBranch,
      changeId: state.snapshot.protectedPathChange.changeId, session: state.ops99.protectedPathsToken },
    values: { reason: "隔离核对，不应写进后端 schema", confirm: "on" } });
  const submit = async input => {
    pending = undefined; controller.handleSubmit({ target: input, preventDefault() {} });
    await pending;
  };
  const capture = async label => {
    const stored = JSON.parse(await readFile(join(hub.rootDir, "data/console-state.json"), "utf8"));
    persisted.push({ label, policies: stored.pathPolicies });
    return stored.pathPolicies;
  };
  await submit(form()); assert.equal(calls.length, 0);
  confirmed = true;
  const stale = form();
  await change(["next/"]);
  const before = await capture("before-stale");
  await submit(stale);
  assert.equal(calls.at(-1).status, 409); assert.deepEqual(await capture("stale-unchanged"), before);
  state.snapshot = await client.getSnapshot();
  const current = form();
  await submit(current);
  assert.equal(calls.at(-1).status, 200);
  assert.deepEqual(calls.at(-1).body, { changeId: current.dataset.changeId });
  assert.equal(state.snapshot.protectedPathChange, undefined);
  assert.ok(state.snapshot.safety.protectedPaths.includes("next/"));
  assert.ok(state.snapshot.safety.protectedPaths.includes(".git"));
  assert.equal(state.snapshot.capabilities.approveProtectedPaths, undefined);
  const saved = await capture("approved");
  assert.deepEqual(saved[0].protectedPaths, ["next/"]); assert.equal(saved[0].revision, 1);
  assert.doesNotMatch(renderEngines99(state, () => ""), /ops99-protected-paths-form/);
  await change(["third/"]); state.snapshot = await client.getSnapshot();
  const foreign = form();
  await change(["third/"], { ...original.project, id: "other-project" });
  await submit(foreign);
  assert.equal(calls.at(-1).status, 409);
  assert.deepEqual(await capture("changed-project-unchanged"), saved);
  assert.ok(calls.every(call => call.csrf && call.noBearer));
  if (process.env.PROTECTED_PATHS_PROOF_FILE) await writeFile(process.env.PROTECTED_PATHS_PROOF_FILE, JSON.stringify({
    scope: "real loopback HTTP and isolated temporary pathPolicies; no external services; local reason never sent", calls, persisted,
  }, null, 2));
});
