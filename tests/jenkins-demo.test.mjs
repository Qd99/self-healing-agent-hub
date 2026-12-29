import assert from "node:assert/strict";
import test from "node:test";
import { createJenkinsWorkspaceController } from "../apps/console/public/jenkins-workspace-controller.js";
import { jenkinsTabs } from "../apps/console/public/jenkins-workspace-model.js";
import { renderJenkinsBuildWorkspace } from "../apps/console/public/jenkins-workspace-views.js";
import { renderJenkinsWorkspace } from "../apps/console/public/jenkins-workspace.js";

const source = { configured: true, jobName: "offline/project", sourceFingerprint: "a".repeat(64) };
const snapshot = { project: { id: "local" }, integrations: { jenkins: source }, capabilities: { importCi: true } };
const tabButton = (tab) => ({ dataset: { action: "jenkins-workspace-tab", tab } });

function checkDemo(html, tab) {
  const active = html.match(/<button[^>]*role="tab"[^>]*aria-selected="true"[^>]*>/g);
  assert.equal(active?.length, 1);
  assert.ok(active[0].includes(`data-tab="${tab}"`));
  assert.match(active[0], /aria-controls="jenkins-workspace-panel"/);
  const panel = html.match(/<div id="jenkins-workspace-panel".*?<\/div>/s)[0];
  assert.ok(panel.includes(`aria-labelledby="jenkins-workspace-${tab}"`));
  assert.match(panel, /aria-busy="false"/);
  assert.ok(panel.includes(jenkinsTabs[tab]));
  assert.match(panel, /未接入/);
  assert.doesNotMatch(html, /正在读取|读取中|个构建|队列为空|offline\/project|<table|href=/);
}

test("demo tabs switch locally and never turn missing evidence into loading or zero builds", () => {
  const state = { view: "jenkins", mode: "demo", snapshot };
  const calls = [];
  const api = new Proxy({}, { get: (_, key) => () => calls.push(key) });
  let html;
  const render = () => { html = renderJenkinsBuildWorkspace(state); };
  const controller = createJenkinsWorkspaceController({ state, api, render });
  controller.sync();
  render();
  checkDemo(html, "overview");
  for (const tab of ["history", "queue", "nodes", "overview"]) {
    assert.equal(controller.handleClick({}, tabButton(tab)), true);
    checkDemo(html, tab);
    controller.sync(true);
    checkDemo(renderJenkinsBuildWorkspace(state), tab);
  }
  controller.handleClick({}, tabButton("constructor"));
  controller.handleClick({}, { ...tabButton("nodes"), disabled: true });
  checkDemo(renderJenkinsBuildWorkspace(state), "overview");
  assert.equal(controller.handleClick({}, { dataset: { action: "ci-import-open" } }), true);
  assert.match(renderJenkinsWorkspace(state), /<button[^>]*data-action="ci-import-open"[^>]*disabled/);
  assert.deepEqual(calls, []);
});

test("live disconnect cancels reads, demo stays local, and reconnect retains error and recovery states", async () => {
  const state = { view: "jenkins", mode: "live", snapshot };
  const feed = { projectId: snapshot.project.id, ...source, state: "no-data", items: [] };
  const reads = [];
  const api = {
    getJenkinsJobs: async () => feed,
    getJenkinsRuntime: async (view) => ({ ...feed, view }),
    getJenkinsBuilds({ signal }) {
      const read = Promise.withResolvers();
      reads.push({ ...read, signal });
      return read.promise;
    },
  };
  const controller = createJenkinsWorkspaceController({ state, api, render() {} });
  const html = () => renderJenkinsBuildWorkspace(state);
  const settle = () => new Promise((resolve) => setImmediate(resolve));
  controller.sync();
  assert.match(html(), /正在读取构建记录/);
  state.snapshot = null;
  controller.sync();
  assert.equal(reads[0].signal.aborted, true);
  assert.equal(controller.handleClick({}, tabButton("queue")), false);
  assert.doesNotMatch(html(), /演示模式/);
  state.mode = "demo";
  controller.sync();
  controller.handleClick({}, tabButton("nodes"));
  reads[0].resolve(feed);
  await settle();
  checkDemo(html(), "nodes");
  assert.equal(reads.length, 1);
  Object.assign(state, { mode: "live", snapshot });
  controller.sync();
  reads[1].reject({ status: 503 });
  await settle();
  assert.match(html(), /读取构建记录失败/);
  assert.doesNotMatch(html(), /演示模式/);
  controller.sync(true);
  reads[2].resolve(feed);
  await settle();
  assert.match(html(), /当前 Job 没有构建记录/);
});
