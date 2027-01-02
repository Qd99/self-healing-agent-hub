import test from "node:test";
import assert from "node:assert/strict";
import { mountMuse } from "../public/v20/app/muse-main.js";
import { classifyJenkinsJob, jenkinsPageModel } from "../public/v20/domains/jenkins/index.js";
import { memoryStorage, snapshot } from "./helpers/snapshot.mjs";

const liveJobs = [
  "smallphone-unit-tests",
  "smallphone-deploy-sit",
  "smallphone-promote-prod",
  "healing-hub-verify",
  "healing-hub-release",
  "control-plane-build-validation",
  "smallphone-defect-pipeline",
  "smallphone-defect-repair",
  "smallphone-nightly",
  "smallphone-server-tests",
];

function eventTarget() {
  const events = new Map();
  return {
    addEventListener(type, handler) {
      events.set(type, handler);
    },
    removeEventListener(type) {
      events.delete(type);
    },
    fire(type, target, properties = {}) {
      return events.get(type)?.({
        target,
        preventDefault() {},
        stopPropagation() {},
        ...properties,
      });
    },
  };
}

function action(name, extra = {}) {
  return {
    disabled: false,
    dataset: { action: name, ...extra },
    closest(selector) {
      return selector === "[data-action]" ? this : null;
    },
  };
}

function fingerprint(name) {
  return name.padEnd(64, "a").slice(0, 64).replace(/[^a-f0-9]/g, "b");
}

function harness({ hash = "#jenkins", api } = {}) {
  const statusBar = { className: "", innerHTML: "" };
  const doc = {
    activeElement: null,
    documentElement: { dataset: {} },
    getElementById: () => null,
  };
  const root = {
    ...eventTarget(),
    innerHTML: "",
    dataset: {},
    ownerDocument: doc,
    querySelector(selector) {
      if (selector === "[data-sse-status]" && this.innerHTML.includes("data-sse-status"))
        return statusBar;
      return null;
    },
  };
  const host = {
    ...eventTarget(),
    location: { hash, search: "" },
    localStorage: memoryStorage(),
    matchMedia: () => ({ matches: false }),
    history: {
      replaceState(_s, _t, url) {
        host.location.hash = url;
      },
    },
  };
  const app = mountMuse({
    root,
    host,
    api,
    storage: memoryStorage(),
    fetch: async () => ({ ok: false, status: 503, body: null }),
    now: () => Date.parse("2027-01-02T06:00:00.000Z"),
  });
  return { app, root, host };
}

function catalogApi({ delay = {}, builds } = {}) {
  const calls = [];
  const api = {
    calls,
    read: async () =>
      snapshot({
        project: { id: "test", repo: "test/repository", defaultBranch: "main" },
        capabilities: { importCi: true, trigger: true },
        integrations: {
          jenkins: {
            configured: true,
            sourceId: "src-1",
            jobName: "smallphone-unit-tests",
            sourceFingerprint: fingerprint("unit"),
            branch: "main",
          },
        },
      }),
    login: async () => snapshot(),
    logout: async () => {},
    clear() {},
    invalidateReads() {},
    mutateExisting: async (name, options) => {
      calls.push({ name, options });
      return { snapshot: snapshot() };
    },
    readExisting: async (name, options = {}) => {
      calls.push({ read: name, query: options.query });
      if (options.signal?.aborted) throw Object.assign(new Error("aborted"), { name: "AbortError" });
      if (name === "jenkinsJobsRead")
        return {
          state: "ready",
          items: liveJobs.map((jobName) => ({ jobName, sourceFingerprint: fingerprint(jobName) })),
        };
      if (name === "jenkinsBuildsRead") {
        const job = options.query?.job || "smallphone-unit-tests";
        if (delay[job]) await delay[job];
        if (options.signal?.aborted) throw Object.assign(new Error("aborted"), { name: "AbortError" });
        return (
          builds?.[job] || {
            jobName: job,
            sourceFingerprint: fingerprint(job),
            projectId: "test",
            items: [
              {
                number: job === "smallphone-deploy-sit" ? 22 : 11,
                timestampMs: Date.parse("2027-01-02T04:00:00.000Z"),
                building: false,
                result: "FAILURE",
                durationMs: 900,
                stagesState: "ready",
                stages: [{ id: "7", name: '<img src=x onerror=alert(1)>', status: "FAILED", durationMs: 900 }],
              },
            ],
          }
        );
      }
      if (name === "jenkinsRuntimeRead") return { view: "summary", queue: { state: "no-data", count: 0, items: [] }, nodes: { state: "unconfigured" } };
      if (name === "jenkinsBuildDetailRead")
        return {
          state: "ready",
          part: "logs",
          data: { text: "<script>alert(1)</script> token=abcd", truncated: false, bytes: 32 },
        };
      throw Object.assign(new Error("missing"), { status: 422 });
    },
    hub: async (method, ...args) => {
      calls.push({ hub: method, args });
      if (method === "jenkinsConsole")
        return {
          state: "ready",
          data: { text: "console password=hidden <b>x</b>", truncated: true, bytes: 12, truncateAt: 12, nextStart: 12 },
        };
      if (method === "jenkinsTrigger") return { outcome: "triggered" };
      return {};
    },
    superagent: async () => ({}),
  };
  return api;
}

test("risk labels cover the live catalog without hardcoding five jobs", () => {
  assert.equal(classifyJenkinsJob("smallphone-promote-prod").key, "prod");
  assert.equal(classifyJenkinsJob("healing-hub-release").key, "prod");
  assert.equal(classifyJenkinsJob("smallphone-deploy-sit").key, "deploy");
  for (const job of [
    "control-plane-build-validation",
    "smallphone-defect-pipeline",
    "smallphone-defect-repair",
    "smallphone-nightly",
    "smallphone-server-tests",
    "healing-hub-verify",
    "smallphone-unit-tests",
  ])
    assert.equal(classifyJenkinsJob(job).key, "verify");
  const model = jenkinsPageModel(
    { integrations: { jenkins: { configured: true } }, tasks: [] },
    {
      jobs: { value: { items: liveJobs.map((jobName) => ({ jobName })) } },
      feeds: {},
    },
    { jobName: "all" },
  );
  assert.equal(model.kpis.pipelines, 10);
});

test("jenkins page lists all catalog jobs and escapes stage names", async () => {
  const api = catalogApi();
  const { app, root } = harness({ api });
  await app.ready;
  await new Promise((resolve) => setTimeout(resolve, 40));
  for (const job of liveJobs) assert.match(root.innerHTML, new RegExp(job));
  assert.equal(root.innerHTML.includes("<img src=x onerror=alert(1)>"), false);
  assert.match(root.innerHTML, /全部流水线/);
  assert.match(root.innerHTML, /生产高风险/);
  app.dispose();
});

test("fast job switch discards the stale build list", async () => {
  let release;
  const pending = new Promise((resolve) => {
    release = resolve;
  });
  const api = catalogApi({
    delay: { "smallphone-unit-tests": pending },
    builds: {
      "smallphone-unit-tests": {
        jobName: "smallphone-unit-tests",
        items: [{ number: 11, timestampMs: 1, building: false, result: "SUCCESS", durationMs: 1, stagesState: "no-data", stages: [] }],
      },
      "smallphone-deploy-sit": {
        jobName: "smallphone-deploy-sit",
        items: [{ number: 22, timestampMs: 2, building: false, result: "FAILURE", durationMs: 1, stagesState: "no-data", stages: [] }],
      },
    },
  });
  const { app, root } = harness({ api });
  await app.ready;
  await new Promise((resolve) => setTimeout(resolve, 20));
  const first = root.fire("click", action("jenkins-job", { job: "smallphone-unit-tests" }));
  const second = root.fire("click", action("jenkins-job", { job: "smallphone-deploy-sit" }));
  release();
  await Promise.all([first, second]);
  await new Promise((resolve) => setTimeout(resolve, 40));
  assert.match(root.innerHTML, /#22/);
  assert.doesNotMatch(root.innerHTML, /smallphone-unit-tests[\s\S]*#11/);
  app.dispose();
});

test("high-risk confirm cancel does not trigger and console fallback stays escaped", async () => {
  const api = catalogApi();
  const { app, root } = harness({ api });
  await app.ready;
  await new Promise((resolve) => setTimeout(resolve, 40));
  await root.fire("click", action("jenkins-trigger-ask", { job: "smallphone-promote-prod" }));
  assert.match(root.innerHTML, /生产高风险二次确认/);
  assert.equal(api.calls.some((call) => call.hub === "jenkinsTrigger"), false);
  await root.fire("click", action("jenkins-trigger-cancel"));
  assert.equal(api.calls.some((call) => call.hub === "jenkinsTrigger"), false);
  await root.fire("click", action("jenkins-logs", { job: "smallphone-unit-tests", number: "11", ts: String(Date.parse("2027-01-02T04:00:00.000Z")) }));
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.equal(root.innerHTML.includes("<script>alert(1)</script>"), false);
  app.dispose();
});

test("import from a failed row locks requestId and sends jobName", async () => {
  let writes = 0;
  let release;
  const pending = new Promise((resolve) => {
    release = resolve;
  });
  const api = catalogApi();
  api.mutateExisting = async (name, options) => {
    writes += 1;
    api.calls.push({ name, options });
    await pending;
    return { snapshot: snapshot() };
  };
  const { app, root } = harness({ api });
  await app.ready;
  await new Promise((resolve) => setTimeout(resolve, 40));
  const button = action("jenkins-import-build", { job: "smallphone-unit-tests", number: "11" });
  const first = root.fire("click", button);
  const second = root.fire("click", button);
  await Promise.resolve();
  assert.equal(writes, 1);
  const body = api.calls.find((call) => call.name === "jenkinsImport").options.body;
  assert.equal(body.jobName, "smallphone-unit-tests");
  assert.equal(body.buildNumber, 11);
  assert.equal(body.requestId.length > 8, true);
  release();
  await Promise.all([first, second]);
  app.dispose();
});
