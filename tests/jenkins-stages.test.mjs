import test from "node:test";
import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createJenkinsSource } from "../apps/healing-hub/src/jenkins-source.mjs";
import { existingPath } from "../packages/contract/src/console-p1.mjs";
import { validateExisting } from "../packages/contract/src/validate.mjs";
import { createV20Hub } from "./helpers/v20-hub.mjs";

const path = "/api/healing/workbench/jenkins-stages";
const project = {
  id: "your-project-id",
  repo: "owner/repo-name",
  defaultBranch: "main",
};
const jenkins = {
  enabled: true,
  sourceId: "ci",
  generation: "1",
  baseUrl: "https://ci.example/jenkins/",
  jobSegments: ["team", "main build"],
  repo: project.repo,
  branch: project.defaultBranch,
  scmBranch: "origin/main",
  scmRemoteUrls: ["https://git.example/owner/repo-name.git"],
};
const job = `${jenkins.baseUrl}job/team/job/main%20build/`;
const summary = {
  lastCompletedBuild: {
    number: 7,
    building: false,
    result: "NOT_BUILT",
    url: "https://untrusted.example/other/",
  },
};
const stage = {
  name: "Prepare",
  status: "FAILED",
  durationMillis: 1200,
  _links: { self: { href: "https://untrusted.example/" } },
  stageFlowNodes: [{ name: "not projected" }],
};
const expected = {
  state: "observed",
  jobName: "team/main build",
  buildNumber: 7,
  result: "NOT_BUILT",
  stages: [{ name: "Prepare", status: "FAILED", durationMs: 1200 }],
};
const upstream = (url) =>
  Response.json(
    url.endsWith("/wfapi/describe") ? { id: "7", stages: [stage] } : summary,
  );
const never = () =>
  assert.fail("must not query Jenkins without a matching scope");
function projection({ projectId, sourceFingerprint, ...feed }) {
  assert.equal(projectId, project.id);
  if (feed.state !== "unconfigured")
    assert.match(sourceFingerprint, /^[a-f0-9]{64}$/);
  else
    assert.ok(
      sourceFingerprint === null || /^[a-f0-9]{64}$/.test(sourceFingerprint),
    );
  return feed;
}

async function connected(
  t,
  config = jenkins,
  transport = upstream,
  options = {},
) {
  const hub = await createV20Hub(t, {
    integrationsConfig: { jenkins: config },
    integrationsFetch: transport,
    ...options,
  });
  const { cookie } = await hub.login();
  const headers = { Cookie: cookie };
  return {
    ...hub,
    headers,
    get: (p = path, o = {}) => hub.request(p, { ...o, headers }),
  };
}

test("Jenkins stage read is authenticated, read-only, and does not accept selectors", async (t) => {
  const hub = await connected(t, jenkins, never);
  assert.equal(existingPath("jenkinsStagesRead"), path);
  const anonymous = await hub.request(path);
  assert.equal(anonymous.status, 401);
  assert.equal((await hub.get(path, { method: "POST" })).status, 405);
  assert.equal(
    (await hub.get(path + "?build=17&url=https%3A%2F%2Fother.example")).status,
    400,
  );
});

test("Jenkins stage read uses the fixed Job and pinned build, projects only stage fields, and does not write tasks", async (t) => {
  const calls = [];
  const hub = await connected(
    t,
    { ...jenkins, usernameEnv: "CI_USER", tokenEnv: "CI_TOKEN" },
    (url, options) => {
      assert.equal(options.method, "GET");
      assert.equal(options.redirect, "error");
      assert.equal(
        options.headers.Authorization,
        "Basic " + Buffer.from("fixture-user:fixture-token").toString("base64"),
      );
      calls.push(url);
      return upstream(url);
    },
    { integrationsEnv: { CI_USER: "fixture-user", CI_TOKEN: "fixture-token" } },
  );
  const before = await (await hub.get("/api/healing/snapshot")).json();
  const response = await hub.get();
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("cache-control"), "no-store");
  const feed = validateExisting("jenkinsStagesRead", await response.json());
  assert.deepEqual(projection(feed), expected);
  assert.equal(
    feed.sourceFingerprint,
    before.integrations.jenkins.sourceFingerprint,
  );
  assert.deepEqual(calls, [
    job +
      "api/json?tree=" +
      encodeURIComponent("lastCompletedBuild[number,building,result]"),
    job + "7/wfapi/describe",
  ]);
  const after = await (await hub.get("/api/healing/snapshot")).json();
  assert.equal(after.revision, before.revision);
  assert.deepEqual(after.tasks, before.tasks);
  assert.deepEqual(after.activity, before.activity);
});

test("only enabled Jenkins for the current repo and default branch is read", async (t) => {
  for (const [config, state] of [
    [{ ...jenkins, enabled: false }, "unconfigured"],
    [
      { ...jenkins, usernameEnv: "MISSING_USER", tokenEnv: "MISSING_TOKEN" },
      "unconfigured",
    ],
    [{ ...jenkins, repo: "other/repo" }, "configuration-mismatch"],
    [{ ...jenkins, branch: "release" }, "configuration-mismatch"],
  ]) {
    const hub = await connected(t, config, never);
    const response = await hub.get();
    assert.equal(response.status, 200);
    assert.deepEqual(projection(await response.json()), { state });
  }
});

test("snapshot and stage feed change their binding when a Job moves between Jenkins instances", async (t) => {
  const config = { ...jenkins };
  const calls = [];
  const hub = await connected(t, config, (url) => {
    calls.push(url);
    return upstream(url);
  });
  const snapshot = async () =>
    (await (await hub.get("/api/healing/snapshot")).json()).integrations
      .jenkins;
  const previous = await snapshot();
  assert.match(previous.sourceFingerprint, /^[a-f0-9]{64}$/);
  config.baseUrl = "https://new-ci.example/jenkins/";
  config.generation = "2";
  const feed = await (await hub.get()).json();
  const next = await snapshot();
  assert.deepEqual(projection(feed), expected);
  assert.notEqual(feed.sourceFingerprint, previous.sourceFingerprint);
  assert.equal(feed.sourceFingerprint, next.sourceFingerprint);
  assert.equal(next.jobName, previous.jobName);
  assert.equal(next.sourceId, previous.sourceId);
  assert.ok(
    calls.every((url) => new URL(url).origin === "https://new-ci.example"),
  );
});

test("explicitly missing completed build and explicitly empty stages are distinct", async (t) => {
  const noBuild = await connected(t, jenkins, () =>
    Response.json({ lastCompletedBuild: null }),
  );
  const withoutBuild = await noBuild.get();
  assert.equal(withoutBuild.status, 200);
  assert.deepEqual(projection(await withoutBuild.json()), {
    state: "no-build",
    jobName: expected.jobName,
  });
  let calls = 0;
  const noStages = await connected(t, jenkins, (url) => {
    calls++;
    return url.endsWith("/wfapi/describe")
      ? Response.json({ id: 7, stages: [] })
      : upstream(url);
  });
  const observed = await noStages.get();
  assert.equal(observed.status, 200);
  assert.deepEqual(projection(await observed.json()), {
    ...expected,
    stages: [],
  });
  assert.equal(calls, 2);
});

test("incomplete metadata, stale identities and oversized or malformed stages are read failures", async (t) => {
  for (const bad of [
    null,
    {},
    { id: "8", stages: [stage] },
    { id: "07", stages: [stage] },
    { id: "7" },
    { id: "7", stages: [null] },
    { id: "7", stages: [{ ...stage, durationMillis: -1 }] },
    { id: "7", stages: [{ ...stage, name: " ".repeat(50) }] },
    { id: "7", stages: Array.from({ length: 101 }, () => stage) },
  ]) {
    const hub = await connected(t, jenkins, (url) =>
      url.endsWith("/wfapi/describe") ? Response.json(bad) : upstream(url),
    );
    const result = await hub.get();
    assert.equal(result.status, 502);
    assert.equal((await result.json()).error.code, "UPSTREAM_UNAVAILABLE");
  }
  const noMetadata = await connected(t, jenkins, () => Response.json({}));
  assert.equal((await noMetadata.get()).status, 502);
  const running = await connected(t, jenkins, () =>
    Response.json({
      lastCompletedBuild: { ...summary.lastCompletedBuild, building: true },
    }),
  );
  assert.equal((await running.get()).status, 502);
});

test("stage reads reject redirect, oversized body, and time out an incomplete two-read operation", async () => {
  const options = { timeoutMs: 20 };
  for (const failure of [
    () => Response.redirect("https://untrusted.example/redirect"),
    () => new Response("x".repeat(262145)),
    () => new Promise(() => {}),
  ]) {
    const source = createJenkinsSource(jenkins, {
      ...options,
      fetchImpl: (url) =>
        url.endsWith("/wfapi/describe") ? failure() : upstream(url),
    });
    await assert.rejects(source.readLatestStages(project), {
      code: "UPSTREAM_UNAVAILABLE",
    });
  }
});

test("parallel reads share only an identical scope and refresh after the active read finishes", async (t) => {
  let calls = 0,
    resume,
    started;
  const held = new Promise((resolve) => {
    resume = resolve;
  });
  const first = new Promise((resolve) => {
    started = resolve;
  });
  const config = { ...jenkins };
  const hub = await connected(t, config, async (url) => {
    calls++;
    if (calls === 1) {
      started();
      await held;
    }
    return upstream(url);
  });
  const pending = hub.get();
  try {
    await Promise.race([
      first,
      pending.then((response) =>
        assert.fail(
          `read ended before Jenkins received it: ${response.status}`,
        ),
      ),
    ]);
    // Change only the effective project ID while a read is active. A different
    // scope must not join the old promise, even with the same repo and Job.
    const file = join(hub.rootDir, "configs", "healing-config.example.json");
    const current = JSON.parse(await readFile(file, "utf8"));
    await writeFile(
      file,
      JSON.stringify({
        ...current,
        project: { ...current.project, id: "new-project" },
      }),
    );
    const busy = await hub.get();
    assert.equal(busy.status, 503);
    assert.equal(calls, 1);
    await writeFile(file, JSON.stringify(current));
    const same = hub.get();
    // Allow the second HTTP handler to reach the in-flight read gate.
    await new Promise((resolve) => setTimeout(resolve, 30));
    assert.equal(calls, 1);
    resume();
    assert.deepEqual(projection(await (await same).json()), expected);
    assert.deepEqual(projection(await (await pending).json()), expected);
    assert.equal(calls, 2);
    assert.deepEqual(projection(await (await hub.get()).json()), expected);
    assert.equal(calls, 4);
  } finally {
    resume();
  }
});
