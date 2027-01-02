import test from "node:test";
import assert from "node:assert/strict";
import { createJenkinsWorkspaceRead } from "../apps/healing-hub/src/jenkins-workspace-read.mjs";
const load = () =>
  import("../apps/healing-hub/src/jenkins-source.mjs").catch(() => ({}));
const config = {
  enabled: true,
  sourceId: "ci",
  generation: "1",
  baseUrl: "https://ci.example/",
  jobSegments: ["folder", "build"],
  repo: "owner/repo",
  branch: "main",
  scmBranch: "origin/main",
  scmRemoteUrls: ["https://github.com/owner/repo.git"],
};
const sha = "a".repeat(40);
const build = () => ({
  number: 7,
  building: false,
  result: "FAILURE",
  actions: [
    {
      _class: "hudson.plugins.git.util.BuildData",
      remoteUrls: config.scmRemoteUrls,
      lastBuiltRevision: {
        SHA1: sha,
        branch: [{ name: "origin/main", SHA1: sha }],
      },
      buildsByBranchName: {
        "origin/main": {
          buildNumber: 7,
          revision: { SHA1: sha, branch: [{ name: "origin/main", SHA1: sha }] },
          marked: { SHA1: sha, branch: [{ name: "origin/main", SHA1: sha }] },
        },
      },
    },
  ],
});
test("trusted source constructs bounded read-only paths and stable event identity", async () => {
  const m = await load();
  assert.equal(typeof m.createJenkinsSource, "function");
  let url,
    calls = 0;
  const source = m.createJenkinsSource(config, {
    fetchImpl: async (u, o) => {
      calls++;
      url = u;
      assert.equal(o.method, "GET");
      assert.equal(o.redirect, "error");
      return Response.json(build());
    },
  });
  const result = await source.readBuild({ sourceId: "ci", buildNumber: 7 });
  assert.equal(result.source.commitSha, sha);
  assert.equal(
    result.source.buildUrl,
    "https://ci.example/job/folder/job/build/7/",
  );
  assert.equal(url, "https://ci.example/job/folder/job/build/7/api/json");
  assert.equal(
    (await source.readBuild({ sourceId: "ci", buildNumber: 7 })).source.eventId,
    result.source.eventId,
  );
  await assert.rejects(
    source.readBuild({ sourceId: "wrong", buildNumber: 7 }),
    { code: "SOURCE_UNAVAILABLE" },
  );
  assert.equal(calls, 2);
});
test("workspace and import share event identity only for the configured Job and generation", async () => {
  const { createJenkinsSource } = await load();
  const project = { id: "p", repo: config.repo, defaultBranch: config.branch };
  const read = createJenkinsWorkspaceRead(Date.now, async () => {});
  const events = new Set();
  for (const generation of ["1", "2"]) {
    const source = createJenkinsSource({ ...config, generation }, {
      fetchImpl: async (url) => {
        const path = new URL(url).pathname;
        if (path.endsWith("/7/api/json")) return Response.json(build());
        if (path === "/api/json") {
          const job = (name) => ({ name, _class: "org.jenkinsci.plugins.workflow.job.WorkflowJob" });
          return Response.json({ jobs: [
            { name: "folder", _class: "com.cloudbees.hudson.plugins.folder.Folder", jobs: [job("build")] },
            job("build"),
          ] });
        }
        if (path.endsWith("/wfapi/runs")) return Response.json([]);
        return Response.json({ builds: [{ ...build(), timestamp: 123, eventId: "f".repeat(64) }] });
      },
    });
    const { source: imported } = await source.readBuild({ sourceId: "ci", buildNumber: 7 });
    const connection = source.workspaceConnection(project);
    for (const query of [{}, { job: "folder/build" }, { job: "build" }]) {
      const { items } = await read(connection, "jenkinsBuildsRead", query);
      assert.equal(items[0].number, 7);
      if (query.job === "build") assert.equal(Object.hasOwn(items[0], "eventId"), false);
      else assert.equal(items[0].eventId, imported.eventId);
    }
    events.add(imported.eventId);
  }
  assert.equal(events.size, 2);
});

test("ambiguous SCM, stale build, inconsistent revision and running builds fail closed", async () => {
  const { createJenkinsSource } = await load();
  assert.equal(typeof createJenkinsSource, "function");
  for (const mutate of [
    (b) => b.actions.push(b.actions[0]),
    (b) => (b.actions[0].buildsByBranchName["origin/main"].buildNumber = 6),
    (b) => (b.actions[0].lastBuiltRevision.SHA1 = "b".repeat(40)),
    (b) => delete b.actions[0].buildsByBranchName["origin/main"].marked,
    (b) => (b.actions[0].remoteUrls = ["https://evil.example/repo.git"]),
  ]) {
    const b = build();
    mutate(b);
    await assert.rejects(
      createJenkinsSource(config, {
        fetchImpl: async () => Response.json(b),
      }).readBuild({ sourceId: "ci", buildNumber: 7 }),
      { code: "SCM_PROVENANCE_UNSUPPORTED" },
    );
  }
  await assert.rejects(
    createJenkinsSource(config, {
      fetchImpl: async () => Response.json({ ...build(), building: true }),
    }).readBuild({ sourceId: "ci", buildNumber: 7 }),
    { code: "BUILD_RUNNING" },
  );
});

const now = 1_800_000_000_000;
const timestamp = now - 1234;
const success = { number: 8, building: false, result: "SUCCESS" };
async function readFixture(fields, summary, calls = []) {
  const { createJenkinsSource } = await load();
  return createJenkinsSource(config, {
    clock: () => new Date(now),
    fetchImpl: async (url, options) => {
      calls.push({ url, ...options });
      if (calls.length === 1) return Response.json({ ...build(), ...fields });
      return summary instanceof Response ? summary : Response.json(summary);
    },
  }).readBuild({ sourceId: "ci", buildNumber: 7 });
}

test("ignored builds expose the exact Jenkins result without a recovery read", async () => {
  for (const result of ["SUCCESS", "UNSTABLE", "ABORTED", "NOT_BUILT"]) {
    const calls = [];
    assert.deepEqual(await readFixture({ result, timestamp }, null, calls), {
      outcome: "ignored",
      result,
    });
    assert.equal(calls.length, 1);
  }
});

test("a mismatched build number is rejected before Git or recovery checks", async () => {
  for (const result of ["FAILURE", "SUCCESS"]) {
    const calls = [];
    await assert.rejects(
      readFixture({ timestamp, result, number: 8 }, null, calls),
      { status: 502, code: "BUILD_NUMBER_MISMATCH", message: /构建编号.*不一致/ },
    );
    assert.equal(calls.length, 1);
  }
});

test("timed failures must match the Git binding before recovery is checked", async () => {
  const calls = [];
  await assert.rejects(readFixture({ timestamp, actions: [] }, null, calls), {
    code: "SCM_PROVENANCE_UNSUPPORTED",
  });
  assert.equal(calls.length, 1);
});

test("timed failures share one reader with the bound Job and preserve the manual source", async () => {
  const legacy = await readFixture({});
  assert.deepEqual(Object.keys(legacy).sort(), ["outcome", "source"]);
  const calls = [];
  const read = await readFixture(
    { timestamp, duration: 1234, url: "https://other.example/job/other/7/" },
    { lastStableBuild: success },
    calls,
  );
  assert.deepEqual(read, { ...legacy, completedAtMs: now, recoveredBy: 8 });
  assert.deepEqual(
    calls.map((call) => call.url),
    [
      "https://ci.example/job/folder/job/build/7/api/json",
      "https://ci.example/job/folder/job/build/api/json?tree=" +
        encodeURIComponent("lastStableBuild[number,building,result,timestamp,duration]"),
    ],
  );
  assert.equal(calls[1].method, "GET");
  assert.equal(calls[1].redirect, "error");
  assert.equal(calls[1].signal, calls[0].signal);
  assert.ok(calls[1].signal.aborted);
});

test("absent duration defaults to zero and no later success gives null", async () => {
  for (const lastStableBuild of [null, { ...success, number: 6 }]) {
    const read = await readFixture({ timestamp }, { lastStableBuild });
    assert.equal(read.completedAtMs, timestamp);
    assert.equal(read.recoveredBy, null);
    assert.equal(read.source.observedAt, new Date(now).toISOString());
  }
});

test("a prior stable build is evidence for older deliveries only", async () => {
  const read = await readFixture(
    { timestamp },
    {
      lastStableBuild: { ...success, number: 6 },
    },
  );
  assert.equal(read.recoveredBy, null);
  assert.equal(read.priorStableBuild, 6);
});

test("success timestamps must prove completion before recording recovery", async () => {
  for (const fields of [
    { timestamp: null },
    { timestamp: -1 },
    { timestamp: now + 1 },
    { timestamp, duration: -1 },
    { timestamp, duration: "1" },
    { timestamp, duration: 1235 },
  ]) {
    await assert.rejects(readFixture({ ...fields, result: "SUCCESS" }), {
      code: "UPSTREAM_UNAVAILABLE",
    });
    await assert.rejects(
      readFixture(
        { timestamp },
        { lastStableBuild: { ...success, ...fields } },
      ),
      { code: "UPSTREAM_UNAVAILABLE" },
    );
  }
  for (const fields of [{}, { timestamp, duration: 1234 }])
    assert.deepEqual(await readFixture({ ...fields, result: "SUCCESS" }), {
      outcome: "ignored",
      result: "SUCCESS",
    });
});

test("invalid completion times are rejected before the Job query", async () => {
  for (const fields of [
    { timestamp: null },
    { timestamp: String(timestamp) },
    { timestamp: -1 },
    { timestamp: 1.5 },
    { timestamp: now + 1 },
    { timestamp, duration: null },
    { timestamp, duration: "1" },
    { timestamp, duration: -1 },
    { timestamp, duration: 0.5 },
    { timestamp, duration: Number.MAX_SAFE_INTEGER },
    { timestamp, duration: 1235 },
  ]) {
    const calls = [];
    await assert.rejects(readFixture(fields, null, calls), {
      code: "UPSTREAM_UNAVAILABLE",
    });
    assert.equal(calls.length, 1);
  }
});

test("failed, incomplete or contradictory recovery reads cannot imply no recovery", async () => {
  for (const summary of [
    new Response(null, { status: 404 }),
    null,
    {},
    { lastStableBuild: { number: 8, result: "SUCCESS" } },
    { lastStableBuild: { number: 8, building: false } },
    { lastStableBuild: { ...success, number: "8" } },
    { lastStableBuild: { ...success, number: 0 } },
    { lastStableBuild: { ...success, number: 7 } },
    { lastStableBuild: { ...success, building: true } },
    { lastStableBuild: { ...success, result: "UNSTABLE" } },
  ]) {
    await assert.rejects(readFixture({ timestamp }, summary), {
      code: "UPSTREAM_UNAVAILABLE",
    });
  }
});
test("JSON size, deadline, redirect and unsafe configuration are rejected without raw errors", async () => {
  const { createJenkinsSource } = await load();
  assert.equal(typeof createJenkinsSource, "function");
  for (const fetchImpl of [
    async () => new Response("x".repeat(262145)),
    async () => {
      throw Error("private-token");
    },
    async () => {
      const r = Response.json(build());
      Object.defineProperty(r, "redirected", { value: true });
      return r;
    },
    () => new Promise(() => {}),
  ]) {
    await assert.rejects(
      createJenkinsSource(config, { fetchImpl, timeoutMs: 10 }).readBuild({
        sourceId: "ci",
        buildNumber: 7,
      }),
      (e) =>
        e.code === "UPSTREAM_UNAVAILABLE" &&
        !e.message.includes("private-token"),
    );
  }
  for (const baseUrl of [
    "http://ci.example/",
    "https://user:secret@ci.example/",
  ])
    await assert.rejects(
      createJenkinsSource(
        { ...config, baseUrl },
        {
          fetchImpl: () => {
            throw Error("must not read");
          },
        },
      ).readBuild({ sourceId: "ci", buildNumber: 7 }),
      { code: "SOURCE_UNAVAILABLE" },
    );
});
