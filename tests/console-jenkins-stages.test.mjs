import test from "node:test";
import assert from "node:assert/strict";
import { setImmediate as flush } from "node:timers/promises";
import { createJenkinsWorkspaceController } from "../apps/console/public/jenkins-workspace-controller.js";
import { renderJenkinsBuildWorkspace } from "../apps/console/public/jenkins-workspace-views.js";

const fingerprint = "a".repeat(64);
const observed = { projectId: "p", sourceFingerprint: fingerprint, state: "observed", jobName: "app/main", buildNumber: 7, result: "FAILURE", stages: [{ name: "Latest reader stage", status: "FAILED", durationMs: 100 }] };
function setup(overrides = {}) {
  const state = { mode: "live", view: "jenkins", snapshot: { project: { id: "p", repo: "org/p", defaultBranch: "main" }, csrfToken: "session",
    integrations: { jenkins: { configured: true, sourceFingerprint: fingerprint, sourceId: "ci", jobName: "app/main" } } } };
  const reads = [], auth = [];
  const binding = () => ({ projectId: state.snapshot.project.id, sourceFingerprint: state.snapshot.integrations.jenkins.sourceFingerprint });
  const controller = createJenkinsWorkspaceController({ state, render() {}, requireAuthentication: error => { auth.push(error); state.authRequired = true; }, api: {
    getJenkinsJobs: async () => ({ ...binding(), state: "ready", items: [] }),
    getJenkinsBuilds: async () => ({ ...binding(), state: "no-data", jobName: "app/main", items: [] }),
    getJenkinsRuntime: async view => ({ ...binding(), view, state: "ready" }),
    async readJenkinsStages(options) { reads.push(options); return structuredClone(observed); }, ...overrides,
  } });
  const click = action => controller.handleClick({ preventDefault() {} }, { dataset: { action } });
  return { state, controller, reads, auth, click };
}

test("latest stage reader is explicitly reachable and separate from selected build evidence", async () => {
  const f = setup(); f.controller.sync(); await flush();
  assert.equal(f.reads.length, 0, "summary reads only on demand");
  assert.match(renderJenkinsBuildWorkspace(f.state), /jenkins-latest-stages-toggle/);
  f.click("jenkins-latest-stages-toggle"); await flush();
  assert.equal(f.reads.length, 1); assert.ok(f.reads[0].signal instanceof AbortSignal);
  const html = renderJenkinsBuildWorkspace(f.state);
  assert.match(html, /配置流水线阶段摘要/); assert.match(html, /Latest reader stage/);
  assert.match(html, /最近已完成构建/); assert.match(html, /#7/);
  assert.match(html, /不代表当前选中构建/);
});

test("stage disclosure retains the selected build stages and real log controls", async () => {
  const f = setup(); f.controller.sync(); await flush();
  const work = f.state.jenkinsWorkspace;
  work.builds = { state: "ready", jobName: "app/main", items: [{ number: 9, timestampMs: 100, building: false, result: "SUCCESS", durationMs: 100, stages: [{ id: "s9", name: "Selected build stage", status: "SUCCESS", durationMs: 100 }] }] };
  work.selection = { buildNumber: 9, timestampMs: 100, stageId: "s9" };
  work.detail = { state: "ready", part: "logs", data: { text: "selected real log" }, stageFinished: true };
  f.click("jenkins-latest-stages-toggle"); await flush();
  const html = renderJenkinsBuildWorkspace(f.state);
  for (const text of ["Selected build stage", "selected real log", "Latest reader stage", "jenkins-select-stage", "jenkins-detail-tab"]) assert.ok(html.includes(text), text);
});

for (const status of ["unconfigured", "configuration-mismatch", "no-build"]) test("latest stage state remains explicit: " + status, async () => {
  const f = setup({ readJenkinsStages: async () => ({ ...observed, state: status }) }); f.controller.sync(); await flush();
  f.click("jenkins-latest-stages-toggle"); await flush();
  assert.match(renderJenkinsBuildWorkspace(f.state), new RegExp('data-state="' + status + '"'));
  assert.doesNotMatch(renderJenkinsBuildWorkspace(f.state), /Latest reader stage/);
});

test("stage refresh failure clears earlier results and can be retried", async () => {
  let failed = false; const f = setup({ readJenkinsStages: async () => { if (failed) throw Error("upstream unavailable"); return observed; } });
  f.controller.sync(); await flush(); f.click("jenkins-latest-stages-toggle"); await flush();
  failed = true; f.click("jenkins-latest-stages-refresh"); await flush();
  assert.match(renderJenkinsBuildWorkspace(f.state), /data-state="upstream-error"/);
  assert.doesNotMatch(renderJenkinsBuildWorkspace(f.state), /Latest reader stage/);
  failed = false; f.click("jenkins-latest-stages-refresh"); await flush(); assert.equal(f.state.jenkinsWorkspace.latestStages.state, "observed");
});

test("mismatched project, source or configured Job cannot become current reader evidence", async () => {
  for (const change of [{ projectId: "other" }, { sourceFingerprint: "b".repeat(64) }, { jobName: "other/job" }]) {
    const f = setup({ readJenkinsStages: async () => ({ ...observed, ...change }) }); f.controller.sync(); await flush();
    f.click("jenkins-latest-stages-toggle"); await flush();
    assert.equal(f.state.jenkinsWorkspace.latestStages.state, "source-changed");
    assert.doesNotMatch(renderJenkinsBuildWorkspace(f.state), /Latest reader stage/);
  }
});

test("close cancels the pending stage read and ignores its late response", async () => {
  let resolve, signal; const f = setup({ readJenkinsStages: options => { signal = options.signal; return new Promise(done => { resolve = done; }); } });
  f.controller.sync(); await flush(); f.click("jenkins-latest-stages-toggle");
  f.click("jenkins-latest-stages-toggle"); assert.equal(signal.aborted, true); resolve(observed); await flush();
  assert.equal(f.state.jenkinsWorkspace.latestStagesOpen, false); assert.equal(f.state.jenkinsWorkspace.latestStages, null);
});

test("project or session switch isolates a late stage response", async () => {
  for (const boundary of ["project", "session"]) {
    let resolve; const f = setup({ readJenkinsStages: () => new Promise(done => { resolve = done; }) });
    f.controller.sync(); await flush(); f.click("jenkins-latest-stages-toggle");
    if (boundary === "project") f.state.snapshot.project.id = "other"; else f.state.snapshot.csrfToken = "next";
    f.controller.sync(); await flush(); resolve(observed); await flush();
    assert.equal(f.state.jenkinsWorkspace.latestStages, null); assert.equal(f.state.jenkinsWorkspace.latestStagesOpen, false);
  }
});

test("stage 401 invalidates workspace while demo and auth-required never read", async () => {
  const f = setup({ readJenkinsStages: async () => { throw Object.assign(Error("expired"), { status: 401 }); } });
  f.controller.sync(); await flush(); f.click("jenkins-latest-stages-toggle"); await flush();
  assert.equal(f.auth.length, 1); assert.equal(f.state.jenkinsWorkspace, null);
  for (const blocked of ["demo", "auth"]) {
    const s = setup(); if (blocked === "demo") s.state.mode = "demo"; else s.state.authRequired = true;
    s.controller.sync(); s.click("jenkins-latest-stages-toggle"); await flush(); assert.equal(s.reads.length, 0);
  }
});
