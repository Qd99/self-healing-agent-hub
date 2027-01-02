import assert from "node:assert/strict";
import test from "node:test";
import { createJenkinsWorkspaceController } from "../apps/console/public/jenkins-workspace-controller.js";
import { renderJenkinsBuildWorkspace } from "../apps/console/public/jenkins-workspace-views.js";

const jobName = "研发/CI & QA/feat%2Ffix";
const publicOrigin = "https://ci.example.org";
const base = publicOrigin + "/job/%E7%A0%94%E5%8F%91/job/CI%20%26%20QA/job/feat%252Ffix/100/";
const stages = [
  { id: "1", name: "Checkout", status: "SUCCESS", durationMs: 100 },
  { id: "7", name: "Gates & Build release", status: "SUCCESS", durationMs: 200 },
  { id: "9", name: "单元测试", status: "NOT_EXECUTED", durationMs: 0 },
];
const build = { number: 100, timestampMs: 1000, result: "SUCCESS", stages, stagesState: "ready" };
const selection = { buildNumber: 100, timestampMs: 1000, stageId: "1" };
const metadata = { jobName, branch: null, commitSha: null };
function render(part, state, data, extra = {}, item = build) {
  return renderJenkinsBuildWorkspace({
    jenkinsWorkspace: {
      tab: "overview", part, selection, builds: { state: "ready", jobName, items: [item] },
      detail: { part, state, data, publicOrigin, ...extra },
    },
  });
}
function panel(html) {
  return html.split('class="jk-evidence-body">')[1].split("<footer")[0];
}
function link(html, suffix) {
  const anchor = html.match(/<a [^>]+>/g) ?? [];
  assert.equal(anchor.length, 1);
  assert.ok(anchor[0].includes('href="' + base + suffix + '"'));
  assert.match(anchor[0], /target="_blank"/);
  assert.match(anchor[0], /rel="noopener noreferrer"/);
  assert.match(html, /独立登录/);
}

test("truncated stage output is escaped, copyable and links only to the configured console", () => {
  const log = { text: "[Shell]\n<script>output</script>", truncated: true };
  const html = panel(render("logs", "partial", log));
  assert.match(html, /已截断/);
  assert.match(html, /jenkins-copy-log/);
  assert.match(html, /&lt;script&gt;output&lt;\/script&gt;/);
  link(html, "console");
  for (const origin of [undefined, "http://ci.test", "https://ci.test/", "https://ci.test:443",
    "https://ci.test@other.test", "https://ci.test?x", "https://ci.test#x", "https://CI.test"]) {
    const result = panel(render("logs", "partial", log, { publicOrigin: origin, url: publicOrigin }));
    assert.doesNotMatch(result, /href=|独立登录/);
  }
});

test("missing JUnit shows only observed gate/test stages and their log actions", () => {
  const html = panel(render("report", "not-collected", null));
  assert.match(html, /未发布测试报告/);
  assert.match(html, /Gates &amp; Build release[\s\S]*成功[\s\S]*data-stage="7"/);
  assert.match(html, /单元测试[\s\S]*未执行[\s\S]*data-stage="9"/);
  assert.match(html, /查看日志/);
  assert.doesNotMatch(html, /Checkout|testReport|<dd>|全部通过/);
  assert.match(html, /不代表测试通过|无法确认测试结果/);
  link(html, "console");
  const empty = panel(render("report", "not-collected", null, {}, { ...build, stages: [] }));
  assert.doesNotMatch(empty, /data-stage=|testReport|Gates/);
  const other = panel(render("report", "not-collected", null, { publicOrigin: undefined },
    { ...build, stages: [stages[0]] }));
  assert.match(other, /data-stage="1"/);
  assert.doesNotMatch(other, /href=|Gates/);
});

test("JUnit counts exclude both failed and skipped tests from passes, including zero totals", () => {
  for (const [totalCount, failCount, skipCount, passed] of [[8, 1, 2, 5], [0, 0, 0, 0]]) {
    const html = panel(render("report", "ready", { totalCount, failCount, skipCount }));
    for (const [label, count] of [["通过", passed], ["总数", totalCount], ["失败", failCount], ["跳过", skipCount]])
      assert.ok(html.includes(`<dt>${label}</dt><dd>${count}</dd>`));
    link(html, "testReport/");
  }
});

test("partial archives keep safe names, distinguish empty and forbidden, and never download", () => {
  for (const state of ["ready", "partial"]) {
    const html = panel(render("artifacts", state, { names: ["release.json", "报告 (1).txt", "../x", "bad%20file"] }));
    assert.match(html, /release\.json/);
    assert.match(html, /报告 \(1\)\.txt/);
    assert.doesNotMatch(html, /download|\/artifact\/|\.\.\/x|bad%20file|没有归档/);
    if (state === "partial") assert.match(html, /部分|不完整/);
    link(html, "");
  }
  const partial = panel(render("artifacts", "partial", { names: [] }));
  assert.match(partial, /不完整|部分/);
  assert.doesNotMatch(partial, /没有归档/);
  assert.match(panel(render("artifacts", "no-data", { names: [] })), /没有归档产物/);
  for (const part of ["logs", "report", "artifacts", "parameters"]) {
    const html = panel(render(part, "forbidden", null));
    assert.match(html, /无权|权限不足/);
    assert.doesNotMatch(html, /href=|没有归档|未发布|jenkins-copy-log/);
  }
});

test("safe parameters survive missing SCM without promoting a candidate to the verified commit", () => {
  const candidate = "a".repeat(40);
  const data = { items: [
    { name: "CANDIDATE_SHA", value: candidate },
    { name: "FORCE_REBUILD", value: false },
    { name: "UNLISTED", value: "private-value" },
  ], hidden: 3 };
  const html = render("parameters", "ready", data, { metadata });
  assert.match(html, /SHA 待核实/);
  assert.doesNotMatch(html, /来源已核对|UNLISTED|private-value/);
  const body = panel(html);
  assert.match(body, /CANDIDATE_SHA[\s\S]*a{40}/);
  assert.match(body, /FORCE_REBUILD[\s\S]*false/);
  assert.match(body, /隐藏 3 项/);
  assert.match(body, /GIT_SHA[\s\S]*未核实/);
  assert.match(body, /候选/);
  link(body, "parameters/");
  const empty = panel(render("parameters", "ready", {
    items: [{ name: "CANDIDATE_SHA", value: "" }, { name: "FORCE_REBUILD", value: true }], hidden: 0,
  }, { metadata: { ...metadata, branch: "main", commitSha: "b".repeat(40) } }));
  assert.match(empty, /CANDIDATE_SHA[\s\S]*(?:空|未设置)/);
  assert.match(empty, /FORCE_REBUILD[\s\S]*true/);
  assert.match(empty, /隐藏 0 项/);
  assert.match(empty, /GIT_SHA[\s\S]*b{40}/);
  const legacy = panel(render("parameters", "ready", null, { metadata }));
  assert.match(legacy, /凭据不展示/);
  assert.doesNotMatch(legacy, /隐藏 0 项|CANDIDATE_SHA|FORCE_REBUILD/);
});

const settle = () => new Promise((resolve) => setImmediate(resolve));
async function workspace() {
  const sourceFingerprint = "a".repeat(64);
  const binding = { sourceFingerprint, projectId: "demo" };
  const state = {
    view: "jenkins", mode: "live",
    snapshot: { project: { id: "demo" }, integrations: { jenkins: { jobName, sourceFingerprint } } },
  };
  const requests = [];
  const api = {
    getJenkinsJobs: async () => ({ ...binding, state: "ready", items: [] }),
    getJenkinsBuilds: async () => ({ ...binding, state: "ready", jobName,
      items: [build, { ...build, number: 99, timestampMs: 990 }] }),
    getJenkinsRuntime: async (view) => ({ ...binding, view }),
    getJenkinsBuildDetail(query, { signal }) {
      const { part, number, timestampMs, stageId = null } = query;
      const detail = { ...binding, part, buildNumber: number, timestampMs, stageId, state: "ready" };
      if (part === "parameters") return Promise.resolve({ ...detail, metadata, data: null });
      return new Promise((resolve) => requests.push({
        query, signal, reply: (value) => resolve({ ...detail, ...value }),
      }));
    },
  };
  const controller = createJenkinsWorkspaceController({ state, api, render() {} });
  controller.sync();
  await settle();
  const click = (action, attrs) => {
    const button = { dataset: { action, ...attrs } };
    controller.handleClick({}, button);
    return button;
  };
  return {
    state, controller, requests, click, last: () => requests.at(-1), html: () => panel(renderJenkinsBuildWorkspace(state)),
    page: (n) => click("jenkins-log-page", { page: String(n) }),
    tab: (tab) => click("jenkins-detail-tab", { tab }),
    stage: (stage) => click("jenkins-select-stage", { number: "100", timestamp: "1000", stage }),
  };
}
const group = (page, text) => ({ page, pages: 3, state: text ? "ready" : "not-collected", data: text ? { text } : null });

test("nine steps are browsable both ways through an empty group; only the visible text is copied", async (t) => {
  const h = await workspace();
  h.last().reply(group(1, "first"));
  await settle();
  assert.match(h.html(), /下一组/);
  const first = h.last();
  h.page(0);
  h.page(3);
  assert.equal(h.last(), first);
  h.page(2);
  assert.equal(h.last().query.page, 2);
  h.last().reply(group(2));
  await settle();
  assert.match(h.html(), /本组/);
  assert.match(h.html(), /上一组[\s\S]*下一组/);
  assert.doesNotMatch(h.html(), /jenkins-copy-log|first/);
  h.page(3);
  assert.equal(h.last().query.page, 3);
  const text = "[Step 9]\n<&>";
  h.last().reply(group(3, text));
  await settle();
  const last = h.last();
  h.page(4);
  assert.equal(h.last(), last);
  const copied = [];
  Object.defineProperty(globalThis.navigator, "clipboard", {
    configurable: true, value: { writeText: async (value) => copied.push(value) },
  });
  t.after(() => { delete globalThis.navigator.clipboard; });
  const button = h.click("jenkins-copy-log");
  await settle();
  assert.deepEqual(copied, [text]);
  assert.match(button.textContent, /已复制/);
  h.page(2);
  assert.equal(h.last().query.page, 2);
  h.last().reply(group(2, "middle"));
  await settle();
  h.page(1);
  assert.equal(h.last().query.page, undefined);
  h.last().reply(group(1, "back"));
  await settle();
  assert.match(h.html(), /back/);
});

test("tab, stage and build switches clear page and discard late results even after returning", async () => {
  for (const change of ["tab", "stage", "build"]) {
    const h = await workspace();
    h.last().reply({ ...group(1, "start"), pages: 2 });
    await settle();
    h.page(2);
    const late = h.last();
    assert.equal(late.query.page, 2);
    if (change === "tab") {
      h.tab("report");
      assert.equal(h.last().query.page, undefined);
      h.tab("logs");
    } else if (change === "stage") {
      h.stage("7");
      h.stage("1");
    } else {
      h.click("jenkins-select-build", { number: "99", timestamp: "990" });
      h.click("jenkins-select-build", { number: "100", timestamp: "1000" });
    }
    assert.ok(late.signal.aborted);
    assert.equal(h.last().query.page, undefined);
    h.last().reply(group(1, "current"));
    await settle();
    late.reply(group(2, "obsolete"));
    await settle();
    assert.match(h.html(), /current/);
    assert.doesNotMatch(h.html(), /obsolete/);
    h.page(2);
    h.last().reply(group(1, "wrong group"));
    await settle();
    assert.doesNotMatch(h.html(), /wrong group/);
  }
});

test("report log actions open the chosen stage's first group, even for the already selected stage", async () => {
  const h = await workspace();
  for (const stage of ["7", "7", "9"]) {
    h.tab("report");
    h.last().reply({ state: "not-collected", data: null });
    await settle();
    const button = h.html().match(new RegExp(`<button [^>]*data-stage="${stage}"[^>]*>`))?.[0];
    assert.ok(button);
    const attrs = Object.fromEntries([...button.matchAll(/data-([\w-]+)="([^"]*)"/g)].map(([, k, v]) => [k, v]));
    h.click(attrs.action, attrs);
    assert.equal(h.last().query.part, "logs");
    assert.equal(h.last().query.stageId, stage);
    assert.equal(h.last().query.page, undefined);
    h.last().reply({ data: { text: "visible" } });
    await settle();
    assert.match(h.html(), /visible/);
    assert.doesNotMatch(h.html(), /上一组|下一组/);
  }
});

test("the parameter limit explains omitted values without inventing an exact count", () => {
  const html = panel(render("parameters", "ready", { items: [], hidden: null }, { metadata }));
  assert.match(html, /参数数量超出读取上限/);
  assert.doesNotMatch(html, /已隐藏|没有可展示的参数/);
  link(html, "parameters/");
});

test("sampled log follow tracks the newest group without overlapping reads and stops at completion", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const h = await workspace();
  h.last().reply({ ...group(1, "old group"), stageFinished: false });
  await settle();
  assert.match(h.html(), /data-action="jenkins-log-follow"/);
  h.click("jenkins-log-follow");
  assert.equal(h.last().query.page, 3);
  h.last().reply({ ...group(3, "line A"), stageFinished: false });
  await settle();
  assert.match(h.html(), /暂停跟随/);
  t.mock.timers.tick(5000);
  const pending = h.last();
  t.mock.timers.tick(30000);
  assert.equal(h.last(), pending);
  assert.match(h.html(), /line A/);
  pending.reply({ ...group(3, "line A"), pages: 4, stageFinished: true });
  await settle();
  assert.equal(h.last().query.page, 4);
  h.last().reply({ ...group(4, "line B"), pages: 4, stageFinished: true });
  await settle();
  assert.match(h.html(), /阶段已结束/);
  assert.match(h.html(), /line B/);
  assert.doesNotMatch(h.html(), /line A|暂停跟随/);
  const count = h.requests.length;
  t.mock.timers.tick(20000);
  assert.equal(h.requests.length, count);
});

test("changing stage, tab, route or pausing discards a late log sample", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  for (const change of ["stage", "tab", "route", "pause"]) {
    const h = await workspace();
    h.last().reply({ ...group(1, "base"), stageFinished: false });
    await settle();
    h.click("jenkins-log-follow");
    const pending = h.last();
    if (change === "stage") h.stage("7");
    if (change === "tab") h.click("jenkins-workspace-tab", { tab: "queue" });
    if (change === "route") {
      h.state.view = "overview";
      h.controller.sync();
    }
    if (change === "pause") h.click("jenkins-log-follow");
    assert.ok(pending.signal.aborted, change);
    pending.reply({ ...group(3, "obsolete fixture line"), stageFinished: false });
    await settle();
    const count = h.requests.length;
    t.mock.timers.tick(10000);
    assert.equal(count, h.requests.length, change);
    assert.ok(!JSON.stringify(h.state.jenkinsWorkspace).includes("obsolete fixture line"), change);
  }
});
