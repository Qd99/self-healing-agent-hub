import assert from "node:assert/strict";
import test from "node:test";
import { setImmediate as settle } from "node:timers/promises";
import { renderTracePage } from "../apps/console/public/trace-views.js";

const main = { jobName: "team/main", sourceFingerprint: "a".repeat(64) };
const other = {
  jobName: "team/" + "very-long-folder-".repeat(5) + "发布 & 测试/main",
  sourceFingerprint: "b".repeat(64),
};
const catalog = {
  projectId: "p",
  sourceFingerprint: main.sourceFingerprint,
  state: "ready",
  items: [other, main],
};
const start = Date.parse("2026-12-25T03:00:00Z");
const eventId = "c".repeat(64);
function builds(job, patch = {}) {
  return {
    projectId: "p",
    ...job,
    state: "ready",
    items: [
      { number: 13, timestampMs: start + 5000, building: true, result: null,
        durationMs: null, stagesState: "not-collected", stages: [] },
      { number: 9, timestampMs: start, building: false, result: "FAILURE",
        ...(job.jobName === main.jobName ? { eventId } : {}),
        durationMs: 4000, stagesState: "ready", stages: [
          { id: "1", name: "Compile <x>", status: "SUCCESS", durationMs: 1000 },
          { id: "2", name: "Verify", status: "FAILED", durationMs: 1250 },
        ] },
    ],
    ...patch,
  };
}
function task(id, fields = {}) {
  const source = { kind: "jenkins", sourceId: "ci", jobName: main.jobName, buildNumber: 9, eventId, ...fields };
  return {
    title: "任务 " + id, task: { id, payload: { context: { source } } },
    status: { status: "failed" }, trace: [],
  };
}
function initial(tasks = []) {
  return {
    mode: "live", view: "trace", traceSelected: tasks[0]?.task.id ?? "",
    snapshot: {
      project: { id: "p", repo: "org/repo" }, tasks, csrfToken: "session",
      integrations: { jenkins: { ...main, configured: true, sourceId: "ci" } },
    },
  };
}
async function fixture(tasks = [], overrides = {}) {
  const { createTracePipelines } = await import("../apps/console/public/trace-pipelines.js");
  const state = initial(tasks);
  const calls = [], auth = [];
  const api = {
    async getJenkinsJobs(options) {
      calls.push(options);
      return catalog;
    },
    async getJenkinsBuilds(options) {
      calls.push(options);
      return builds(catalog.items.find((item) => item.jobName === options.job));
    },
    ...overrides,
  };
  const html = () => renderTracePage(state);
  const controller = createTracePipelines({
    state, api, render: html, requireAuthentication: (error) => auth.push(error),
  });
  const select = (id, value) => controller.change({ id, value });
  return { state, calls, auth, html, controller, select };
}

test("trace offers both sources even without a Hub run", () => {
  const html = renderTracePage(initial());
  assert.match(html, /id="trace-source"/);
  assert.match(html, /Hub 任务/);
  assert.match(html, /Jenkins 流水线/);
  assert.match(html, /暂无运行记录/);
});

test("Hub stays lazy, keeps its filters and yields unrelated events to the app", async () => {
  const f = await fixture([task("alpha"), task("beta")]);
  Object.assign(f.state, { traceQuery: "alpha", traceStatus: "failed", traceTab: "events" });
  f.controller.sync();
  assert.equal(f.controller.click({ dataset: { action: "trace-group" } }), false);
  assert.equal(f.select("trace-run-status", "running"), false);
  assert.deepEqual(f.calls, []);
  assert.equal(f.select("trace-source", "jenkins"), true);
  await settle();
  assert.equal(f.calls[1].job, main.jobName);
  assert.match(f.html(), /id="trace-job"/);
  assert.match(f.html(), /id="trace-build"/);
  assert.match(f.html(), /运行中/);
  assert.match(f.html(), /未采集/);
  assert.doesNotMatch(f.html(), /trace-mark|Verify|data-action="trace-span"/);
  assert.equal(f.select("trace-source", "hub"), true);
  assert.match(f.html(), /任务 alpha/);
  assert.doesNotMatch(f.html(), /任务 beta/);
  assert.match(f.html(), /暂无执行事件/);
});

test("full job path and historical build determine the rendered stages, never synthetic Hub spans", async () => {
  const f = await fixture([task("same-number")]);
  f.controller.open(other.jobName, 9);
  f.controller.sync();
  await settle();
  assert.equal(f.calls.length, 2);
  assert.equal(f.calls[1].job, other.jobName);
  const html = f.html();
  assert.ok(html.includes(other.jobName.replace("&", "&amp;")));
  assert.match(html, /<option value="9" selected/);
  assert.match(html, /Compile &lt;x&gt;/);
  assert.match(html, /Verify/);
  assert.match(html, /失败/);
  assert.match(html, /成功/);
  assert.match(html, /1\.25s/);
  assert.match(html, /4s/);
  assert.match(html, /阶段 .*累计耗时轴/);
  assert.match(html, /未提供阶段开始时间/);
  assert.match(html, /未找到关联的 Hub 运行/);
  assert.doesNotMatch(html, /same-number|<x>|data-action="trace-span"|导入 CI|NaN|Infinity/);
  assert.equal(f.select("trace-build", "13"), true);
  assert.doesNotMatch(f.html(), /Verify/);
  assert.equal(f.calls.length, 2);
});

test("timestamped stages preserve real offsets and overlapping durations", async () => {
  const feed = builds(main);
  const [a, b] = feed.items[1].stages;
  a.startTimeMillis = start + 1000;
  b.startTimeMillis = start + 1500;
  const f = await fixture([], { getJenkinsBuilds: async () => feed });
  f.controller.open(main.jobName, 9);
  await settle();
  assert.match(f.html(), /阶段 .*构建时间轴/);
  assert.match(f.html(), /--trace-start: 25%; --trace-width: 25%/);
  assert.match(f.html(), /--trace-start: 37.5%; --trace-width: 31.25%/);
});

test("associate only matching Jenkins task sources, and open the selected Hub run", async () => {
  const f = await fixture([
    task("wrong-kind", { kind: "other" }), task("wrong-build", { buildNumber: 19 }),
    task("wrong-job", { jobName: other.jobName }), task("wrong-source", { sourceId: "old" }),
    task("wrong-result", { result: "SUCCESS" }),
    task("correct"), task("second"),
  ]);
  f.controller.open(main.jobName, "9");
  await settle();
  assert.doesNotMatch(f.html(), /wrong-/);
  assert.match(f.html(), /任务 correct/);
  assert.match(f.html(), /任务 second/);
  const click = (id) => f.controller.click({ dataset: { action: "trace-pipeline-run", id } });
  assert.equal(click("wrong-build"), true);
  assert.match(f.html(), /Verify/);
  assert.equal(click("second"), true);
  assert.equal(f.state.traceSelected, "second");
  assert.match(f.html(), /data-id="second" aria-pressed="true"/);
  assert.doesNotMatch(f.html(), /Verify/);
});

test("only the current generation can be displayed and opened for a reused Job and number", async () => {
  const f = await fixture([
    task("current", { generation: "2" }),
    task("previous", { generation: "1", eventId: "d".repeat(64) }),
    task("unknown", { eventId: undefined }),
  ]);
  await f.controller.open(main.jobName, 9);
  assert.match(f.html(), /任务 current/);
  assert.doesNotMatch(f.html(), /任务 previous|任务 unknown/);
  for (const id of ["previous", "unknown"]) {
    assert.equal(f.controller.click({ dataset: { action: "trace-pipeline-run", id } }), true);
    assert.equal(f.state.traceSelected, "current");
    assert.match(f.html(), /Verify/);
  }
});

test("missing or malformed event IDs never link even when both sides agree", async () => {
  for (const invalid of [undefined, null, "", "c".repeat(63), "G".repeat(64), [eventId]]) {
    const feed = builds(main);
    feed.items[1].eventId = invalid;
    const f = await fixture([task("invalid", { eventId: invalid })], { getJenkinsBuilds: async () => feed });
    await f.controller.open(main.jobName, 9);
    assert.doesNotMatch(f.html(), /trace-pipeline-run/);
    f.controller.click({ dataset: { action: "trace-pipeline-run", id: "invalid" } });
    assert.match(f.html(), /Verify/);
  }
});

test("an unavailable requested job or build never silently shows the newest build", async () => {
  const f = await fixture();
  f.controller.open("missing", 9);
  await settle();
  assert.equal(f.calls.length, 1);
  assert.match(f.html(), /未找到.*流水线/);
  f.controller.open(main.jobName, 1);
  await settle();
  assert.match(f.html(), /#1 .*窗口/);
  assert.doesNotMatch(f.html(), /Verify|trace-mark/);
  f.select("trace-build", "9");
  assert.match(f.html(), /Verify/);
});

test("changes abort old builds, ignore late data and stale 401, and allow only catalog jobs", async () => {
  const requests = [];
  const f = await fixture([], {
    getJenkinsBuilds({ job, signal }) {
      return new Promise((resolve, reject) => requests.push({ job, signal, resolve, reject }));
    },
  });
  f.select("trace-source", "jenkins");
  await settle();
  f.select("trace-job", "unknown");
  assert.equal(requests.length, 1);
  f.select("trace-job", other.jobName);
  assert.equal(requests[0].signal.aborted, true);
  f.select("trace-job", main.jobName);
  assert.equal(requests[1].signal.aborted, true);
  requests[2].resolve(builds(main));
  await settle();
  f.select("trace-build", "9");
  requests[0].reject({ status: 401 });
  requests[1].resolve(builds(other, { items: [], state: "no-data" }));
  await settle();
  assert.deepEqual(f.auth, []);
  assert.match(f.html(), /Verify/);
});

test("leaving the page, returning to Hub, logout, and project/session changes revoke pending reads", async () => {
  for (const leave of [
    (f) => { f.state.view = "metrics"; },
    (f) => f.select("trace-source", "hub"),
    (f) => { f.state.pendingAction = "session-logout"; },
    (f) => { f.state.snapshot.project.id = "other"; },
    (f) => { f.state.snapshot.csrfToken = "next"; },
    (f) => { f.state.snapshot.integrations.jenkins.sourceFingerprint = "c".repeat(64); },
    (f) => f.controller.reset(),
  ]) {
    let pending;
    const f = await fixture([], {
      getJenkinsJobs({ signal }) {
        return new Promise((resolve) => { pending = { signal, resolve }; });
      },
    });
    f.controller.open(main.jobName, 9);
    const old = pending;
    leave(f);
    f.controller.sync();
    assert.equal(old.signal.aborted, true);
    old.resolve(catalog);
    await settle();
    assert.deepEqual(f.calls, []);
    assert.doesNotMatch(f.html(), /Verify/);
  }
});

test("mismatched project, configured fingerprint, target fingerprint or job fails closed", async () => {
  for (const overrides of [
    { getJenkinsJobs: async () => ({ ...catalog, projectId: "other" }) },
    { getJenkinsJobs: async () => ({ ...catalog, sourceFingerprint: other.sourceFingerprint }) },
    { getJenkinsBuilds: async () => builds(other, { projectId: "other" }) },
    { getJenkinsBuilds: async () => builds(other, { sourceFingerprint: main.sourceFingerprint }) },
    { getJenkinsBuilds: async () => builds(other, { jobName: main.jobName }) },
  ]) {
    const f = await fixture([], overrides);
    f.controller.open(other.jobName, 9);
    await settle();
    assert.match(f.html(), /来源.*变/);
    assert.doesNotMatch(f.html(), /Verify/);
  }
});

test("current 401 requires login, demo and logged-out sessions never read Jenkins", async () => {
  const f = await fixture([], { getJenkinsJobs: async () => { throw { status: 401 }; } });
  f.controller.open(main.jobName, 9);
  await settle();
  assert.deepEqual(f.auth, [{ status: 401 }]);
  for (const fields of [{ mode: "demo" }, { authRequired: true }, { authPending: true }]) {
    const blocked = await fixture();
    Object.assign(blocked.state, fields);
    blocked.controller.open(other.jobName, 9);
    blocked.select("trace-source", "jenkins");
    blocked.controller.sync();
    await settle();
    assert.deepEqual(blocked.calls, []);
  }
});

test("a complete directory missing the configured job requires explicit selection", async () => {
  const f = await fixture([], {
    getJenkinsJobs: async () => ({ ...catalog, items: [other] }),
  });
  await f.controller.open();
  assert.match(f.html(), /未找到指定流水线/);
  assert.equal(f.calls.length, 0);
  f.select("trace-job", other.jobName);
  await settle();
  assert.equal(f.calls[0].job, other.jobName);
});

test("a link opened before routing keeps the configured job when discovery is partial", async () => {
  const jobs = { ...catalog, state: "partial", items: [other] };
  const f = await fixture([], {
    getJenkinsJobs: async () => jobs,
    getJenkinsBuilds: async (options) => {
      f.calls.push(options);
      return builds(options.job ? other : main);
    },
  });
  f.state.view = "jenkins";
  f.controller.open(main.jobName, 9);
  assert.deepEqual(f.calls, []);
  f.state.view = "trace";
  await f.controller.sync();
  assert.equal(f.calls.length, 1);
  assert.equal(f.calls[0].job, undefined);
  assert.match(f.html(), /列表可能不完整/);
  assert.match(f.html(), /Verify/);
  f.select("trace-job", other.jobName);
  await settle();
  assert.equal(f.calls[1].job, other.jobName);
  assert.equal(jobs.items.length, 1);
});

test("refresh pins the selected timestamp and detects a reused build number", async () => {
  let timestampMs = start;
  const f = await fixture([], {
    getJenkinsBuilds: async () => {
      const feed = builds(main);
      feed.items[1].timestampMs = timestampMs;
      return feed;
    },
  });
  await f.controller.open(main.jobName);
  f.select("trace-build", "9");
  assert.match(f.html(), /Verify/);
  timestampMs++;
  assert.equal(f.controller.click({ dataset: { action: "trace-pipeline-refresh" } }), true);
  await settle();
  assert.match(f.html(), /时间戳已变化/);
  assert.doesNotMatch(f.html(), /Verify/);
});

test("partial builds expose readable stages without fabricating marks for skipped steps", async () => {
  const feed = builds(main, { state: "partial" });
  const build = feed.items[1];
  build.stages[0].durationMs = 0;
  build.stages[0].status = "NOT_EXECUTED";
  const f = await fixture([], { getJenkinsBuilds: async () => feed });
  await f.controller.open(main.jobName, 9);
  assert.match(f.html(), /未执行/);
  assert.equal((f.html().match(/class="trace-mark"/g) ?? []).length, 1);
  assert.match(f.html(), /--trace-start: 0%; --trace-width: 100%/);
  f.select("trace-build", "13");
  assert.doesNotMatch(f.html(), /trace-mark|NaN|Infinity/);
});

test("reject a catalog alias, distinguish denied access from absence, and never disclose error payloads", async () => {
  for (const [getJenkinsJobs, expected] of [
    [async () => ({ ...catalog, items: [{ ...other, sourceFingerprint: main.sourceFingerprint }] }), /来源已变化/],
    [async () => ({ ...catalog, state: "forbidden", items: [] }), /权限/],
    [async () => ({ ...catalog, state: "no-data", items: [] }), /暂无流水线/],
    [async () => { throw new Error("sensitive"); }, /失败/],
  ]) {
    const f = await fixture([], { getJenkinsJobs });
    await f.controller.open(other.jobName, 9);
    assert.match(f.html(), expected);
    assert.deepEqual(f.calls, []);
    assert.doesNotMatch(f.html(), /sensitive|Verify|trace-mark/);
  }
});

test("selecting another Hub run delegates the original event and cancels pending Jenkins reads", async () => {
  let request;
  const f = await fixture([task("a"), task("b")], {
    getJenkinsBuilds({ signal }) {
      return new Promise((resolve) => { request = { signal, resolve }; });
    },
  });
  f.controller.open(main.jobName, 9);
  await settle();
  assert.equal(f.controller.click({ dataset: { action: "trace-select", id: "b" } }), false);
  assert.equal(request.signal.aborted, true);
  f.state.traceSelected = "b";
  request.resolve(builds(main));
  await settle();
  assert.match(f.html(), /data-id="b" aria-pressed="true"/);
  assert.doesNotMatch(f.html(), /Verify/);
});
