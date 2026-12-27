import assert from "node:assert/strict";
import test from "node:test";
import { createJenkinsWorkspaceRead } from "../apps/healing-hub/src/jenkins-workspace-read.mjs";
import { validateExisting } from "../packages/contract/src/validate.mjs";
import { createTracePipelines } from "../apps/console/public/trace-pipelines.js";
import { renderTracePage } from "../apps/console/public/trace-views.js";

const timestamp = 1798291940114;
const binding = { projectId: "p", sourceFingerprint: "a".repeat(64) };
const job = { jobName: "team/main", sourceFingerprint: binding.sourceFingerprint };
const operation = "jenkinsBuildsRead";

async function project(offsets, duration = 18000) {
  const stages = offsets.map((offset, index) => ({
    id: String(index + 1),
    name: ["Compile", "Verify", "Package"][index],
    status: "SUCCESS",
    durationMillis: [5000, 7000, 4000][index],
    ...(offset === undefined ? {} : { startTimeMillis: timestamp + offset }),
    _links: { self: { href: "private" } },
  }));
  const build = { number: 42, timestamp, duration, result: "SUCCESS", building: false };
  const connection = {
    binding, scope: "fixture", jobName: job.jobName, jobUrl: "https://ci.invalid/job/team/job/main/",
    openReader: () => ({
      async get(url) {
        const data = url.endsWith("/wfapi/runs") ? [{ id: "42", stages }] : { builds: [build] };
        return { data };
      },
      close() {},
    }),
  };
  const read = createJenkinsWorkspaceRead(() => timestamp + 20000);
  return validateExisting(operation, await read(connection, operation));
}

async function render(feed) {
  const state = {
    view: "trace", mode: "live",
    snapshot: {
      project: { id: binding.projectId }, tasks: [],
      integrations: { jenkins: { ...job, configured: true } },
    },
  };
  const api = {
    getJenkinsJobs: async () => ({ ...binding, state: "ready", items: [job] }),
    getJenkinsBuilds: async () => feed,
  };
  const controller = createTracePipelines({ state, api, render() {} });
  await controller.open(job.jobName, 42);
  return renderTracePage(state);
}

function bars(html) {
  const total = Number(/--trace-start: 100%">(\d+)s<\/span>/.exec(html)?.[1]) * 1000;
  return [...html.matchAll(/--trace-start: ([\d.]+)%; --trace-width: ([\d.]+)%/g)]
    .map(([, left, width]) => [left, width].map((value) => Math.round(Number(value) * total / 100)));
}

test("Jenkins #42 retains both idle gaps across projection, contract and trace", async () => {
  const feed = await project([0, 6000, 14000]);
  const html = await render(feed);
  assert.deepEqual(bars(html), [[0, 5000], [6000, 7000], [14000, 4000]]);
  assert.match(html, /构建时间轴/);
  assert.doesNotMatch(html, /累计耗时轴/);
  assert.deepEqual(feed.items[0].stages.map((s) => s.startTimeMillis - timestamp), [0, 6000, 14000]);
  assert.doesNotMatch(JSON.stringify(feed), /_links|private/);
});

test("parallel stages keep their real offsets including leading and trailing idle time", async () => {
  const html = await render(await project([3000, 3000, 1000]));
  assert.deepEqual(bars(html), [[3000, 5000], [3000, 7000], [1000, 4000]]);
  assert.match(html, /--trace-start: 100%">18s/);
});

test("one missing start leaves measured neighbours on the build clock", async () => {
  const html = await render(await project([2000, undefined, 6000], 0));
  assert.deepEqual(bars(html), [[2000, 5000], [6000, 4000]]);
  assert.match(html, /Verify.*?7s.*?起点未提供/s);
  assert.doesNotMatch(html, /累计耗时轴|NaN|Infinity/);
});

test("a timestamp before the build cannot produce a negative position or move other stages", async () => {
  const html = await render(await project([0, -1000, 14000]));
  assert.deepEqual(bars(html), [[0, 5000], [14000, 4000]]);
  assert.match(html, /起点异常/);
  assert.doesNotMatch(html, /--trace-start: -|累计耗时轴/);
});

test("legacy responses without timestamps keep an explicitly labelled duration chart", async () => {
  const feed = await project([undefined, undefined, undefined]);
  assert.ok(feed.items[0].stages.every((s) => !Object.hasOwn(s, "startTimeMillis")));
  const html = await render(feed);
  assert.match(html, /累计耗时轴/);
  assert.match(html, /未提供阶段开始时间/);
  assert.deepEqual(bars(html), [[0, 5000], [5000, 7000], [12000, 4000]]);
});

test("stage timestamps must be nonnegative safe integers when supplied", async () => {
  const feed = await project([0]);
  for (const value of [-1, 1.5, "123", Number.MAX_SAFE_INTEGER + 1]) {
    feed.items[0].stages[0].startTimeMillis = value;
    assert.throws(() => validateExisting(operation, feed), { code: "INVALID_RESPONSE" });
  }
});
