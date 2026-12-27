import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import test from "node:test";
import { createCiVerificationService } from "../apps/healing-hub/src/ci-verification-service.mjs";
import { loadHealingIntegrations } from "../apps/healing-hub/src/healing-integrations.mjs";
import { parseJenkinsWorkspaceQuery } from "../apps/healing-hub/src/jenkins-workspace-read.mjs";
import { validateExisting } from "../packages/contract/src/validate.mjs";
import { createV20Hub } from "./helpers/v20-hub.mjs";

const jobs = "jenkinsJobsRead";
const builds = "jenkinsBuildsRead";
const detail = "jenkinsBuildDetailRead";
const runtime = "jenkinsRuntimeRead";
const project = {
  id: "your-project-id",
  repo: "owner/repo-name",
  defaultBranch: "main",
};
const folder = "com.cloudbees.hudson.plugins.folder.Folder";
const multi =
  "org.jenkinsci.plugins.workflow.multibranch.WorkflowMultiBranchProject";
const pipeline = (name) => ({
  name,
  _class: "org.jenkinsci.plugins.workflow.job.WorkflowJob",
});
const home = "team/main";
const other = "team/build 甲/main";
const branch = "team/build 甲/feat%2Fapi";
const homePath = "/ci/job/team/job/main/";
const otherPath = "/ci/job/team/job/build%20%E7%94%B2/job/main/";
const branchPath = "/ci/job/team/job/build%20%E7%94%B2/job/feat%252Fapi/";
const root = "/ci/api/json";
const directory = () => ({
  jobs: [
    {
      name: "team",
      _class: folder,
      jobs: [
        pipeline("main"),
        {
          name: "build 甲",
          _class: multi,
          jobs: [
            {
              ...pipeline("main"),
              url: "https://untrusted.invalid/job/private/",
            },
            pipeline("feat%2Fapi"),
          ],
        },
      ],
    },
  ],
});

function fixture(fetchImpl, baseUrl = "https://jenkins.invalid/ci/") {
  const jenkins = {
    enabled: true,
    sourceId: "ci",
    generation: "1",
    baseUrl,
    allowHttp: baseUrl.startsWith("http:"),
    jobSegments: home.split("/"),
    repo: project.repo,
    branch: project.defaultBranch,
    scmBranch: "origin/main",
    scmRemoteUrls: ["https://git.invalid/owner/repo-name.git"],
    usernameEnv: "TEST_CI_USER",
    tokenEnv: "TEST_CI_TOKEN",
  };
  const env = { TEST_CI_USER: "fixture", TEST_CI_TOKEN: "fixture-token" };
  const config = { jenkins };
  const integrations = () =>
    loadHealingIntegrations({ config, env, fetchImpl });
  const { readJenkinsWorkspace: read } = createCiVerificationService({
    loadConfig: async () => ({ project }),
    integrations,
    clock: Date.now,
  });
  return { read, integrations, config, env };
}

const queryFor = (source) => ({
  job: other,
  projectId: project.id,
  source,
  number: 7,
  timestampMs: 101,
  part: "artifacts",
  stageId: null,
});

test("direct service lists complete paths with stable bindings, projects only safe fields and leaves import fixed", async () => {
  const calls = [];
  const { read, integrations } = fixture((url, options) => {
    calls.push({ url: new URL(url), options });
    return Response.json(
      new URL(url).pathname === root
        ? directory()
        : { number: 7, result: "ABORTED", building: false },
    );
  });
  const integration = await integrations();
  const catalog = await read(jobs, {});
  assert.equal(catalog.state, "ready");
  assert.equal(catalog.projectId, project.id);
  assert.equal(
    catalog.sourceFingerprint,
    integration.snapshot.jenkins.sourceFingerprint,
  );
  const byName = new Map(
    catalog.items.map((item) => [item.jobName, item.sourceFingerprint]),
  );
  assert.deepEqual([...byName.keys()].sort(), [home, other, branch].sort());
  assert.equal(byName.get(home), catalog.sourceFingerprint);
  assert.equal(new Set(byName.values()).size, 3);
  for (const fp of byName.values()) assert.match(fp, /^[a-f0-9]{64}$/);
  assert.deepEqual((await read(jobs, {})).items, catalog.items);
  assert.doesNotMatch(
    JSON.stringify(catalog),
    /https:|fixture|Authorization|_class/,
  );
  for (const { url, options } of calls) {
    assert.equal(
      url.origin + url.pathname,
      "https://jenkins.invalid/ci/api/json",
    );
    assert.match(url.searchParams.get("tree"), /^jobs\[.*\]\{0,\d+\}$/);
    assert.doesNotMatch(url.searchParams.get("tree"), /\*|url|builds/i);
    assert.equal(options.method, "GET");
    assert.equal(options.redirect, "error");
  }
  await integration.jenkins.readBuild({
    sourceId: "ci",
    buildNumber: 7,
    job: other,
  });
  assert.equal(calls.at(-1).url.pathname, homePath + "7/api/json");
});

test("HTTP parser and direct service reject malformed selectors and extra options before transport", async () => {
  const calls = [];
  const { read } = fixture((url) => {
    calls.push(url);
    return Response.json(directory());
  });
  for (const job of [
    "",
    "../x",
    "x/.",
    "/x",
    "x/",
    "a//b",
    "a\\b",
    "https://x",
    "x?url",
    "x#hash",
    "%2e%2e",
    "%252e%252e",
    "a%2F..%2Fb",
    "a\n",
    "x".repeat(2001),
  ]) {
    assert.throws(
      () => parseJenkinsWorkspaceQuery(builds, new URLSearchParams({ job })),
      { status: 400 },
    );
    await assert.rejects(read(builds, { job }), { status: 400 });
  }
  for (const [action, query] of [
    [jobs, { job: other }],
    [builds, { job: [other] }],
    [runtime, { view: "queue", url: "https://x" }],
    [detail, { ...queryFor("a".repeat(64)), number: "../x" }],
    ["jenkinsImport", {}],
  ])
    await assert.rejects(read(action, query), { status: 400 });
  assert.throws(
    () =>
      parseJenkinsWorkspaceQuery(
        runtime,
        new URLSearchParams("view=nodes&job=a&job=b"),
      ),
    { status: 400 },
  );
  assert.deepEqual(calls, []);
});

test("only catalog leaves authorize reads, with no fallback to the configured path", async () => {
  const paths = [];
  const { read } = fixture((url) => {
    paths.push(new URL(url).pathname);
    return Response.json(directory());
  });
  for (const job of ["main", "team", "team/build 甲", "team/missing"]) {
    await assert.rejects(read(builds, { job }), { status: 400 });
    await assert.rejects(read(runtime, { view: "queue", job }), {
      status: 400,
    });
  }
  assert.ok(paths.every((path) => path === root));
});

test("bad and incomplete catalog evidence never looks like an empty or complete list", async () => {
  let reply;
  const { read, env } = fixture(() => reply());
  for (const [response, state] of [
    [() => Response.json({ jobs: [] }), "no-data"],
    [() => Response.json({}), "upstream-error"],
    [() => new Response(null, { status: 403 }), "forbidden"],
    [
      () =>
        Response.json({
          jobs: [
            pipeline("ok"),
            pipeline(".."),
            pipeline("x/y"),
            pipeline("%2e"),
            { name: "unknown" },
          ],
        }),
      "partial",
    ],
    [
      () =>
        Response.json({
          jobs: Array.from({ length: 1500 }, (_, i) => pipeline(String(i))),
        }),
      "partial",
    ],
  ]) {
    reply = response;
    const catalog = await read(jobs, {});
    assert.equal(catalog.state, state);
    assert.ok(catalog.items.length <= 500);
    if (state === "partial" && catalog.items.length !== 500)
      assert.deepEqual(
        catalog.items.map((item) => item.jobName),
        ["ok"],
      );
  }
  delete env.TEST_CI_TOKEN;
  assert.equal((await read(jobs, {})).state, "unconfigured");
});

test("service discards a catalog when credentials change during a read", async () => {
  const { read, env } = fixture(() => {
    env.TEST_CI_TOKEN = "rotated";
    return Response.json(directory());
  });
  await assert.rejects(read(jobs, {}), { code: "JENKINS_SOURCE_CHANGED" });
});

test("loopback Hub and Jenkins round trip keeps equal build numbers, stages, details, queues and redirects isolated", async (t) => {
  const calls = [];
  let redirect = false;
  const server = createServer((req, res) => {
    const path = new URL(req.url, "http://localhost").pathname;
    calls.push({ path, auth: req.headers.authorization, method: req.method });
    const send = (data) => {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify(data));
    };
    if (path === root) {
      if (!redirect) return send(directory());
      res.writeHead(302, { Location: "/outside" });
      return res.end();
    }
    if (path === "/ci/queue/api/json")
      return send({
        items: [homePath, otherPath, branchPath].map((url, i) => ({
          id: i + 1,
          task: { url },
        })),
      });
    for (const [jobPath, name, timestamp] of [
      [homePath, "home", 100],
      [otherPath, "other", 101],
      [branchPath, "branch", 101],
    ]) {
      const build = {
        number: 7,
        building: false,
        result: "SUCCESS",
        duration: 10,
        timestamp,
      };
      if (path === jobPath + "api/json") return send({ builds: [build] });
      if (path === jobPath + "wfapi/runs")
        return send([
          {
            id: "7",
            stages: [{ id: "3", name, status: "SUCCESS", durationMillis: 5 }],
          },
        ]);
      if (path === jobPath + "7/api/json")
        return send({ ...build, artifacts: [{ fileName: name + ".txt" }] });
    }
    res.writeHead(404);
    res.end();
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => server.close());
  const { read, config, env } = fixture(
    fetch,
    "http://127.0.0.1:" + server.address().port + "/ci/",
  );
  const hub = await createV20Hub(t, {
    integrationsConfig: config,
    integrationsEnv: env,
  });
  const { cookie, body } = await hub.login();
  const get = async (action, params = {}, status = 200) => {
    const route = {
      [jobs]: "jobs",
      [builds]: "builds",
      [runtime]: "runtime",
      [detail]: "build-detail",
    }[action];
    const response = await hub.request(
      "/api/healing/workbench/jenkins-" +
        route +
        "?" +
        new URLSearchParams(params),
      { headers: { Cookie: cookie } },
    );
    assert.equal(response.status, status);
    const result = await response.json();
    return status === 200 ? validateExisting(action, result) : result;
  };
  const catalog = await get(jobs);
  assert.equal(
    catalog.sourceFingerprint,
    body.snapshot.integrations.jenkins.sourceFingerprint,
  );
  const fp = (job) =>
    catalog.items.find((item) => item.jobName === job).sourceFingerprint;
  const prior=calls.length;
  await get(builds,{job:other},400);
  await get(builds,{job:other,source:fp(home)},409);
  assert.equal(calls.length,prior);
  const [first, second, third] = await Promise.all([
    get(builds),
    get(builds, { job: other, source: fp(other) }),
    get(builds, { job: branch, source: fp(branch) }),
  ]);
  for (const [list, job, stageName, id] of [
    [first, home, "home", 1],
    [second, other, "other", 2],
    [third, branch, "branch", 3],
  ]) {
    assert.equal(list.sourceFingerprint, fp(job));
    assert.equal(list.jobName, job);
    assert.equal(list.items[0].stages[0].name, stageName);
    const queue = await get(runtime, { job, source:fp(job), view: "queue" });
    assert.equal(queue.sourceFingerprint, fp(job));
    assert.deepEqual(
      queue.queue.items.map((item) => item.id),
      [id],
    );
    const params = {
      job,
      source: fp(job),
      projectId: project.id,
      number: 7,
      timestampMs: list.items[0].timestampMs,
      part: "artifacts",
    };
    const selected = await get(detail, params);
    assert.equal(selected.sourceFingerprint, fp(job));
    assert.deepEqual(selected.data.names, [stageName + ".txt"]);
    if (job !== home) {
      const start = calls.length;
      const denied = await get(detail, { ...params, part: "logs", stageId: "3" });
      assert.equal(denied.state, "forbidden");
      assert.equal(denied.sourceFingerprint, fp(job));
      assert.equal(denied.data, null);
      assert.ok(calls.slice(start).every(({ path }) => path === root));
    }
    assert.equal(
      (await get(detail, { ...params, part: "report" })).state,
      "not-collected",
    );
    const before = calls.length;
    await get(
      detail,
      { ...params, source: fp(job === home ? other : home) },
      409,
    );
    assert.equal(calls.length, before);
  }
  for (const path of [homePath, otherPath, branchPath])
    assert.equal(
      calls.filter((call) => call.path === path + "api/json").length,
      1,
    );
  const before = calls.length;
  redirect = true;
  assert.equal((await read(jobs, {})).state, "upstream-error");
  assert.deepEqual(
    calls.slice(before).map((call) => call.path),
    [root],
  );
  for (const call of calls) {
    assert.equal(
      call.auth,
      "Basic " + Buffer.from("fixture:fixture-token").toString("base64"),
    );
    assert.equal(call.method, "GET");
    assert.ok(call.path.startsWith("/ci/"));
  }
});

test("direct catalog query defaults to empty and a caller cannot cancel the credential recheck", async () => {
  const query = {};
  const { read, env } = fixture(() => {
    query.view = "nodes";
    env.TEST_CI_TOKEN = "changed";
    return Response.json(directory());
  });
  await assert.rejects(read(jobs, query), { code: "JENKINS_SOURCE_CHANGED" });
  assert.equal((await read(jobs)).state, "ready");
});

test("queue URL dot segments cannot alias the selected path", async () => {
  const { read } = fixture((url) =>
    new URL(url).pathname === root
      ? Response.json(directory())
      : Response.json({
          items: [
            { id: 1, task: { url: otherPath } },
            { id: 2, task: { url: otherPath + "job/%2e%2e/" } },
          ],
        }),
  );
  const result = await read(runtime, { job: other, view: "queue" });
  assert.deepEqual(
    result.queue.items.map((item) => item.id),
    [1],
  );
  assert.equal(result.queue.state, "partial");
});

test("catalog changes fence warm details and other jobs never inherit configured SCM evidence", async () => {
  let available = true;
  const paths = [];
  const { read } = fixture((url) => {
    const path = new URL(url).pathname;
    paths.push(path);
    if (path === root)
      return Response.json(available ? directory() : { jobs: [] });
    if (path === otherPath + "api/json")
      return Response.json({
        builds: [
          {
            number: 7,
            timestamp: 101,
            building: false,
            result: "SUCCESS",
            duration: 5,
          },
        ],
      });
    return Response.json([]);
  });
  const result = await read(builds, { job: other });
  assert.equal(result.items[0].stagesState, "not-collected");
  const query = { ...queryFor(result.sourceFingerprint), part: "parameters" };
  assert.equal((await read(detail, query)).state, "not-collected");
  await assert.rejects(read(detail, { ...query, timestampMs: 100 }), {
    code: "JENKINS_SELECTION_STALE",
  });
  available = false;
  const before = paths.length;
  await assert.rejects(read(detail, queryFor(result.sourceFingerprint)), {
    status: 400,
  });
  assert.deepEqual(paths.slice(before), [root]);
});

test("revoking access while discovering a selected Job stops the next credentialed request", async () => {
  const paths = [];
  const { read, env } = fixture((url) => {
    paths.push(new URL(url).pathname);
    delete env.TEST_CI_TOKEN;
    return Response.json(directory());
  });
  await assert.rejects(read(builds, { job: other }), {
    code: "JENKINS_SOURCE_CHANGED",
  });
  assert.deepEqual(paths, [root]);
});

test("partial directory skips duplicates, unknown job types, missing or over-depth children", async () => {
  let nested = pipeline("unreachable");
  for (let i = 0; i < 8; i++)
    nested = { name: String(i), _class: folder, jobs: [nested] };
  const { read } = fixture(() =>
    Response.json({
      jobs: [
        pipeline("ambiguous"),
        { name: "ambiguous", _class: folder, jobs: [pipeline("nested")] },
        { name: "missing", _class: multi },
        { name: "invalid", _class: "other.Job" },
        nested,
        pipeline("visible"),
      ],
    }),
  );
  const catalog = validateExisting(jobs, await read(jobs, {}));
  assert.equal(catalog.state, "partial");
  assert.deepEqual(
    catalog.items.map((item) => item.jobName),
    ["visible"],
  );
});

test("denied discovery and unapproved capacity never dispatch a Job or runtime request", async () => {
  const paths = [];
  const { read } = fixture((url) => {
    paths.push(new URL(url).pathname);
    return new Response(null, { status: 403 });
  });
  const nodes = validateExisting(
    runtime,
    await read(runtime, { job: other, view: "nodes" }),
  );
  assert.equal(nodes.nodes.state, "unconfigured");
  assert.deepEqual(paths, []);
  const list = validateExisting(builds, await read(builds, { job: other }));
  assert.equal(list.state, "forbidden");
  const summary = validateExisting(
    runtime,
    await read(runtime, { job: other, view: "summary" }),
  );
  assert.equal(summary.queue.state, "forbidden");
  assert.equal(summary.queue.count, null);
  assert.equal(summary.nodes.state, "unconfigured");
  const selected = validateExisting(
    detail,
    await read(detail, queryFor(list.sourceFingerprint)),
  );
  assert.equal(selected.state, "forbidden");
  assert.deepEqual(paths, [root, root, root]);
});

test("missing pipeline API keeps the selected build with explicit missing stage evidence", async () => {
  const { read } = fixture((url) => {
    const path = new URL(url).pathname;
    if (path === root) return Response.json(directory());
    if (path === otherPath + "api/json")
      return Response.json({
        builds: [
          {
            number: 7,
            timestamp: 101,
            building: false,
            result: "SUCCESS",
            duration: 10,
          },
        ],
      });
    return new Response(null, { status: 404 });
  });
  const list = validateExisting(builds, await read(builds, { job: other }));
  assert.equal(list.state, "partial");
  assert.equal(list.items[0].number, 7);
  assert.equal(list.items[0].stagesState, "not-collected");
});

test("cold stage logs for an explicitly configured nested job share one bounded reader and ignore absolute links", async () => {
  const calls = [];
  const { read, config } = fixture((url, options) => {
    const path = new URL(url).pathname;
    calls.push({ path, signal: options.signal });
    if (path === root) return Response.json(directory());
    const identity = { number: 7, timestamp: 101 };
    if (path === otherPath + "api/json")
      return Response.json({ builds: [identity] });
    if (path === otherPath + "7/api/json") return Response.json(identity);
    if (path === otherPath + "7/wfapi/describe")
      return Response.json({
        id: "7",
        stages: [
          {
            id: "3",
            name: "Build",
            status: "SUCCESS",
            durationMillis: 1,
            _links: {
              self: {
                href: "https://outside.invalid/execution/node/3/wfapi/describe",
              },
            },
          },
        ],
      });
    if (path === otherPath + "7/execution/node/3/wfapi/describe")
      return Response.json({
        stageFlowNodes: [4, 5, 6].map((id) => ({ id, name: "Step" })),
      });
    return Response.json({ text: "line", hasMore: false });
  });
  config.jenkins.jobSegments = other.split("/");
  const source = (await read(jobs)).items.find(
    (item) => item.jobName === other,
  ).sourceFingerprint;
  calls.length = 0;
  const item = validateExisting(
    detail,
    await read(detail, { ...queryFor(source), part: "logs", stageId: "3" }),
  );
  assert.equal(item.state, "ready");
  assert.equal(item.data.text.split("line").length, 4);
  assert.equal(calls.length, 8);
  assert.equal(new Set(calls.map((item) => item.signal)).size, 1);
  assert.ok(calls.slice(1).every((item) => item.path.startsWith(otherPath)));
});

test("catalog membership alone never grants raw logs, including cold reads", async () => {
  const paths = [];
  const { read } = fixture((url) => {
    const path = new URL(url).pathname;
    paths.push(path);
    if (path === root) return Response.json(directory());
    const build = { number: 7, timestamp: 101 };
    if (path === otherPath + "api/json") return Response.json({ builds: [build] });
    if (path === otherPath + "7/api/json") return Response.json(build);
    if (path.endsWith("testReport/api/json"))
      return Response.json({ totalCount: 2, failCount: 1, skipCount: 0 });
    if (path === otherPath + "7/wfapi/describe")
      return Response.json({ id: "7", stages: [{
        id: "3", name: "Build", status: "SUCCESS", durationMillis: 1,
        _links: { self: { href: "/execution/node/3/wfapi/describe" } },
      }] });
    if (path.endsWith("/wfapi/describe"))
      return Response.json({ stageFlowNodes: [{ id: 4, name: "Step" }] });
    return Response.json({ text: "sensitive fixture" });
  });
  const catalog = await read(jobs);
  const query = queryFor(catalog.items.find((job) => job.jobName === other).sourceFingerprint);
  const logs = { ...query, part: "logs", stageId: "3" };
  await assert.rejects(read(detail, { ...logs, source: catalog.sourceFingerprint }), { status: 409 });
  paths.length = 0;
  const denied = validateExisting(detail, await read(detail, logs));
  assert.equal(denied.state, "forbidden");
  assert.equal(denied.data, null);
  assert.equal(denied.metadata, null);
  assert.ok(paths.every((path) => path === root));
  const report = validateExisting(detail, await read(detail, { ...query, part: "report" }));
  assert.deepEqual(report.data, { totalCount: 2, failCount: 1, skipCount: 0 });
});

function evidenceFixture({ onRead, steps = 4, report = 404, conflictingStage = false } = {}) {
  const calls = [];
  const hub = fixture((url, options) => {
    const { pathname, searchParams } = new URL(url);
    const path = pathname.slice(otherPath.length);
    calls.push({ path: pathname, tree: searchParams.get("tree"), signal: options.signal });
    if (pathname === root) return Response.json(directory());
    assert.ok(pathname.startsWith(otherPath));
    const build = { number: 7, timestamp: 101 };
    if (path === "api/json") return Response.json({ builds: [build] });
    if (path === "7/api/json") {
      onRead?.(hub.config.jenkins);
      return Response.json({
        ...build, artifacts: [{ fileName: "release.json" }, { fileName: "../other" }],
        actions: [{
          _class: "hudson.model.ParametersAction",
          parameters: [
            { _class: "hudson.model.StringParameterValue", name: "CANDIDATE_SHA", value: "" },
            { _class: "hudson.model.BooleanParameterValue", name: "FORCE_REBUILD", value: false },
            { _class: "hudson.model.PasswordParameterValue", name: "SECRET", value: "must-never-return" },
            { _class: "hudson.model.StringParameterValue", name: "UNTRUSTED", value: "must-never-return" },
          ],
        }],
      });
    }
    if (path === "7/testReport/api/json") return new Response(null, { status: report });
    if (path === "7/wfapi/describe") return Response.json({
      id: "7", stages: [
        { id: "3", name: "Gate", durationMillis: 123, status: "SUCCESS",
          _links: { self: { href: "/execution/node/3/wfapi/describe" } } },
        { id: conflictingStage ? "6" : "20", name: "Publish", durationMillis: 100, status: "SUCCESS" },
      ],
    });
    if (path === "7/execution/node/3/wfapi/describe") return Response.json({
      id: "3", stageFlowNodes: Array.from({ length: steps }, (_, i) => ({ id: i + 4, name: "Shell" })),
    });
    if (path.endsWith("/wfapi/log")) {
      const id = path.split("/")[3];
      return Response.json(id === "4" || id === "5" ? { text: null } : {
        text: "<span>step " + id + "</span>\nTOKEN=do-not-echo\nAuthorization: Basic ZGlzYWxsb3c=\n" +
          "fixture-token\nhttps://user:secret@ci.invalid/\nfinished", hasMore: id === "6",
      });
    }
    throw new Error("unexpected read");
  });
  Object.assign(hub.config.jenkins, { catalogEvidence: "read", publicOrigin: "https://ci.example.org" });
  async function select() {
    const catalog = await hub.read(jobs);
    calls.length = 0;
    return queryFor(catalog.items.find((job) => job.jobName === other).sourceFingerprint);
  }
  return { ...hub, select, calls };
}

test("reject another stage masquerading as a flow before reading any of its logs", async () => {
  const { read, select, calls } = evidenceFixture({ conflictingStage: true });
  const query = { ...await select(), part: "logs", stageId: "3" };
  await assert.rejects(read(detail, query), { status: 409 });
  assert.equal(calls.some(({ path }) => path.endsWith("/wfapi/log")), false);
});

test("opt-in catalog logs stay bound, sanitized and paged under one read budget", async () => {
  const { select, read, calls } = evidenceFixture();
  const query = { ...await select(), part: "logs", stageId: "3" };
  const first = validateExisting(detail, await read(detail, query));
  assert.equal(first.state, "partial");
  assert.equal(first.publicOrigin, "https://ci.example.org");
  assert.deepEqual([first.page, first.pages], [1, 2]);
  assert.equal(calls.length, 8);
  assert.equal(new Set(calls.map((item) => item.signal)).size, 1);
  assert.match(first.data.text, /step 6/);
  assert.match(first.data.text, /finished/);
  assert.doesNotMatch(JSON.stringify(first), /step 7|do-not-echo|ZGlzYWxsb3c|fixture-token|user:secret/);
  const second = validateExisting(detail, await read(detail, { ...query, page: "2" }));
  assert.equal(second.state, "ready");
  assert.equal(second.page, 2);
  assert.match(second.data.text, /step 7/);
  assert.doesNotMatch(second.data.text, /step 6/);
  for (const page of [0, "02", -1, 1.5, "bad", 10000000])
    await assert.rejects(read(detail, { ...query, page }), { status: 400 });
  await assert.rejects(read(detail, { ...query, page: 3 }), { status: 409 });
  await assert.rejects(read(detail, { ...query, timestampMs: 100 }), { status: 409 });
  await assert.rejects(read(detail, { ...query, stageId: "8" }), { status: 409 });
  await assert.rejects(read(detail, { ...query, page: 2, part: "parameters", stageId: null }), { status: 400 });
});

test("catalog parameters are safe inputs only, never evidence of a verified revision", async () => {
  const { select, read, calls } = evidenceFixture();
  const query = await select();
  const params = validateExisting(detail, await read(detail, { ...query, part: "parameters" }));
  assert.equal(params.state, "ready");
  assert.deepEqual(params.metadata, { jobName: other, branch: null, commitSha: null });
  assert.deepEqual(params.data, { items: [
    { name: "CANDIDATE_SHA", value: "" }, { name: "FORCE_REBUILD", value: false },
  ], hidden: 2 });
  assert.doesNotMatch(JSON.stringify(params), /must-never-return|UNTRUSTED|SECRET/);
  assert.doesNotMatch(calls.at(-1).tree, /remoteUrls|buildsByBranchName|\*/);
  const files = validateExisting(detail, await read(detail, query));
  assert.equal(files.state, "partial");
  assert.deepEqual(files.data.names, ["release.json"]);
  const report = validateExisting(detail, await read(detail, { ...query, part: "report" }));
  assert.equal(report.state, "not-collected");
  assert.equal(report.data, null);
});

test("withdrawn catalog evidence approval discards in-flight reads and cannot be set by the client", async () => {
  for (const part of ["logs", "parameters"]) {
    const { read, select } = evidenceFixture({ onRead: (config) => { delete config.catalogEvidence; } });
    const query = { ...await select(), part, stageId: part === "logs" ? "3" : null };
    await assert.rejects(read(detail, query), { status: 409 });
    await assert.rejects(read(detail, { ...query, catalogEvidence: "read" }), { status: 400 });
    const denied = await read(detail, query);
    assert.equal(denied.state, part === "logs" ? "forbidden" : "not-collected");
    assert.equal(denied.data, null);
  }
});
