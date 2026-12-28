import test from "node:test";
import assert from "node:assert/strict";
import { setImmediate as settle } from "node:timers/promises";
import { snapshot, json, memoryStorage, deferred } from "../apps/console/test/helpers/snapshot.mjs";
import { createV20Client } from "../apps/console/public/v20/api/client.js";
import { validateExisting } from "../apps/console/public/v20/api/contract.generated.js";
import { mountConsole } from "../apps/console/public/v20/app/main.js";
import { workspaceRequests } from "../apps/console/public/v20/app/workspace-resources.js";
import { renderJenkins } from "../apps/console/public/v20/domains/jenkins/index.js";
import { formatTime } from "../apps/console/public/v20/shared/view.js";

const fpA = "a".repeat(64), fpB = "b".repeat(64);
const at = "2026-12-01T01:24:30.000Z", buildAt = "2026-12-01T01:19:16.000Z";
const job = "ordinary-folder/build report";
const project = { id: "fixture-project", repo: "fixture/repo", defaultBranch: "main" };
function snap(source = {}, projectValue = project) {
  return snapshot({ project: projectValue, capabilities: { importCi: false }, integrations: {
    jenkins: { configured: true, jobName: job, sourceId: "fixture", sourceFingerprint: fpA, ...source },
  } });
}
const staged = (name) => ({ id: "build", name, status: "SUCCESS", durationMs: 10 });
function build(number, name, fields = {}) {
  return { number, building: false, timestampMs: Date.parse(buildAt), result: "SUCCESS", durationMs: 200,
    stagesState: "ready", stages: [staged(name)], ...fields };
}
const feed = (items = [build(417, "ordinary-stage")], fields = {}) => ({
  projectId: project.id, jobName: job, sourceFingerprint: fpA, state: "ready", observedAt: at, items, ...fields,
});
const ready = (value) => ({ state: "ready", value });
const text = html => html.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
function render(resource, s = snap(), can = () => false) {
  return renderJenkins(s, { can, draft: {}, taskHref: id => "#tasks?task="+id, jenkinsBuilds: resource });
}
function events() {
  const handlers = new Map();
  return {
    addEventListener(k, f) { handlers.set(k, f); }, removeEventListener(k) { handlers.delete(k); },
    fire(k, target = {}) { return handlers.get(k)?.({ target, preventDefault() {} }); },
  };
}
async function mounted(t, start, responder) {
  let current = start;
  const asked = [];
  const root = { ...events(), innerHTML: "", ownerDocument: { activeElement: null, documentElement: { dataset: {} }, getElementById: () => null },
    querySelector: () => null, querySelectorAll: () => [], contains: () => false };
  const dialog = { ...events(), open: false, showModal() { this.open = true; }, close() { this.open = false; } };
  const host = { ...events(), location: { hash: "#jenkins" }, localStorage: memoryStorage(), matchMedia: () => ({ matches: false }) };
  const api = createV20Client({ fetch: async (raw, options) => {
    const path = new URL(raw, "http://fixture.invalid").pathname;
    asked.push([options.method, path]);
    assert.equal(options.method, "GET");
    if (path === "/api/healing/snapshot") return json(current);
    if (path === "/api/healing/workbench/jenkins-builds") return responder(current);
    throw Error("unexpected fixture read " + path);
  } });
  const app = mountConsole({ root, detailDialog: dialog, host, api, storage: memoryStorage() });
  t.after(() => app.dispose());
  await app.ready;
  const idle = async () => { await settle(); await settle(); };
  await idle();
  return { root, asked, idle, html: () => root.innerHTML, setSnapshot(v) { current = v; },
    refresh: () => root.fire("click", { closest: s => s === "[data-action]" ? { dataset: { action: "refresh" } } : null }) };
}

test("control: synthetic build feed satisfies the production response contract without a service", () => {
  assert.doesNotThrow(() => validateExisting("jenkinsBuildsRead", feed()));
  assert.throws(() => validateExisting("jenkinsBuildsRead", feed([build(-1, "bad")])));
});
test("registered native route plans only a credential-free read and does not require import permission", () => {
  assert.deepEqual(workspaceRequests({ page: "jenkins" }, snap()), [
    { key: "jenkinsBuilds", action: "jenkinsBuildsRead", query: undefined },
  ]);
});
test("unconfigured or unbound source schedules no Jenkins request", () => {
  for (const fields of [{ configured: false }, { sourceFingerprint: null }, { jobName: "" }]) {
    assert.deepEqual(workspaceRequests({ page: "jenkins" }, snap(fields)), []);
  }
});
test("real route and client render build and its stage from only the fixture GETs; import stays separate", async t => {
  const h = await mounted(t, snap(), () => json(feed()));
  assert.deepEqual(h.asked, [["GET","/api/healing/snapshot"],["GET","/api/healing/workbench/jenkins-builds"]]);
  assert.match(h.html(), /417/);
  assert.match(h.html(), /ordinary-stage/);
  assert.match(h.html(), /<details(?:\s|>)[\s\S]*?<summary(?:\s|>)/);
  assert.match(h.html(), /Jenkins 失败构建导入/);
  assert.match(h.html(), /href="\.\.\/#jenkins"/);
  assert.doesNotMatch(h.html(), /data-command="jenkinsImport"/);
});
test("each observation time is identifiable separately from the build time and status", () => {
  const html = text(render(ready(feed())));
  assert.ok(html.includes(formatTime(at)), "feed observation time");
  assert.ok(html.includes(formatTime(buildAt)), "distinct Jenkins build time");
  assert.match(html, /成功|SUCCESS/);
});
test("mismatched project, fingerprint or Job never surfaces foreign stage text", () => {
  for (const patch of [{ projectId: "other" }, { sourceFingerprint: fpB }, { jobName:"other/job" }]) {
    const html = text(render(ready(feed([build(417, "other-source-stage")], patch))));
    assert.doesNotMatch(html, /other-source-stage/);
    assert.match(html, /变化|核对|不匹配|不一致|重新读取|已变更/);
  }
});
test("old snapshot with a different source or project cannot repaint after the replacement feed", async t => {
  const waitA = deferred();
  const h = await mounted(t, snap(), s => s.integrations.jenkins.sourceFingerprint === fpA ?
    waitA.promise : json(feed([build(417, "next-source-stage")], { sourceFingerprint: fpB })));
  assert.equal(h.asked.filter(x => x[1].includes("jenkins-builds")).length, 1);
  h.setSnapshot(snap({ sourceFingerprint: fpB }));
  await h.refresh(); await h.idle();
  assert.match(h.html(), /next-source-stage/);
  waitA.resolve(json(feed([build(417, "late-old-stage")]))); await h.idle();
  assert.match(h.html(), /next-source-stage/);
  assert.doesNotMatch(h.html(), /late-old-stage/);
});
test("read-only states distinguish initial loading, missing builds, permission and upstream failure", () => {
  const cases = [
    [{state:"loading"}, /正在读取|正在加载|加载中/],
    [ready(feed([], {state:"no-data"})), /暂无构建|无构建|没有.*构建|没有.*记录/],
    [ready(feed([], {state:"forbidden"})), /无权|权限|拒绝/],
    [ready(feed([], {state:"upstream-error"})), /上游|读取失败|不可用|超时/],
  ];
  const outputs = cases.map(([input, expected]) => {
    const message = text(render(input)); assert.match(message, expected); return message;
  });
  assert.equal(new Set(outputs).size, cases.length);
});
test("partial build feed cannot read as fully collected; absent stages are not a successful stage", () => {
  const html = text(render(ready(feed([build(419, "ignored", { building: true, result: null, stagesState:"not-collected", stages:[] })], {state:"partial"}))));
  assert.match(html, /419/);
  assert.match(html, /部分|不完整/);
  assert.match(html, /未采集|尚未采集|未取得/);
  assert.match(html, /构建中|进行中|运行中/);
});
test("row boundaries keep stage evidence with its build and do not display missing stages from another build", () => {
  const builds = [build(419, "new-only-stage"), build(418, "unused", {result:"FAILURE",stagesState:"not-collected",stages:[]})];
  const html = render(ready(feed(builds)));
  assert.match(html, /new-only-stage/);
  assert.equal((html.match(/new-only-stage/g) ?? []).length, 1);
  assert.match(text(html), /失败|FAILURE/);
  assert.match(text(html), /未采集|尚未采集|未取得/);
});
test("unconfigured snapshot exposes a useful notice and no build rows or remote request", async t => {
  const h = await mounted(t, snap({configured:false}), () => { throw Error("unconfigured source read"); });
  assert.deepEqual(h.asked, [["GET","/api/healing/snapshot"]]);
  assert.match(text(h.html()), /未配置|尚未配置|未启用/);
  assert.doesNotMatch(h.html(), /ordinary-stage/);
});
