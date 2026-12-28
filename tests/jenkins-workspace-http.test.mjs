import assert from "node:assert/strict";
import { channel } from "node:diagnostics_channel";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import * as browser from "../apps/console/public/v20/api/contract.generated.js";
import { existingOperations } from "../packages/contract/src/console-p1.mjs";
import { validateExisting } from "../packages/contract/src/validate.mjs";
import { createV20Hub } from "./helpers/v20-hub.mjs";

const buildsPath = "/api/healing/workbench/jenkins-builds";
const detailPath = "/api/healing/workbench/jenkins-build-detail";
const runtimePath = "/api/healing/workbench/jenkins-runtime";
const stagesPath = "/api/healing/workbench/jenkins-stages";
const snapshotPath = "/api/healing/snapshot";
const time = Date.parse("2026-11-29T10:00:00.000Z");
const timestamp = time - 20_000;
const commit = "a".repeat(40);
const projectId = "your-project-id";
const config = {
  enabled: true,
  sourceId: "ci",
  generation: "1",
  baseUrl: "https://ci.example/jenkins/",
  jobSegments: ["folder", "test build"],
  repo: "owner/repo-name",
  branch: "main",
  scmBranch: "origin/main",
  scmRemoteUrls: ["https://git.example/owner/repo-name.git"],
  usernameEnv: "TEST_CI_USER",
  tokenEnv: "TEST_CI_TOKEN",
};
const jobName = "folder/test build";
const jobPath = "/jenkins/job/folder/job/test%20build/";
const jobUrl = new URL(jobPath, config.baseUrl).href;
const queuePath = "/jenkins/queue/api/json";
const nodesPath = "/jenkins/computer/api/json";
const buildsTree = "builds[number,building,result,timestamp,duration]{0,6}";
const windowTree = "builds[number,timestamp]{0,6}";
const reportTree = "totalCount,failCount,skipCount";
const queueTree =
  "items[id,task[url],inQueueSince,blocked,buildable,stuck]{0,51}";
const visibleBuilds = [
  {
    number: 41,
    timestamp: timestamp - 1000,
    building: false,
    result: "FAILURE",
    duration: 932,
  },
  { number: 42, timestamp, building: true, result: null, duration: null },
];
const stage = (id, name, status = "SUCCESS") => ({
  id,
  name,
  status,
  durationMillis: 30,
  _links: { self: { href: `/execution/node/${id}/wfapi/describe` } },
});
const runs = [
  { id: "41", stages: [stage("7", "Test", "FAILED")] },
  { id: "99", stages: [stage("7", "Outside the build window")] },
  {
    id: "42",
    stages: [stage("7", "Checkout"), stage("9", "Build", "IN_PROGRESS")],
  },
];
const buildRevision = {
  SHA1: commit,
  branch: [{ name: "origin/main", SHA1: commit }],
};
function buildData(number) {
  return {
    number,
    timestamp: number === 42 ? timestamp : timestamp - 1000,
    building: false,
    result: "FAILURE",
    actions: [
      {
        _class: "hudson.plugins.git.util.BuildData",
        remoteUrls: config.scmRemoteUrls,
        lastBuiltRevision: buildRevision,
        buildsByBranchName: {
          "origin/main": {
            buildNumber: number,
            revision: buildRevision,
            marked: buildRevision,
          },
        },
      },
      {
        _class: "fixture-parameters",
        parameters: [{ name: "SECRET", value: "private-value" }],
      },
    ],
    artifacts: [
      { fileName: "checks.json", relativePath: "private/path/checks.json" },
    ],
  };
}

function upstream({ path, tree }) {
  if (path === jobPath + "api/json") {
    if (tree === "lastStableBuild[number,building,result,timestamp,duration]")
      return Response.json({ lastStableBuild: null });
    if (tree === buildsTree || tree === windowTree)
      return Response.json({ builds: visibleBuilds });
    if (tree === "lastCompletedBuild[number,building,result]")
      return Response.json({ lastCompletedBuild: visibleBuilds[0] });
  }
  if (path === jobPath + "wfapi/runs") return Response.json(runs);
  if (path === jobPath + "42/api/json") return Response.json(buildData(42));
  if (path === jobPath + "41/api/json") return Response.json(buildData(41));
  if (path === jobPath + "42/wfapi/describe") return Response.json(runs[2]);
  if (path === jobPath + "42/execution/node/7/wfapi/describe")
    return Response.json({ stageFlowNodes: [{ id: "8", name: "Shell Script" }] });
  if (path === jobPath + "42/execution/node/8/wfapi/log")
    return Response.json({ nodeId: "8", length: 5, hasMore: false, text: '<span class="timestamp">x</span>hello' });
  if (path === jobPath + "41/wfapi/describe") return Response.json(runs[0]);
  if (path === jobPath + "42/testReport/api/json")
    return Response.json({
      totalCount: 8,
      failCount: 1,
      skipCount: 2,
      suites: ["fixture-private-suite"],
    });
  if (path === queuePath) return Response.json({ items: [] });
  if (path === nodesPath) return Response.json({ computer: [] });
  assert.fail(`Unexpected Jenkins read ${path} ${tree}`);
}

async function connected(
  t,
  { jenkins = { ...config }, respond = upstream, clock = () => time } = {},
) {
  const calls = [];
  const env = { TEST_CI_USER: "fixture-user", TEST_CI_TOKEN: "fixture-token" };
  const hub = await createV20Hub(t, {
    clock,
    integrationsConfig: { jenkins },
    integrationsEnv: env,
    integrationsFetch: (url, options) => {
      const target = new URL(url);
      assert.equal(target.origin, new URL(jenkins.baseUrl).origin);
      assert.equal(options.method, "GET");
      assert.equal(options.redirect, "error");
      assert.equal(
        options.headers.Authorization,
        "Basic " +
          Buffer.from(`${env.TEST_CI_USER}:${env.TEST_CI_TOKEN}`).toString(
            "base64",
          ),
      );
      const call = {
        path: target.pathname,
        tree: target.searchParams.get("tree"),
        signal: options.signal,
      };
      calls.push(call);
      return respond(call);
    },
  });
  const { cookie, csrf, body } = await hub.login();
  const source = body.snapshot.integrations.jenkins.sourceFingerprint;
  const get = (path, options = {}) =>
    hub.request(path, {
      ...options,
      headers: { Cookie: cookie, ...options.headers },
    });
  const detail = (part, options = {}) => {
    const query = new URLSearchParams({
      projectId,
      source,
      number: "42",
      timestampMs: String(timestamp),
      part,
    });
    for (const [key, value] of Object.entries(options)) {
      if (value === null) query.delete(key);
      else query.set(key, String(value));
    }
    return detailPath + "?" + query;
  };
  return { ...hub, get, source, detail, calls, csrf, env, cookie };
}

async function read(hub, path, operation) {
  const response = await hub.get(path);
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("cache-control"), "no-store");
  const value = await response.json();
  assert.deepEqual(
    browser.validateExisting(operation, value),
    validateExisting(operation, value),
  );
  assert.equal(value.projectId, projectId);
  assert.equal(value.sourceFingerprint, hub.source);
  assert.equal(new Date(value.observedAt).toISOString(), value.observedAt);
  return value;
}

const list = (hub) => read(hub, buildsPath, "jenkinsBuildsRead");
const selected = (hub, part, options) =>
  read(hub, hub.detail(part, options), "jenkinsBuildDetailRead");
const runtime = (hub, view) =>
  read(hub, runtimePath + "?view=" + view, "jenkinsRuntimeRead");
const paths = ({ calls }) => calls.map(({ path }) => path);

test("registry exposes three authenticated, read-only Jenkins operations in both contracts", () => {
  for (const [operation, path] of [
    ["jenkinsBuildsRead", buildsPath],
    ["jenkinsBuildDetailRead", detailPath],
    ["jenkinsRuntimeRead", runtimePath],
  ]) {
    assert.deepEqual(existingOperations[operation], {
      method: "GET",
      path,
      route: path.slice(12),
      auth: "management-session",
      response: path.split("/").at(-1),
    });
    assert.equal(browser.existingPath(operation), path);
    assert.throws(() => validateExisting(operation, {}), {
      code: "INVALID_RESPONSE",
    });
    assert.throws(() => browser.validateExisting(operation, {}), {
      code: "INVALID_RESPONSE",
    });
  }
  assert.equal(browser.existingPath("jenkinsStagesRead"), stagesPath);
  assert.equal(existingOperations.jenkinsImport.method, "POST");
});

test("HTTP authenticates and rejects methods and invalid selectors before transport", async (t) => {
  const hub = await connected(t);
  for (const path of [
    buildsPath + "?url=https://outside.example/",
    hub.detail("report"),
    runtimePath + "?view=nodes",
  ]) {
    assert.equal((await hub.request(path, { method: "POST" })).status, 401);
    assert.equal(
      (
        await hub.request(path, {
          headers: { Authorization: `Bearer ${hub.workerToken}` },
        })
      ).status,
      401,
    );
    const denied = await hub.get(path, { method: "POST" });
    assert.equal(denied.status, 405);
    assert.equal(denied.headers.get("allow"), "GET");
  }
  for (const path of [
    buildsPath + "?job=another",
    runtimePath,
    runtimePath + "?view=all",
    runtimePath + "?view=queue&view=queue",
    runtimePath + "?view=queue&url=https://example.invalid/",
    hub.detail("report", { url: "https://example.invalid/" }),
    hub.detail("report") + "&number=42",
    hub.detail("report", { number: "042" }),
    hub.detail("report", { number: "9007199254740992" }),
    hub.detail("report", { timestampMs: "-1" }),
    hub.detail("report", { timestampMs: "1.5" }),
    hub.detail("report", { source: "ci" }),
    hub.detail("report", { projectId: null }),
    hub.detail("report", { stageId: "7" }),
    hub.detail("raw"),
    hub.detail("logs"),
    hub.detail("logs", { stageId: "not>a-stage" }),
    hub.detail("logs", { stageId: "a".repeat(81) }),
  ])
    assert.equal((await hub.get(path)).status, 400, path);
  assert.equal(
    (
      await hub.get("/api/healing/session", {
        method: "DELETE",
        headers: { "X-Heal-Csrf": hub.csrf, Origin: hub.base },
      })
    ).status,
    200,
  );
  assert.equal((await hub.get(buildsPath)).status, 401);
  assert.deepEqual(hub.calls, []);
});

test("build and stage rows intersect only on the fixed Job's build window", async (t) => {
  const hub = await connected(t);
  const response = await list(hub);
  assert.deepEqual(response, {
    projectId,
    sourceFingerprint: hub.source,
    observedAt: new Date(time).toISOString(),
    state: "ready",
    jobName,
    items: [
      {
        number: 42,
        eventId: "dd912671ad35b6bd0aedf55a2455f7d30bc6a82438184127281294b08dbab912",
        timestampMs: timestamp,
        building: true,
        result: null,
        durationMs: null,
        stagesState: "ready",
        stages: [
          { id: "7", name: "Checkout", status: "SUCCESS", durationMs: 30 },
          { id: "9", name: "Build", status: "IN_PROGRESS", durationMs: 30 },
        ],
      },
      {
        number: 41,
        eventId: "31aec98fbb92475bdafbf9eaa08b6c4af421b8aecf3f2821f70a08b4817cc241",
        timestampMs: timestamp - 1000,
        building: false,
        result: "FAILURE",
        durationMs: 932,
        stagesState: "ready",
        stages: [{ id: "7", name: "Test", status: "FAILED", durationMs: 30 }],
      },
    ],
  });
  assert.deepEqual(
    hub.calls.map(({ path, tree }) => [path, tree]),
    [
      [jobPath + "api/json", buildsTree],
      [jobPath + "wfapi/runs", null],
    ],
  );
  assert.equal(hub.calls[0].signal, hub.calls[1].signal);
});

test("ambiguous stage IDs invalidate only their own build's stage evidence", async (t) => {
  const hub = await connected(t, {
    respond(call) {
      return call.path.endsWith("wfapi/runs")
        ? Response.json([
            runs[0],
            { id: 42, stages: [stage("7", "first"), stage(7, "second")] },
          ])
        : upstream(call);
    },
  });
  const response = await list(hub);
  assert.equal(response.state, "partial");
  assert.deepEqual(
    response.items.map(({ number, stagesState, stages }) => [
      number,
      stagesState,
      stages.length,
    ]),
    [
      [42, "upstream-error", 0],
      [41, "ready", 1],
    ],
  );
});

test("an empty build window needs no stage feed and stage denial preserves visible builds", async (t) => {
  const empty = await connected(t, {
    respond: () => Response.json({ builds: [] }),
  });
  assert.equal((await list(empty)).state, "no-data");
  assert.deepEqual(paths(empty), [jobPath + "api/json"]);
  const denied = await connected(t, {
    respond: (call) =>
      call.path.endsWith("wfapi/runs")
        ? new Response(null, { status: 403 })
        : upstream(call),
  });
  const response = await list(denied);
  assert.equal(response.state, "partial");
  assert.deepEqual(
    response.items.map(({ number, stagesState }) => [number, stagesState]),
    [
      [42, "forbidden"],
      [41, "forbidden"],
    ],
  );
});

for (const [part, extraPaths, expectedState, expectedData] of [
  ["logs", ["wfapi/describe", "execution/node/7/wfapi/describe", "execution/node/8/wfapi/log"], "ready",
    { text: "[Shell Script]\nhello", truncated: false, bytes: 20 }],
  [
    "report",
    ["testReport/api/json"],
    "ready",
    { totalCount: 8, failCount: 1, skipCount: 2 },
  ],
  ["artifacts", [], "ready", { names: ["checks.json"] }],
  ["parameters", [], "ready", null],
])
  test(`${part} uses one bounded reader and the documented cold and warm request budgets`, async (t) => {
    const hub = await connected(t);
    const options = part === "logs" ? { stageId: "7" } : {};
    const cold = await selected(hub, part, options);
    assert.deepEqual(cold, {
      projectId,
      sourceFingerprint: hub.source,
      observedAt: new Date(time).toISOString(),
      state: expectedState,
      buildNumber: 42,
      timestampMs: timestamp,
      stageId: options.stageId ?? null,
      part,
      ...(part === "logs" ? { stageFinished: true } : {}),
      metadata:
        part === "parameters"
          ? { jobName, branch: "origin/main", commitSha: commit }
          : null,
      data: expectedData,
    });
    const numbered = [
      jobPath + "42/api/json",
      ...extraPaths.map((extra) => jobPath + "42/" + extra),
    ];
    assert.deepEqual(paths(hub), [jobPath + "api/json", ...numbered]);
    assert.equal(hub.calls[0].tree, windowTree);
    assert.equal(new Set(hub.calls.map(({ signal }) => signal)).size, 1);
    const tree = hub.calls[1].tree;
    assert.ok(tree.includes("number,timestamp"));
    if (part === "artifacts")
      assert.match(tree, /^number,timestamp,artifacts\[fileName\]\{0,\d+\}$/);
    else if (part === "parameters") {
      assert.match(tree, /^number,timestamp,actions\[/);
      assert.match(tree, /remoteUrls.*lastBuiltRevision.*buildsByBranchName/);
      assert.doesNotMatch(tree, /parameters|\*/);
    } else assert.equal(tree, "number,timestamp");
    if (part === "report") assert.equal(hub.calls[2].tree, reportTree);
    if (part === "logs") {
      assert.equal(hub.calls.length, 5);
      assert.equal(hub.calls[2].tree, null);
    }
    hub.calls.length = 0;
    assert.deepEqual(await selected(hub, part, options), cold);
    assert.deepEqual(paths(hub), numbered);
  });

test("detail verifies the current project, source, recent window, timestamp and selected stage", async (t) => {
  const jenkins = { ...config };
  let changedTimestamp = false;
  const hub = await connected(t, {
    jenkins,
    respond: (call) =>
      changedTimestamp && call.path === jobPath + "42/api/json"
        ? Response.json({ ...buildData(42), timestamp: timestamp + 1 })
        : upstream(call),
  });
  for (const options of [
    { projectId: "other-project" },
    { source: "f".repeat(64) },
  ]) {
    assert.equal((await hub.get(hub.detail("report", options))).status, 409);
  }
  assert.deepEqual(hub.calls, []);
  assert.equal(
    (await hub.get(hub.detail("report", { number: 99 }))).status,
    409,
  );
  assert.deepEqual(paths(hub), [jobPath + "api/json"]);
  hub.calls.length = 0;
  assert.equal(
    (await hub.get(hub.detail("report", { timestampMs: timestamp + 1 })))
      .status,
    409,
  );
  assert.deepEqual(hub.calls, []);
  assert.equal(
    (
      await hub.get(
        hub.detail("logs", {
          stageId: "9",
          number: 41,
          timestampMs: timestamp - 1000,
        }),
      )
    ).status,
    409,
  );
  assert.deepEqual(paths(hub), [
    jobPath + "41/api/json",
    jobPath + "41/wfapi/describe",
  ]);
  hub.calls.length = 0;
  changedTimestamp = true;
  assert.equal((await hub.get(hub.detail("report"))).status, 409);
  assert.deepEqual(paths(hub), [jobPath + "42/api/json"]);
  hub.calls.length = 0;
  jenkins.baseUrl = "https://new-ci.example/jenkins/";
  assert.equal((await hub.get(hub.detail("report"))).status, 409);
  assert.deepEqual(hub.calls, []);
});

test("log samples carry known active or terminal stage status through the existing bounded read", async (t) => {
  let observed = "IN_PROGRESS";
  const hub = await connected(t, { respond(call) {
    if (call.path === jobPath + "42/wfapi/describe")
      return Response.json({ id: "42", stages: [stage("7", "Build", observed)] });
    return upstream(call);
  } });
  const sample = () => selected(hub, "logs", { stageId: "7" });
  assert.equal((await sample()).stageFinished, false);
  observed = "FAILED";
  assert.equal((await sample()).stageFinished, true);
  observed = "UNKNOWN";
  assert.equal(Object.hasOwn(await sample(), "stageFinished"), false);
  const report = await selected(hub, "report");
  for (const validate of [validateExisting, browser.validateExisting]) {
    assert.throws(() => validate("jenkinsBuildDetailRead", { ...report, stageFinished: true }),
      { code: "INVALID_RESPONSE" });
  }
});

test("list anchors detail windows for 15 seconds and credential rotation fences cached windows", async (t) => {
  let now = time;
  const hub = await connected(t, { clock: () => now });
  await list(hub);
  hub.calls.length = 0;
  now += 14_999;
  await selected(hub, "artifacts");
  assert.deepEqual(paths(hub), [jobPath + "42/api/json"]);
  hub.calls.length = 0;
  now++;
  await selected(hub, "artifacts");
  assert.deepEqual(paths(hub), [jobPath + "api/json", jobPath + "42/api/json"]);
  hub.calls.length = 0;
  hub.env.TEST_CI_TOKEN = "rotated-fixture-token";
  await selected(hub, "artifacts");
  assert.deepEqual(paths(hub), [jobPath + "api/json", jobPath + "42/api/json"]);
  hub.calls.length = 0;
  delete hub.env.TEST_CI_TOKEN;
  assert.equal((await selected(hub, "artifacts")).state, "unconfigured");
  assert.deepEqual(hub.calls, []);
});

test("the window cache retains at most four source bindings", async (t) => {
  const jenkins = { ...config };
  const hub = await connected(t, { jenkins });
  for (let i = 1; i <= 5; i++) {
    jenkins.generation = String(i);
    const snapshot = await (await hub.get(snapshotPath)).json();
    const source = snapshot.integrations.jenkins.sourceFingerprint;
    assert.equal(
      (await hub.get(hub.detail("artifacts", { source }))).status,
      200,
    );
  }
  jenkins.generation = "1";
  hub.calls.length = 0;
  await selected(hub, "artifacts");
  assert.deepEqual(paths(hub), [jobPath + "api/json", jobPath + "42/api/json"]);
});

test("reports distinguish missing collection, explicit zero and upstream permission without expiring Hub login", async (t) => {
  let responseStatus = 404;
  let cancelled = 0;
  const hub = await connected(t, {
    respond(call) {
      if (call.path.includes("testReport")) {
        if (responseStatus === 200)
          return Response.json({ totalCount: 0, failCount: 0, skipCount: 0 });
        return new Response(
          new ReadableStream(
            {
              pull() {
                assert.fail("Jenkins error body was read");
              },
              cancel() {
                cancelled++;
              },
            },
            { highWaterMark: 0 },
          ),
          { status: responseStatus },
        );
      }
      if (call.tree?.startsWith("lastCompletedBuild"))
        return new Response("fixture-private-error", { status: 401 });
      return upstream(call);
    },
  });
  const missing = await selected(hub, "report");
  assert.equal(missing.state, "not-collected");
  assert.equal(missing.data, null);
  for (responseStatus of [401, 403]) {
    const forbidden = await selected(hub, "report");
    assert.equal(forbidden.state, "forbidden");
    assert.equal(forbidden.data, null);
    assert.equal((await hub.get(snapshotPath)).status, 200);
  }
  assert.equal(cancelled, 3);
  responseStatus = 200;
  assert.deepEqual((await selected(hub, "report")).data, {
    totalCount: 0,
    failCount: 0,
    skipCount: 0,
  });
  const legacy = await hub.get(stagesPath);
  assert.equal(legacy.status, 502);
  assert.equal((await legacy.json()).error.code, "UPSTREAM_UNAVAILABLE");
});

test("detail projects only safe file names and requires the existing SCM proof", async (t) => {
  let build = {
    ...buildData(42),
    artifacts: [
      { fileName: "checks.json", relativePath: "private/checks.json" },
      { fileName: "nested/another.json" },
      { fileName: ".." },
      { fileName: "odd%20file" },
    ],
    actions: [buildData(42).actions[0], buildData(42).actions[0]],
  };
  const hub = await connected(t, {
    respond: (call) =>
      call.path === jobPath + "42/api/json"
        ? Response.json(build)
        : upstream(call),
  });
  const files = await selected(hub, "artifacts");
  assert.equal(files.state, "partial");
  assert.deepEqual(files.data, { names: ["checks.json"] });
  assert.deepEqual((await selected(hub, "parameters")).metadata, {
    jobName,
    branch: null,
    commitSha: null,
  });
  build = { ...build, artifacts: [] };
  assert.equal((await selected(hub, "artifacts")).state, "no-data");
  delete build.artifacts;
  assert.equal((await selected(hub, "artifacts")).state, "upstream-error");
});

test("misconfigured or unavailable sources never yield misleading empty data or reusable errors", async (t) => {
  for (const jenkins of [
    null,
    { ...config, repo: "another/repo" },
    { ...config, branch: "release" },
  ]) {
    const hub = await connected(t, { jenkins });
    assert.equal((await list(hub)).state, "unconfigured");
    const summary = await runtime(hub, "summary");
    assert.equal(summary.queue.state, "unconfigured");
    assert.equal(summary.nodes.state, "unconfigured");
    assert.deepEqual(hub.calls, []);
  }
  let failure;
  const hub = await connected(t, {
    respond: (call) => (failure ? failure() : upstream(call)),
  });
  await list(hub);
  for (const [result, state] of [
    [() => new Response(null, { status: 401 }), "forbidden"],
    [() => new Response(null, { status: 403 }), "forbidden"],
    [() => new Response(null, { status: 404 }), "upstream-error"],
    [
      () => Response.redirect(new URL(jobPath + "another", config.baseUrl)),
      "upstream-error",
    ],
    [() => new Response("x".repeat(262_145)), "upstream-error"],
    [() => Response.json({}), "upstream-error"],
  ]) {
    failure = result;
    hub.calls.length = 0;
    const response = await list(hub);
    assert.equal(response.state, state);
    assert.deepEqual(response.items, []);
    assert.deepEqual(paths(hub), [jobPath + "api/json"]);
  }
  failure = null;
  hub.calls.length = 0;
  await selected(hub, "artifacts");
  assert.deepEqual(paths(hub), [jobPath + "api/json", jobPath + "42/api/json"]);
});

test(
  "an exhausted five-second cold-window read cannot start a numbered build read",
  { timeout: 8_000 },
  async (t) => {
    const hub = await connected(t, {
      respond: (call) =>
        new Promise((resolve) => {
          call.signal.addEventListener("abort", () => resolve(upstream(call)), {
            once: true,
          });
        }),
    });
    const start = performance.now();
    assert.equal((await selected(hub, "parameters")).state, "upstream-error");
    assert.ok(performance.now() - start >= 4900);
    assert.deepEqual(paths(hub), [jobPath + "api/json"]);
    assert.ok(hub.calls[0].signal.aborted);
  },
);

const queueRow = (id, flags = {}, url = jobUrl) => ({
  id,
  task: { url, name: "fixture-private-task" },
  inQueueSince: timestamp,
  blocked: false,
  stuck: false,
  buildable: false,
  why: "fixture-private-reason",
  ...flags,
});

test("queue projects only this Job and uses explicit waiting classifications", async (t) => {
  const hub = await connected(t, {
    respond: () =>
      Response.json({
        items: [
          queueRow(1, { blocked: true, stuck: true, buildable: true }),
          queueRow(2, { stuck: true, buildable: true }, jobPath),
          queueRow(3, { buildable: true, inQueueSince: time + 1 }),
          queueRow(4),
          queueRow(5, {}, jobUrl + "weekly/"),
          queueRow(6, {}, "https://other.example" + jobPath),
        ],
      }),
  });
  const response = await runtime(hub, "queue");
  assert.deepEqual(response.queue, {
    state: "ready",
    count: 4,
    items: [
      { id: 1, enteredAtMs: timestamp, kind: "blocked" },
      { id: 2, enteredAtMs: timestamp, kind: "stuck" },
      { id: 3, enteredAtMs: null, kind: "waiting" },
      { id: 4, enteredAtMs: timestamp, kind: "unknown" },
    ],
  });
  assert.equal(response.nodes, null);
  assert.deepEqual(
    hub.calls.map(({ path, tree }) => [path, tree]),
    [[queuePath, queueTree]],
  );
});

test("queue empty, unattributed entries and truncated coverage report different states", async (t) => {
  let items = [];
  const hub = await connected(t, { respond: () => Response.json({ items }) });
  assert.deepEqual((await runtime(hub, "queue")).queue, {
    state: "no-data",
    count: 0,
    items: [],
  });
  items = [queueRow(4, {}, "https://ci.example/jenkins/job/other/")];
  assert.deepEqual((await runtime(hub, "queue")).queue, {
    state: "no-data",
    count: 0,
    items: [],
  });
  items = [queueRow(4, {}, null)];
  assert.deepEqual((await runtime(hub, "queue")).queue, {
    state: "partial",
    count: null,
    items: [],
  });
  items = Array.from({ length: 51 }, (_, i) => queueRow(i + 1));
  const response = (await runtime(hub, "queue")).queue;
  assert.equal(response.state, "partial");
  assert.equal(response.count, null);
  assert.equal(response.items.length, 50);
});

const nodeRow = (displayName, executors, flags = {}) => ({
  displayName,
  offline: false,
  temporarilyOffline: false,
  acceptingTasks: true,
  numExecutors: executors.length,
  executors,
  oneOffExecutors: [{ idle: false }],
  ...flags,
});
const busy = (url, number) => ({
  idle: false,
  currentExecutable: { number, url, name: "fixture-private-build" },
});
const idle = { idle: true, currentExecutable: null };

test("node capacity is opt-in and summary reads only the queue when disabled", async (t) => {
  const hub = await connected(t, {
    respond: () => Response.json({ items: [queueRow(1)] }),
  });
  assert.deepEqual(await runtime(hub, "nodes"), {
    projectId,
    sourceFingerprint: hub.source,
    observedAt: new Date(time).toISOString(),
    view: "nodes",
    queue: null,
    nodes: { state: "unconfigured", busy: null, total: null, items: [] },
  });
  assert.deepEqual(hub.calls, []);
  const summary = await runtime(hub, "summary");
  assert.deepEqual(summary.queue, { state: "ready", count: 1, items: [] });
  assert.equal(summary.nodes.state, "unconfigured");
  assert.deepEqual(paths(hub), [queuePath]);
});

test("approved nodes expose anonymous capacity and only this Job's busy build numbers", async (t) => {
  const hub = await connected(t, {
    jenkins: { ...config, runtimeProjection: "capacity" },
    respond: (call) =>
      call.path !== nodesPath
        ? upstream(call)
        : Response.json({
            computer: [
              nodeRow("z-fixture-draining", [idle], { offline: true }),
              nodeRow("a-fixture-online", [
                busy(jobUrl + "42/", 42),
                busy("https://ci.example/jenkins/job/other/987/", 987),
                idle,
              ]),
              nodeRow("b-fixture-fenced", [idle], { acceptingTasks: false }),
            ],
          }),
  });
  const result = await runtime(hub, "nodes");
  assert.deepEqual(result.nodes, {
    state: "ready",
    busy: 2,
    total: 3,
    items: [
      {
        label: "节点 1",
        state: "online",
        slots: [
          { state: "busy", buildNumber: 42 },
          { state: "busy", buildNumber: null },
          { state: "idle", buildNumber: null },
        ],
      },
      {
        label: "节点 2",
        state: "not-accepting",
        slots: [{ state: "unavailable", buildNumber: null }],
      },
      {
        label: "节点 3",
        state: "offline",
        slots: [{ state: "unavailable", buildNumber: null }],
      },
    ],
  });
  assert.equal(result.queue, null);
  assert.deepEqual(paths(hub), [nodesPath]);
  const tree = hub.calls[0].tree;
  assert.match(
    tree,
    /executors\[idle,currentExecutable\[number,url\]\]\{0,51\}\]\{0,21\}$/,
  );
  assert.doesNotMatch(tree, /oneOff|description|\*/);
  hub.calls.length = 0;
  const summary = await runtime(hub, "summary");
  assert.deepEqual(summary.nodes, {
    state: "ready",
    busy: 2,
    total: 3,
    items: [],
  });
  assert.deepEqual(summary.queue, { state: "no-data", count: 0, items: [] });
  assert.deepEqual(paths(hub).sort(), [nodesPath, queuePath].sort());
  assert.equal(hub.calls[0].signal, hub.calls[1].signal);
});

test("a node read cannot return capacity after its approval is withdrawn", async (t) => {
  let release, entered;
  const held = new Promise((resolve) => {
    release = resolve;
  });
  const pendingTransport = new Promise((resolve) => {
    entered = resolve;
  });
  const jenkins = { ...config, runtimeProjection: "capacity" };
  const hub = await connected(t, {
    jenkins,
    respond: async () => {
      entered();
      await held;
      return Response.json({ computer: [nodeRow("fixture", [idle])] });
    },
  });
  const pending = hub.get(runtimePath + "?view=nodes");
  try {
    await Promise.race([
      pendingTransport,
      pending.then((response) =>
        assert.fail(`Read ended before transport: ${response.status}`),
      ),
    ]);
    delete jenkins.runtimeProjection;
    assert.equal((await runtime(hub, "nodes")).nodes.state, "unconfigured");
    release();
    assert.equal((await pending).status, 409);
    assert.deepEqual(paths(hub), [nodesPath]);
  } finally {
    release();
  }
});

test("a real Jenkins computer payload without acceptingTasks still yields authoritative capacity", async (t) => {
  const row = nodeRow("fixture-online", [busy(jobUrl + "42/", 42), idle]);
  delete row.acceptingTasks;
  const hub = await connected(t, {
    jenkins: { ...config, runtimeProjection: "capacity" },
    respond: () => Response.json({ computer: [row] }),
  });
  assert.deepEqual((await runtime(hub, "nodes")).nodes, {
    state: "ready",
    busy: 1,
    total: 2,
    items: [
      {
        label: "节点 1",
        state: "online",
        slots: [
          { state: "busy", buildNumber: 42 },
          { state: "idle", buildNumber: null },
        ],
      },
    ],
  });
});

test("incomplete nodes or slot coverage never produces an authoritative capacity total", async (t) => {
  let computer;
  const hub = await connected(t, {
    jenkins: { ...config, runtimeProjection: "capacity" },
    respond: () => Response.json({ computer }),
  });
  for (computer of [
    Array.from({ length: 21 }, (_, i) => nodeRow(`fixture-${i}`, [])),
    [
      nodeRow(
        "fixture",
        Array.from({ length: 51 }, () => idle),
      ),
    ],
    [nodeRow("fixture", [idle], { numExecutors: 2 })],
    [nodeRow("fixture", [idle], { temporarilyOffline: null })],
  ]) {
    const { nodes } = await runtime(hub, "nodes");
    assert.equal(nodes.state, "partial");
    assert.equal(nodes.total, null);
    assert.equal(nodes.busy, null);
    assert.ok(
      nodes.items.length <= 20 &&
        nodes.items.every(({ slots }) => slots.length <= 50),
    );
  }
  computer = [];
  assert.deepEqual((await runtime(hub, "nodes")).nodes, {
    state: "no-data",
    total: 0,
    busy: 0,
    items: [],
  });
});

test("at most three different reads run together while identical requests join", { timeout: 10000 }, async (t) => {
  let release, admit;
  const held = new Promise((resolve) => {
    release = resolve;
  });
  const admitted = new Promise((resolve) => {
    admit = resolve;
  });
  const hub = await connected(t, {
    jenkins: { ...config, runtimeProjection: "capacity" },
    respond: async (call) => {
      if (hub.calls.length === 3) admit();
      await held;
      return upstream(call);
    },
  });
  const pending = [
    hub.get(buildsPath),
    hub.get(runtimePath + "?view=queue"),
    hub.get(runtimePath + "?view=nodes"),
  ];
  try {
    await Promise.race([
      admitted,
      ...pending.map(async (read) =>
        assert.fail(`Read returned ${(await read).status} before admission`),
      ),
    ]);
    const events = channel("healing.jenkins.workspace.join");
    const joinedRead = new Promise((resolve) => {
      const onJoin = (operation) => resolve(operation);
      events.subscribe(onJoin);
      t.after(() => events.unsubscribe(onJoin));
    });
    const joined = hub.get(buildsPath);
    assert.equal(await Promise.race([joinedRead, joined]), "jenkinsBuildsRead");
    const limited = await hub.get(runtimePath + "?view=summary");
    assert.equal(limited.status, 429);
    assert.match(limited.headers.get("retry-after"), /^[1-9]\d*$/);
    assert.equal(hub.calls.length, 3);
    release();
    for (const result of await Promise.all([...pending, joined]))
      assert.equal(result.status, 200);
    assert.equal(
      paths(hub).filter((path) => path === jobPath + "api/json").length,
      1,
    );
  } finally {
    release();
  }
});

test("HTTP build number mismatch leaves no Git warning or replay receipt", async (t) => {
  let number = 42;
  const hub = await connected(t, {
    respond: () => Response.json(buildData(number)),
    clock: () => time + 86_400_000,
  });
  const send = () =>
    hub.get(existingOperations.jenkinsImport.path, {
      method: "POST",
      body: {
        sourceId: config.sourceId,
        buildNumber: 41,
        requestId: "wrong-number",
      },
      headers: { "X-Heal-Csrf": hub.csrf, Origin: hub.base },
    });
  const before = await (await hub.get(snapshotPath)).json();
  const rejected = await send();
  assert.equal(rejected.status, 502);
  assert.equal((await rejected.json()).error.code, "BUILD_NUMBER_MISMATCH");
  const after = await (await hub.get(snapshotPath)).json();
  assert.equal(after.revision, before.revision);
  assert.deepEqual(after.activity, before.activity);
  number = 41;
  const retry = await send();
  assert.equal(retry.status, 200);
  assert.equal((await retry.json()).outcome, "ignored");
  assert.equal(hub.calls.length, 2);
});

test("HTTP replays an expired import without a task or a second Jenkins read", async (t) => {
  const hub = await connected(t, {
    clock: () => time + 86_400_000,
    respond: (call) =>
      hub.calls.length === 1
        ? upstream(call)
        : new Response(null, { status: 503 }),
  });
  const send = () =>
    hub.get(existingOperations.jenkinsImport.path, {
      method: "POST",
      body: {
        sourceId: config.sourceId,
        buildNumber: 41,
        requestId: "expired",
      },
      headers: { "X-Heal-Csrf": hub.csrf, Origin: hub.base },
    });
  const first = await send();
  assert.equal(first.status, 200);
  const receipt = await first.json();
  assert.equal(receipt.outcome, "ignored");
  assert.equal(receipt.snapshot.tasks.length, 0);
  const replay = await send();
  assert.equal(replay.status, 200);
  assert.deepEqual(await replay.json(), receipt);
  delete hub.env.TEST_CI_TOKEN;
  const revoked = await send();
  assert.equal(revoked.status, 422);
  assert.equal((await revoked.json()).error.code, "SOURCE_UNAVAILABLE");
  assert.equal(hub.calls.length, 1);
});

test("Jenkins workspace reads leave an existing imported task and its ledger untouched", async (t) => {
  const hub = await connected(t);
  await writeFile(
    join(hub.rootDir, "configs/healing-rules.json"),
    JSON.stringify({
      version: "1",
      rules: [
        {
          id: "import-ci",
          name: "Import CI",
          enabled: true,
          match: { taskType: "ci-failure" },
          processor: { engine: "fast", action: "create-pr", priority: "high" },
        },
      ],
    }),
  );
  const imported = await hub.get(existingOperations.jenkinsImport.path, {
    method: "POST",
    body: { sourceId: config.sourceId, buildNumber: 41 },
    headers: { "X-Heal-Csrf": hub.csrf, Origin: hub.base },
  });
  assert.equal(imported.status, 200);
  const created = await imported.json();
  assert.equal(created.outcome, "created");
  assert.equal(created.triggerEvent.count, 1);
  assert.equal(created.triggerEvent.fingerprint, created.snapshot.tasks[0].triggerEvent.fingerprint);
  const stateFile = join(hub.rootDir, "data", "console-state.json");
  const before = await readFile(stateFile, "utf8");
  await list(hub);
  await selected(hub, "artifacts");
  await runtime(hub, "summary");
  assert.equal(await readFile(stateFile, "utf8"), before);
  const snapshot = await (await hub.get(snapshotPath)).json();
  assert.equal(snapshot.tasks.length, 1);
  assert.equal(snapshot.tasks[0].task.payload.context.source.buildNumber, 41);
});

test("snapshots expose capacity approval and reveal withdrawal without changing source identity", async (t) => {
  const jenkins = { ...config, runtimeProjection: "capacity" };
  const hub = await connected(t, { jenkins });
  const before = (await (await hub.get(snapshotPath)).json()).integrations.jenkins;
  assert.equal(before.runtimeCapacity, true);
  delete jenkins.runtimeProjection;
  const after = (await (await hub.get(snapshotPath)).json()).integrations.jenkins;
  assert.equal(after.runtimeCapacity, false);
  assert.equal(before.sourceFingerprint, after.sourceFingerprint);
  assert.equal(hub.calls.length, 0);
});

test("authorized inputs are typed and separate from verified SCM in both HTTP contracts", async (t) => {
  const origin = "https://ci.example";
  const hub = await connected(t, {
    jenkins: { ...config, catalogEvidence: "read", publicOrigin: origin },
    respond(call) {
      if (call.path !== jobPath + "42/api/json") return upstream(call);
      assert.match(call.tree, /parameters\[_class,name,value\]\{0,51\}/);
      const data = buildData(42);
      const string = "hudson.model.StringParameterValue";
      const boolean = "hudson.model.BooleanParameterValue";
      data.actions.push({
        _class: "hudson.model.ParametersAction",
        parameters: [
          { _class: string, name: "SOURCE_SHA", value: "b".repeat(40) },
          { _class: string, name: "BUNDLE_SHA", value: "F".repeat(64) },
          { _class: boolean, name: "EMERGENCY", value: false },
          { _class: string, name: "CANDIDATE_SHA", value: "secret-value" },
          { _class: "hudson.model.PasswordParameterValue", name: "TREE_SHA", value: "d".repeat(40) },
          { _class: string, name: "FORCE_REBUILD", value: "true" },
          { _class: boolean, name: "MANUAL_DAYTIME", value: false },
          { _class: boolean, name: "MANUAL_DAYTIME", value: true },
          { _class: string, name: "CALLBACK_URL", value: "https://private.invalid/" },
        ],
      });
      return Response.json(data);
    },
  });
  const response = await selected(hub, "parameters");
  assert.equal(response.publicOrigin, origin);
  assert.equal(response.metadata.commitSha, commit);
  assert.deepEqual(response.data, { items: [
    { name: "SOURCE_SHA", value: "b".repeat(40) },
    { name: "BUNDLE_SHA", value: "F".repeat(64) },
    { name: "EMERGENCY", value: false },
  ], hidden: 6 });
  assert.doesNotMatch(JSON.stringify(response), /secret-value|private|CALLBACK_URL/);
  for (const check of [validateExisting, browser.validateExisting]) {
    for (const patch of [
      { publicOrigin: "https://site.example/path" }, { publicOrigin: "http://site.example" },
      { publicOrigin: "https://user@evil.example" }, { publicOrigin: "javascript:alert(1)" },
      { data: { ...response.data, raw: true } }, { data: { ...response.data, hidden: -1 } },
      { data: { items: [{ name: "EMERGENCY", value: "false" }], hidden: 0 } },
      { data: { items: [{ name: "SOURCE_SHA", value: "private" }], hidden: 0 } },
      { data: { items: [{ name: "SECRET", value: "b".repeat(40) }], hidden: 0 } },
      { page: 1, pages: 2 },
    ])
      assert.throws(() => check("jenkinsBuildDetailRead", { ...response, ...patch }), { code: "INVALID_RESPONSE" });
  }
});

test("HTTP step pages and logs keep the selected stage, suppress credentials and reject contradictory node IDs", async (t) => {
  const jenkins = { ...config, catalogEvidence: "read", publicOrigin: "http://internal/" };
  let mismatch = false;
  const hub = await connected(t, {
    jenkins,
    respond(call) {
      if (call.path.endsWith("/node/7/wfapi/describe"))
        return Response.json({ id: 7, stageFlowNodes: [8, 10, 11, 12].map((id) => ({ id, name: "Run" })) });
      if (call.path.endsWith("/wfapi/log"))
        return Response.json({
          nodeId: mismatch ? "99" : "12",
          text: [
            "build-complete", "+ docker login -p sample-one", "AWS_SECRET_ACCESS_KEY=sample-two",
            "https://ci.example/log?signature=sample-three", "-----BEGIN PRIVATE KEY-----",
            "sample-four", "-----END PRIVATE KEY-----", "output: fixture-token",
            '<span class="timestamp">timestamp</span>safe-text',
          ].join("\n"),
        });
      return upstream(call);
    },
  });
  const params = { stageId: "7", page: 2 };
  const url = hub.detail("logs", params);
  assert.equal((await hub.request(url)).status, 401);
  assert.equal(hub.calls.length, 0);
  const item = await selected(hub, "logs", params);
  assert.equal(item.state, "ready");
  assert.deepEqual([item.page, item.pages], [2, 2]);
  assert.equal(item.publicOrigin, undefined);
  assert.match(item.data.text, /build-complete/);
  assert.match(item.data.text, /safe-text/);
  assert.doesNotMatch(item.data.text, /sample-|fixture-token|timestamp/);
  mismatch = true;
  assert.equal((await hub.get(url)).status, 409);
  for (const check of [validateExisting, browser.validateExisting]) {
    for (const patch of [{ page: 3 }, { page: undefined }, { pages: 1 }, { page: "2" }])
      assert.throws(() => check("jenkinsBuildDetailRead", { ...item, ...patch }), { code: "INVALID_RESPONSE" });
  }
});

test("an input duplicated beyond the Jenkins projection limit never appears unambiguous", async (t) => {
  const flag = { name: "FORCE_REBUILD", _class: "hudson.model.BooleanParameterValue", value: false };
  const fields = [flag, ...Array.from({ length: 49 }, (_, i) => ({ name: "HIDDEN_" + i }))];
  const hub = await connected(t, {
    jenkins: { ...config, catalogEvidence: "read" },
    respond(call) {
      if (call.path !== jobPath + "42/api/json") return upstream(call);
      const limit = Number(/parameters\[_class,name,value\]\{0,(\d+)\}/.exec(call.tree)[1]);
      const data = buildData(42);
      data.actions.push({ _class: "hudson.model.ParametersAction", parameters: fields.slice(0, limit) });
      return Response.json(data);
    },
  });
  const valid = await selected(hub, "parameters");
  assert.deepEqual(valid.data, { items: [{ name: flag.name, value: false }], hidden: 49 });
  fields.push({ ...flag, value: true });
  const clipped = await selected(hub, "parameters");
  assert.deepEqual(clipped.data, { items: [], hidden: null });
  assert.equal(clipped.metadata.commitSha, commit);
  for (const check of [validateExisting, browser.validateExisting])
    assert.throws(() => check("jenkinsBuildDetailRead", {
      ...valid, data: { ...valid.data, hidden: null },
    }), { code: "INVALID_RESPONSE" });
});
