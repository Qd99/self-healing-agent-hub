import assert from "node:assert/strict";
import test from "node:test";
import { createJenkinsWorkspaceController } from "../apps/console/public/jenkins-workspace-controller.js";
import { renderJenkinsWorkspace } from "../apps/console/public/jenkins-workspace.js";

const home = { jobName: "team/main", sourceFingerprint: "a".repeat(64) };
const other = { jobName: "研发/" + "very-long-name-".repeat(8) + "Beta & 发布/main", sourceFingerprint: "b".repeat(64) };
const third = { jobName: "team/feat%2Ffix", sourceFingerprint: "c".repeat(64) };
const projectId = "demo";
const catalog = { projectId, sourceFingerprint: home.sourceFingerprint, state: "partial", items: [other, third] };
const settle = () => new Promise((resolve) => setImmediate(resolve));
const feed = (job, name) => ({
  projectId, ...job, state: "ready",
  items: [42, 41].map((number) => ({
    number, timestampMs: number * 100, result: "FAILURE",
    stages: [{ id: "7", name, status: "FAILED" }],
  })),
});
const runtime = (job, view, data) => ({ projectId, sourceFingerprint: job.sourceFingerprint, view, ...data });
const summary = { queue: { state: "ready", count: 9 }, nodes: { state: "ready", busy: 3, total: 4 } };
const evidence = (req, data) => ({
  projectId, sourceFingerprint: req.source, buildNumber: req.number,
  timestampMs: req.timestampMs, stageId: req.stageId ?? null, part: req.part, state: "ready", ...data,
});
function harness() {
  const state = {
    view: "jenkins", mode: "live",
    snapshot: {
      project: { id: projectId }, capabilities: { importCi: true },
      integrations: { jenkins: { ...home, configured: true, branch: "configured-branch" } },
    },
  };
  const calls = [];
  function request(type, options) {
    const { promise, resolve, reject } = Promise.withResolvers();
    calls.push({ type, ...options, resolve, reject });
    return promise;
  }
  const api = {
    getJenkinsJobs: (options) => request("jobs", options),
    getJenkinsBuilds: (options) => request("builds", options),
    getJenkinsBuildDetail: (query, options) => request(query.part, { ...query, ...options }),
    getJenkinsRuntime: (view, options) => request(view, options),
  };
  const controller = createJenkinsWorkspaceController({
    state, api, render() {}, requireAuthentication() { state.authRequired = true; },
  });
  const click = (action, attrs) => controller.handleClick({}, { dataset: { action, ...attrs } });
  const last = (type) => {
    const call = calls.findLast((item) => item.type === type);
    assert.ok(call, "missing GET " + type);
    return call;
  };
  controller.sync();
  return {
    state, controller, calls, last, click,
    tab: (tab) => click("jenkins-workspace-tab", { tab }),
    change: (value) => controller.handleChange({ target: { id: "jenkins-build-job", value } }),
    search: (value) => controller.handleInput({ target: { id: "jenkins-job-search", value } }),
    html: () => renderJenkinsWorkspace(state),
    async list(value = catalog) { last("jobs").resolve(value); await settle(); },
  };
}
const importButton = (html) => html.match(/<button[^>]*data-action="ci-import-open"[^>]*>/)?.[0];

test("polling cannot replace a picker mid-gesture, but auth and source changes invalidate it", async () => {
  for (const [type, id, end] of [
    ["pointerdown", "jenkins-choice", "click"],
    ["pointerdown", "jenkins-build-job", "change"],
    ["compositionstart", "jenkins-job-search", "compositionend"],
  ]) {
    const h = harness();
    await h.list();
    const picker = { isConnected: true };
    const target = { id, closest: () => picker };
    h.controller.holdPicker({ type, target });
    h.controller.sync();
    assert.equal(h.controller.deferRender(), true);
    h.controller.finishPicker({ type: end, target });
    assert.equal(h.controller.deferRender(), false);
    h.controller.holdPicker({ type, target });
    h.state.snapshot.csrfToken = "different-session";
    assert.equal(h.controller.deferRender(), false);
    h.controller.sync();
    h.controller.holdPicker({ type, target });
    h.state.authRequired = true;
    assert.equal(h.controller.deferRender(), false);
  }
});
const picker = (html) => html.match(/<select[^>]*id="jenkins-build-job"[^>]*>[\s\S]*?<\/select>/)?.[0] ?? "";

test("partial catalog keeps default, searches complete paths, and accepts only listed jobs", async () => {
  const h = harness();
  assert.ok(h.html().includes("正在读取流水线"));
  assert.equal(h.last("builds").job, undefined);
  await h.list();
  assert.ok(h.html().includes("流水线列表不完整"));
  assert.match(picker(h.html()), /value="team\/main" selected/);
  assert.ok(picker(h.html()).includes("Beta &amp; 发布/main"));
  const count = h.calls.length;
  h.search("bETA");
  assert.ok(!picker(h.html()).includes(third.jobName));
  assert.ok(picker(h.html()).includes("Beta &amp; 发布"));
  h.search("missing");
  assert.ok(h.html().includes("没有匹配的流水线"));
  h.search("");
  h.change("not-listed");
  h.change(home.jobName);
  assert.equal(h.calls.length, count);
  assert.doesNotMatch(importButton(h.html()), /disabled/);
  assert.equal(h.click("ci-import-open"), false);
  assert.equal(h.change(other.jobName), true);
  assert.match(picker(h.html()), /发布\/main" selected/);
  assert.match(importButton(h.html()), /disabled/);
  assert.equal(h.click("ci-import-open"), true);
  assert.ok(h.html().includes("只读"));
  h.change(home.jobName);
  assert.doesNotMatch(importButton(h.html()), /disabled/);
  h.state.snapshot.capabilities.importCi = false;
  assert.match(importButton(h.html()), /disabled/);
  assert.equal(h.click("ci-import-open"), true);
});

test("switch clears old results and filters, binds coincident build identities and emits escaped trace coordinates", async () => {
  const h = harness();
  await h.list();
  h.last("builds").resolve(feed(home, "before"));
  h.last("summary").resolve(runtime(home, "summary", summary));
  await settle();
  h.last("logs").resolve(evidence(h.last("logs"), { data: { text: "old-log" } }));
  await settle();
  assert.ok(h.html().includes("old-log"));
  const old = h.last("parameters");
  h.controller.handleInput({ target: { id: "jenkins-build-search", value: "41" } });
  const pending = h.last("logs");
  h.change(other.jobName);
  assert.ok(pending.signal.aborted);
  assert.ok(!/old-log|before|配置分支 configured-branch|队列 9|3 \/ 4|jenkins-open-trace/.test(h.html()));
  assert.ok(h.html().includes("读取构建记录中"));
  for (const key of ["builds", "summary"]) assert.equal(h.last(key).job, other.jobName);
  h.last("builds").resolve(feed(other, "after"));
  await settle();
  for (const key of ["parameters", "logs"]) {
    assert.equal(h.last(key).job, other.jobName);
    assert.equal(h.last(key).source, other.sourceFingerprint);
    assert.equal(h.last(key).number, 42);
  }
  h.last("logs").resolve(evidence(h.last("logs"), { data: { text: "new-log<safe>" } }));
  h.last("parameters").resolve(evidence(h.last("parameters"), { metadata: { jobName: other.jobName, branch: "new-branch" } }));
  old.resolve(evidence(old, { metadata: { jobName: home.jobName, branch: "old-branch" } }));
  pending.reject({ status: 401 });
  await settle();
  assert.ok(!h.state.authRequired);
  assert.ok(h.html().includes("new-log&lt;safe&gt;"));
  assert.ok(h.html().includes("new-branch") && !h.html().includes("old-branch"));
  assert.ok(h.html().includes('data-job="' + other.jobName.replace("&", "&amp;") + '" data-build="42"'));
  assert.equal(h.click("jenkins-open-trace"), false);
  h.tab("history");
  assert.ok(h.html().includes("after"));
  h.click("jenkins-history-cell", { number: "41", timestamp: "4100", stage: "7" });
  assert.ok(h.html().includes('data-build="41"'));
  assert.equal(h.last("logs").number, 41);
});

test("changing build cancels pending metadata even without changing job", async () => {
  const h = harness();
  await h.list();
  h.last("builds").resolve(feed(home, "compile"));
  await settle();
  const old = h.last("parameters");
  h.click("jenkins-select-build", { number: "41", timestamp: "4100" });
  assert.equal(old.signal.aborted, true);
  assert.equal(h.last("parameters").number, 41);
  old.resolve(evidence(old, { metadata: { jobName: home.jobName, branch: "wrong-branch" } }));
  await settle();
  assert.ok(!h.html().includes("wrong-branch"));
});

test("first load prioritizes stage logs within three reads while catalog and queue are slow", async () => {
  const h = harness();
  const jobs = h.last("jobs"), queue = h.last("summary");
  h.last("builds").resolve(feed(home, "compile"));
  await settle();
  const log = h.last("logs");
  assert.deepEqual(h.calls.slice(3).map((call) => call.type), ["logs"]);
  assert.ok(!jobs.signal.aborted && !queue.signal.aborted);
  queue.resolve(runtime(home, "summary", summary));
  await settle();
  const meta = h.last("parameters");
  assert.equal(meta.number, 42);
  log.resolve(evidence(log, { data: { text: "configured-log" } }));
  meta.resolve(evidence(meta, { metadata: home }));
  await h.list();
  assert.match(h.html(), /configured-log/);
  assert.match(h.html(), /队列 9/);
  assert.ok(picker(h.html()).includes(third.jobName));
});

const busy = { status: 429, code: "JENKINS_WORKSPACE_BUSY" };

test("A→B→C recovers busy builds and summary on normal sync without reviving superseded reads", async () => {
  const h = harness();
  await h.list();
  const first = h.last("builds");
  h.change(other.jobName);
  const middle = h.last("builds");
  h.last("summary").reject(busy);
  await settle();
  h.change(third.jobName);
  const count = h.calls.length;
  h.last("builds").reject(busy);
  h.last("summary").reject(busy);
  await settle();
  assert.equal(h.calls.length, count);
  first.resolve(feed(home, "late-stage"));
  middle.reject({ status: 401 });
  await settle();
  h.controller.sync();
  h.controller.sync();
  assert.deepEqual(h.calls.slice(count).map(({ type, job, source }) => [type, job, source]), [
    ["builds", third.jobName, third.sourceFingerprint],
    ["summary", third.jobName, third.sourceFingerprint],
  ]);
  h.last("builds").resolve({ ...feed(third, ""), state: "no-data", items: [] });
  h.last("summary").resolve(runtime(third, "summary", summary));
  await settle();
  assert.match(h.html(), /当前 Job 没有构建记录/);
  assert.match(h.html(), /队列 9/);
  assert.doesNotMatch(h.html(), /late-stage|读取构建记录失败/);
  assert.match(importButton(h.html()), /disabled/);
  assert.ok(!h.state.authRequired);
});

test("a busy read backs off automatically, stops on session change and never retries unrelated failures", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const h = harness();
  await h.list();
  h.change(third.jobName);
  const count = h.calls.length;
  h.last("builds").reject(busy);
  h.last("summary").reject({ status: 429, code: "RATE_LIMITED" });
  await settle();
  t.mock.timers.tick(999);
  assert.equal(h.calls.length, count);
  t.mock.timers.tick(1);
  await settle();
  assert.deepEqual(h.calls.slice(count).map(({ type }) => type), ["builds"]);
  h.last("builds").reject(busy);
  await settle();
  h.state.snapshot.csrfToken = "next-session";
  t.mock.timers.tick(10000);
  await settle();
  assert.equal(h.calls.length, count + 1);
});

test("busy reads cannot bypass a catalog refresh or outlive removal of the selected job", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const h = harness();
  await h.list();
  h.change(other.jobName);
  h.last("builds").reject(busy);
  h.last("summary").reject(busy);
  await settle();
  h.controller.sync(true);
  const count = h.calls.length;
  t.mock.timers.tick(1000);
  await settle();
  assert.equal(h.calls.length, count);
  await h.list({ ...catalog, state: "ready", items: [home, third] });
  h.controller.sync();
  t.mock.timers.tick(10000);
  await settle();
  assert.equal(h.calls.length, count);
  assert.match(h.html(), /当前流水线已不在可用列表中/);
  assert.match(importButton(h.html()), /disabled/);
});

test("history and snapshot changes cannot exhaust the last backoff before a reader is released", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const h = harness();
  await h.list();
  h.change(other.jobName);
  h.change(third.jobName);
  for (const delay of [1000, 2000, 400]) {
    h.last("builds").reject(busy);
    await settle();
    t.mock.timers.tick(delay);
    await settle();
  }
  const prior = h.last("builds");
  h.tab("history");
  h.controller.sync();
  assert.equal(h.last("builds"), prior);
  t.mock.timers.tick(3600);
  await settle();
  assert.notEqual(h.last("builds"), prior);
  h.last("builds").resolve(feed(third, "recovered"));
  await settle();
  assert.equal(h.state.jenkinsWorkspace.builds.state, "ready");
});

test("persistent workspace pressure is bounded and a mismatched status is terminal", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const h = harness();
  await h.list();
  const count = h.calls.length;
  h.last("summary").reject({ ...busy, status: 503 });
  for (const delay of [1000, 2000, 4000]) {
    const request = h.last("builds");
    request.reject(busy);
    await settle();
    t.mock.timers.tick(delay);
    await settle();
    assert.notEqual(h.last("builds"), request);
  }
  h.last("builds").reject(busy);
  await settle();
  t.mock.timers.tick(30000);
  h.controller.sync();
  await settle();
  assert.equal(h.calls.length, count + 3);
  assert.match(h.html(), /读取构建记录失败/);
});

test("a forbidden stage log leaves stages and report navigation available", async () => {
  const h = harness();
  await h.list();
  h.change(other.jobName);
  h.last("builds").resolve(feed(other, "Compile"));
  await settle();
  const log = h.last("logs");
  log.resolve(evidence(log, { state: "forbidden", data: null }));
  await settle();
  assert.match(h.html(), /无权查看.*原始日志.*阶段.*测试报告/);
  assert.match(h.html(), /Compile/);
  assert.doesNotMatch(h.html(), /jenkins-copy-log/);
  assert.match(importButton(h.html()), /disabled/);
  h.click("jenkins-detail-tab", { tab: "report" });
  const report = h.last("report");
  report.resolve(evidence(report, { data: { totalCount: 2, failCount: 1, skipCount: 0 } }));
  await settle();
  assert.match(h.html(), /构建级报告 · #42/);
});

test("queue and node switches discard late responses, including A→B→A and a stale 401", async () => {
  const h = harness();
  await h.list();
  const before = h.last("builds");
  h.tab("queue");
  const first = h.last("queue");
  h.change(other.jobName);
  assert.ok(before.signal.aborted && first.signal.aborted);
  assert.equal(h.last("queue").job, other.jobName);
  const queue = (id) => ({ queue: { state: "ready", count: 1, items: [{ id, kind: "waiting", enteredAtMs: null }] } });
  h.last("queue").resolve(runtime(other, "queue", queue(321)));
  first.resolve(runtime(home, "queue", queue(123)));
  before.resolve(feed(home, "late-stage"));
  await settle();
  assert.ok(h.html().includes("队列 #321") && !h.html().includes("#123"));
  assert.ok(picker(h.html()).includes(third.jobName));
  h.tab("nodes");
  const old = h.last("nodes");
  h.change(third.jobName);
  const middle = h.last("nodes");
  assert.equal(middle.job, third.jobName);
  h.change(other.jobName);
  assert.ok(old.signal.aborted && middle.signal.aborted);
  const nodes = (label) => ({ nodes: { state: "ready", items: [{ label, state: "online", slots: [{ state: "busy", buildNumber: 42 }] }] } });
  h.last("nodes").resolve(runtime(other, "nodes", nodes("new-node")));
  old.resolve(runtime(other, "nodes", nodes("late-node")));
  middle.reject({ status: 401 });
  await settle();
  assert.ok(h.html().includes("new-node") && h.html().includes("Build #42"));
  assert.ok(!/late-node|late-stage/.test(h.html()));
  h.tab("queue");
  assert.ok(!h.html().includes("#321"));
  h.tab("history");
  assert.equal(h.last("builds").job, other.jobName);
  assert.ok(!h.html().includes("late-stage"));
});

test("catalog, builds, logs and runtime reject wrong scopes and alias fingerprints", async () => {
  for (const patch of [{ projectId: "elsewhere" }, { sourceFingerprint: third.sourceFingerprint },
    { items: [{ ...other, sourceFingerprint: home.sourceFingerprint }] }]) {
    const h = harness();
    await h.list({ ...catalog, ...patch });
    const count = h.calls.length;
    h.change(other.jobName);
    assert.equal(h.calls.length, count);
    assert.ok(!picker(h.html()).includes("Beta"));
  }
  const h = harness();
  await h.list();
  h.change(other.jobName);
  h.last("builds").resolve({ ...feed(other, "wrong-stage"), jobName: home.jobName });
  h.last("summary").resolve(runtime(home, "summary", summary));
  await settle();
  assert.equal(h.state.jenkinsWorkspace.builds.state, "source-changed");
  assert.ok(!/wrong-stage|队列 9/.test(h.html()));
  h.change(third.jobName);
  h.last("builds").resolve(feed(third, "right-stage"));
  await settle();
  h.last("logs").resolve(evidence(h.last("logs"), { sourceFingerprint: home.sourceFingerprint, data: { text: "wrong-log" } }));
  await settle();
  assert.equal(h.state.jenkinsWorkspace.detail.state, "source-changed");
  assert.ok(!h.html().includes("wrong-log"));
});

test("a refreshed directory that drops the read-only job cannot restore cached data or enable imports", async () => {
  const h = harness();
  await h.list();
  h.change(other.jobName);
  h.last("builds").resolve(feed(other, "removed-stage"));
  await settle();
  assert.ok(h.html().includes("removed-stage"));
  const priorCatalog = h.last("jobs"), pendingMeta = h.last("parameters");
  h.controller.sync(true);
  assert.notEqual(h.last("jobs"), priorCatalog);
  assert.ok(pendingMeta.signal.aborted);
  await h.list({ ...catalog, state: "ready", items: [home, third] });
  h.last("builds").resolve(feed(other, "removed-stage"));
  await settle();
  h.controller.sync();
  assert.ok(!h.html().includes("removed-stage"));
  assert.match(importButton(h.html()), /disabled/);
  h.change(home.jobName);
  assert.doesNotMatch(importButton(h.html()), /disabled/);
});

test("history opens the selected stage log even after inspecting a build-level report", async () => {
  const h = harness();
  await h.list();
  h.change(third.jobName);
  h.last("builds").resolve(feed(third, "verify"));
  await settle();
  h.click("jenkins-detail-tab", { tab: "report" });
  const report = h.last("report");
  assert.equal(report.job, third.jobName);
  assert.equal(report.source, third.sourceFingerprint);
  assert.equal(report.stageId, undefined);
  h.tab("history");
  h.click("jenkins-history-cell", { number: "41", timestamp: "4100", stage: "7" });
  assert.equal(h.last("logs").number, 41);
  assert.equal(h.last("logs").job, third.jobName);
  assert.equal(report.signal.aborted, true);
});

test("a late catalog failure cannot sign out a new session or replace the new options", async () => {
  const h = harness();
  const initial = h.last("jobs");
  h.state.snapshot.csrfToken = "next-session";
  h.controller.sync();
  assert.ok(initial.signal.aborted);
  await h.list({ ...catalog, state: "ready", items: [home, third] });
  initial.reject({ status: 401 });
  await settle();
  assert.ok(!h.state.authRequired);
  assert.ok(picker(h.html()).includes(third.jobName));
  assert.ok(!picker(h.html()).includes("Beta"));
  h.controller.sync(true);
  await h.list({ ...catalog, state: "forbidden", items: [] });
  assert.ok(h.html().includes("无权列出流水线"));
  assert.ok(!picker(h.html()).includes(third.jobName));
  assert.ok(picker(h.html()).includes(home.jobName));
});

test("wrongly labelled builds and stale details cannot supply trace or import actions", async () => {
  const h = harness();
  await h.list();
  h.last("builds").resolve({ ...feed(home, "misbound"), jobName: null });
  await settle();
  assert.equal(h.state.jenkinsWorkspace.builds.state, "source-changed");
  assert.match(importButton(h.html()), /disabled/);
  assert.ok(!h.html().includes("misbound"));
  h.change(third.jobName);
  h.last("builds").resolve(feed(third, "original"));
  await settle();
  const late = h.last("logs");
  h.change(other.jobName);
  h.last("builds").resolve(feed(other, "current"));
  await settle();
  h.last("logs").resolve(evidence(h.last("logs"), { data: { text: "current-result" } }));
  await settle();
  late.resolve(evidence(late, { data: { text: "superseded-result" } }));
  await settle();
  assert.ok(h.html().includes("current-result") && !h.html().includes("superseded-result"));
  assert.ok(!h.html().includes('data-job="' + third.jobName + '"'));
  assert.match(importButton(h.html()), /disabled/);
});

test("refresh verifies the directory against the configured scope and then reads the same target", async () => {
  const h = harness();
  await h.list();
  h.change(other.jobName);
  h.last("builds").resolve(feed(other, "pipeline"));
  await settle();
  h.tab("nodes");
  h.last("nodes").resolve(runtime(other, "nodes", {
    nodes: { state: "partial", busy: null, total: null, items: [
      { label: "node-1", state: "offline", slots: [{ state: "unavailable" }] },
      { label: "node-2", state: "not-accepting", slots: [] },
    ] },
  }));
  await settle();
  assert.ok(["离线", "不可调度", "不接收任务", "总容量未知"].every((label) => h.html().includes(label)));
  const prior = h.last("nodes");
  h.controller.sync(true);
  assert.equal(h.last("jobs").job, undefined);
  await h.list();
  assert.notEqual(h.last("nodes"), prior);
  assert.equal(h.last("nodes").job, other.jobName);
  h.last("nodes").resolve(runtime(other, "nodes", { nodes: { state: "forbidden", items: [] } }));
  await settle();
  assert.ok(h.html().includes("节点与执行器读取权限不足"));
  assert.ok(!h.html().includes("node-1"));
  assert.match(importButton(h.html()), /disabled/);
});

test("neither a shared name nor a shared fingerprint alone authorizes imports", async () => {
  const h = harness();
  await h.list();
  h.change(other.jobName);
  for (const patch of [{ jobName: home.jobName }, { sourceFingerprint: home.sourceFingerprint }]) {
    h.state.jenkinsWorkspace.job = { ...other, ...patch };
    assert.match(importButton(h.html()), /disabled/);
    assert.equal(h.click("ci-import-open"), true);
  }
});

const longJobs = Array.from({ length: 10 }, (_, index) => ({
  jobName: "研发/" + "same-long-prefix-".repeat(7) + `Release-${index} & 发布/main`,
  sourceFingerprint: (index + 1).toString(16).padStart(64, "0"),
}));
const directory = { ...catalog, state: "ready", items: [home, ...longJobs] };
const choices = (html) => html.match(/<button[^>]*data-action="jenkins-pick-job"[^>]*>/g) ?? [];
const pick = (h, job) => h.click("jenkins-pick-job", { job: job.jobName, source: job.sourceFingerprint });

test("browse and filter ten full paths without changing Job, submit only a unique match", async () => {
  const h = harness();
  await h.list(directory);
  const count = h.calls.length;
  assert.equal(h.click("jenkins-browse-jobs"), true);
  assert.equal(choices(h.html()).length, 11);
  h.search("RELEASE-");
  assert.equal(choices(h.html()).length, 10);
  assert.equal(choices(h.html()).some((tag) => tag.includes('type="submit"')), false);
  h.search("release-9");
  h.controller.sync();
  assert.equal(h.calls.length, count);
  assert.match(h.html(), /Release-9 &amp; 发布\/main<\/span>/);
  assert.doesNotMatch(h.html(), /Release-8/);
  assert.match(h.html(), /<button type="submit"[^>]*data-action="jenkins-pick-job"/);
  assert.match(picker(h.html()), /Release-9/);
  pick(h, longJobs[8]);
  pick(h, { ...longJobs[9], sourceFingerprint: home.sourceFingerprint });
  assert.equal(h.calls.length, count);
  assert.equal(pick(h, longJobs[9]), true);
  assert.equal(h.last("builds").job, longJobs[9].jobName);
  assert.match(importButton(h.html()), /disabled/);
  assert.equal(choices(h.html()).length, 0);
  assert.match(picker(h.html()), /Release-9 &amp; 发布\/main" selected/);
  h.change(home.jobName);
  assert.equal(h.last("builds").job, undefined);
});

test("picker switch in history replaces identical build and stage coordinates, including during refresh", async () => {
  const h = harness();
  await h.list(directory);
  h.last("builds").resolve(feed(home, "old-stage"));
  await settle();
  const log = h.last("logs");
  h.tab("history");
  h.search("release-");
  pick(h, longJobs[4]);
  const next = h.last("builds");
  assert.equal(next.job, longJobs[4].jobName);
  assert.doesNotMatch(h.html(), /old-stage/);
  h.controller.sync(true);
  const count = h.calls.length;
  h.search("release-8");
  pick(h, longJobs[8]);
  assert.equal(h.calls.length, count);
  await h.list(directory);
  assert.equal(choices(h.html()).length, 1);
  assert.equal(h.last("builds").job, longJobs[4].jobName);
  h.last("builds").resolve(feed(longJobs[4], "current-stage"));
  log.resolve(evidence(log, { data: { text: "stale-log" } }));
  await settle();
  assert.match(h.html(), /构建阶段历史[\s\S]*current-stage/);
  h.click("jenkins-history-cell", { number: "42", timestamp: "4200", stage: "7" });
  const current = h.last("logs");
  assert.equal(current.job, longJobs[4].jobName);
  assert.equal(current.source, longJobs[4].sourceFingerprint);
  current.resolve(evidence(current, { data: { text: "current-log" } }));
  await settle();
  assert.match(h.html(), /current-log/);
  assert.doesNotMatch(h.html(), /old-stage|stale-log/);
});

test("failed directory preserves the query for retry and never trusts an expired result", async () => {
  const h = harness();
  await h.list(directory);
  h.change(longJobs[1].jobName);
  h.search("release-2");
  h.controller.sync(true);
  h.last("jobs").reject({ status: 503 });
  await settle();
  assert.match(h.html(), /流水线列表读取失败/);
  assert.doesNotMatch(h.html(), /无法确认当前流水线的读取权限/);
  assert.doesNotMatch(h.html(), /没有匹配的流水线|当前流水线已不在可用列表中/);
  assert.match(h.html(), /value="release-2"/);
  assert.match(h.html(), /data-action="jenkins-retry-jobs"/);
  const prior = h.last("jobs");
  const count = h.calls.length;
  pick(h, longJobs[2]);
  assert.equal(h.calls.length, count);
  h.click("jenkins-retry-jobs");
  assert.notEqual(h.last("jobs"), prior);
  assert.doesNotMatch(h.html(), /无法确认当前流水线的读取权限/);
  h.click("jenkins-retry-jobs");
  assert.equal(h.calls.length, count + 1);
  await h.list(directory);
  assert.equal(h.last("builds").job, longJobs[1].jobName);
  assert.match(h.html(), /Release-2/);
  pick(h, longJobs[2]);
  assert.equal(h.last("builds").job, longJobs[2].jobName);
  h.controller.sync(true);
  await h.list({ ...directory, state: "forbidden", items: [] });
  assert.match(h.html(), /无权列出流水线/);
  assert.doesNotMatch(h.html(), /jenkins-pick-job/);
  assert.match(importButton(h.html()), /disabled/);
  h.change(home.jobName);
  assert.doesNotMatch(importButton(h.html()), /disabled/);
});

test("a session transition blocks both picker submissions and the select shortcut", async () => {
  const h = harness();
  await h.list(directory);
  h.search("release-3");
  const target = longJobs[3];
  h.state.authPending = true;
  const count = h.calls.length;
  let prevented = false;
  h.controller.handleClick({ preventDefault() { prevented = true; } }, {
    dataset: { action: "jenkins-pick-job", job: target.jobName, source: target.sourceFingerprint },
  });
  h.change(target.jobName);
  assert.ok(prevented);
  assert.equal(h.calls.length, count);
  assert.match(importButton(h.html()), /disabled/);
});
