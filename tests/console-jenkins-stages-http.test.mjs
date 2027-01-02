import test from "node:test";
import assert from "node:assert/strict";
import { setImmediate as flush } from "node:timers/promises";
import { createApiClient } from "../apps/console/public/api-client.js";
import { createJenkinsWorkspaceController } from "../apps/console/public/jenkins-workspace-controller.js";
import { renderJenkinsBuildWorkspace } from "../apps/console/public/jenkins-workspace-views.js";
import { createV20Hub } from "./helpers/v20-hub.mjs";

test("G06 real manager HTTP stage reader reaches Jenkins UI without mutation or selected-build substitutions", async t => {
  const upstream = [], requests = [];
  const jenkins = { enabled: true, sourceId: "ci", generation: "1", baseUrl: "https://ci.example/", jobSegments: ["fixed", "main"], repo: "owner/repo-name", branch: "main", scmBranch: "origin/main", scmRemoteUrls: ["https://git.example/owner/repo-name.git"] };
  const hub = await createV20Hub(t, { integrationsConfig: { jenkins }, integrationsFetch: async (url, init) => {
    upstream.push([url, init.method]); return Response.json(url.endsWith("/wfapi/describe") ? { id: "7", stages: [{ name: "Real isolated stage", status: "SUCCESS", durationMillis: 200 }] } : { lastCompletedBuild: { number: 7, building: false, result: "SUCCESS" } });
  } });
  const { cookie, body } = await hub.login();
  const client = createApiClient({ fetch: (path, init) => { requests.push([path, init.method]); return fetch(hub.base + path, { ...init, headers: { ...init.headers, Cookie: cookie, Origin: hub.base } }); } });
  client.setSnapshot(body.snapshot);
  const state = { mode: "live", view: "jenkins", snapshot: body.snapshot };
  const binding = { projectId: body.snapshot.project.id, sourceFingerprint: body.snapshot.integrations.jenkins.sourceFingerprint };
  let settled;
  const done = new Promise(resolve => { settled = resolve; });
  const controller = createJenkinsWorkspaceController({ state, render() {
    if (state.jenkinsWorkspace?.latestStages?.state === "observed") settled();
  }, requireAuthentication() { assert.fail("isolated manager must be authenticated"); }, api: {
    getJenkinsJobs: async () => ({ ...binding, state: "ready", items: [] }),
    getJenkinsBuilds: async () => ({ ...binding, state: "no-data", items: [] }),
    getJenkinsRuntime: async view => ({ ...binding, state: "ready", view }),
    readJenkinsStages: options => client.readJenkinsStages(options),
  } });
  controller.sync(); await flush();
  controller.handleClick({ preventDefault() {} }, { dataset: { action: "jenkins-latest-stages-toggle" } });
  let timer;
  try { await Promise.race([done, new Promise((_, reject) => { timer = setTimeout(() => reject(Error("stage HTTP check timed out")), 2000); })]); } finally { clearTimeout(timer); }
  assert.match(renderJenkinsBuildWorkspace(state), /Real isolated stage/);
  assert.ok(renderJenkinsBuildWorkspace(state).includes("fixed/main"));
  assert.deepEqual(requests, [["/api/healing/workbench/jenkins-stages", "GET"]]);
  assert.equal(upstream.length, 2); assert.ok(upstream.every(([, method]) => method === "GET"));
  const after = await (await hub.request("/api/healing/snapshot", { headers: { Cookie: cookie } })).json();
  assert.equal(after.revision, body.snapshot.revision); assert.deepEqual(after.tasks, body.snapshot.tasks); assert.deepEqual(after.activity, body.snapshot.activity);
  controller.reset();
});
