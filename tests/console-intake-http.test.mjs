import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { createServer } from "node:http";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createV20Hub } from "./helpers/v20-hub.mjs";
import {
  intakeFixture,
  finishWithEvent,
  instance,
  project,
  otherVersion,
} from "./helpers/intake-fixture.mjs";
import { existingPath } from "../packages/contract/src/console-p1.mjs";

const path = "/api/healing/workbench/intake";
const supported =
  Number(process.versions.node.split(".")[0]) >= 24 &&
  process.platform !== "win32";
const check = (name, fn) => test(name, { skip: !supported }, fn);
const env = (fixture, projectId = project.id) => ({
  HUB_INTAKE_SOCKET: fixture.socketPath,
  HUB_INTAKE_PROJECT: projectId,
  HUB_INTAKE_REPO: "owner/repo-name",
  HUB_INTAKE_REPO_ID: String(project.repoId),
  HUB_INTAKE_INSTANCE: instance,
});
const authorized = (hub, cookie) => ({
  headers: { Origin: hub.base, Cookie: cookie },
});

async function socket(t, path, handler) {
  const server = createServer(handler);
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(path, resolve);
  });
  t.after(() => new Promise((resolve) => server.close(resolve)));
}

check(
  "the intake operation is declared and disabled without an explicit source",
  async (t) => {
    const hub = await createV20Hub(t);
    const { cookie } = await hub.login();
    assert.equal(
      (await hub.request(path, authorized(hub, cookie))).status,
      422,
    );
    assert.equal(existingPath("intakeRead"), path);
  },
);

check(
  "session, project, method and query violations do not reach the private socket",
  async (t) => {
    const fixture = await intakeFixture(t);
    let touched = 0;
    await socket(t, fixture.socketPath, (_req, res) => {
      touched++;
      res.end("{}");
    });
    const hub = await createV20Hub(t, { integrationsEnv: env(fixture) });
    assert.equal((await hub.request(path)).status, 401);
    assert.equal(
      (
        await hub.request(path, {
          headers: { Authorization: `Bearer ${hub.token}` },
        })
      ).status,
      401,
    );
    const local = await createV20Hub(t, {
      consoleToken: "",
      integrationsEnv: env(fixture),
    });
    assert.equal((await local.request(path)).status, 401);
    const { cookie } = await hub.login();
    const auth = authorized(hub, cookie);
    assert.equal(
      (await hub.request(path, { ...auth, method: "POST" })).status,
      405,
    );
    for (const q of [
      "project=another",
      "issueNumber=01",
      "issueNumber=9007199254740992",
      "limit=51",
      "limit=1&limit=2",
    ])
      assert.equal((await hub.request(path + "?" + q, auth)).status, 400);
    const other = await createV20Hub(t, {
      integrationsEnv: env(fixture, "another-project"),
    });
    const otherLogin = await other.login();
    assert.equal(
      (await other.request(path, authorized(other, otherLogin.cookie))).status,
      403,
    );
    assert.equal(touched, 0);
  },
);

check(
  "the real reader and Hub share one project, and only detail queries verify a current GitHub version",
  async (t) => {
    const fixture = await intakeFixture(t);
    const issue = {
      number: 80,
      title: "Fixture requirement",
      body: "Fixture original",
      state: "open",
      repository_url: "https://api.github.com/repos/owner/repo-name",
    };
    const hash = createHash("sha256")
      .update(JSON.stringify([issue.title, issue.body, issue.state]))
      .digest("hex");
    fixture.addEvent(1, 80, hash);
    fixture.addEvent(2, 80, otherVersion);
    fixture.addRun(210, [1]);
    finishWithEvent(fixture, 210, 3);
    fixture.addRun(211, [3], "queued", { attempts: 0, finished_at: null });
    const { openIntakeSource } =
      await import("../apps/autoloop-intake/source.mjs");
    const { listenIntake } = await import("../apps/autoloop-intake/server.mjs");
    const source = openIntakeSource(fixture.config());
    const server = await listenIntake(source, fixture.socketPath);
    t.after(async () => {
      await server.close();
      source.close();
    });
    const githubRequests = [];
    let repoId = project.repoId;
    const hub = await createV20Hub(t, {
      integrationsEnv: { ...env(fixture), HUB_GITHUB_READ_ENABLED: "1" },
      integrationsFetch: async (url, init) => {
        githubRequests.push([new URL(url).pathname, init.method]);
        return Response.json(
          url.endsWith("/issues/80")
            ? issue
            : { id: repoId, full_name: "owner/repo-name" },
        );
      },
    });
    const { cookie } = await hub.login();
    const auth = authorized(hub, cookie);
    const list = await hub.request(path, auth);
    assert.equal(list.status, 200);
    const raw = await list.text();
    assert.doesNotMatch(
      raw,
      /fixture-github|fixture-read|fixture-worker-output|fixture private worker detail|fixture raw|example\.invalid|Fixture original/,
    );
    assert.deepEqual(githubRequests, []);
    const listed = JSON.parse(raw);
    assert.equal(listed.currentVersion, undefined);
    const runsOf = (page) =>
      page.items[0].facts
        .filter(({ kind }) => kind === "run")
        .map(({ id, version, state }) => [id, version, state]);
    assert.deepEqual(runsOf(listed), [
      [211, hash, "queued"],
      [210, hash, "done"],
    ]);
    const detail = await hub.request(path + "?issueNumber=80", auth);
    assert.equal(detail.status, 200);
    const data = await detail.json();
    assert.equal(data.currentVersion, hash);
    assert.deepEqual(runsOf(data), runsOf(listed));
    assert.deepEqual(githubRequests, [
      ["/repos/owner/repo-name", "GET"],
      ["/repos/owner/repo-name/issues/80", "GET"],
    ]);
    repoId++;
    assert.equal(
      (await hub.request(path + "?issueNumber=80", auth)).status,
      502,
    );
    repoId--;
    issue.pull_request = {};
    assert.equal(
      (await hub.request(path + "?issueNumber=80", auth)).status,
      404,
    );
  },
);

check(
  "a Jenkins observation matches a committed build by origin, job, number and SHA without expiring a Hub lease",
  async (t) => {
    const f = await intakeFixture(t);
    const baseUrl = "https://ci.example/";
    const repo = "owner/repo-name";
    const scmRemoteUrls = [`https://github.com/${repo}.git`];
    const jobName = "app";
    const commitSha = "a".repeat(40);
    const buildNumber = 12;
    const buildUrl = `${baseUrl}job/${jobName}/${buildNumber}/`;
    const revision = {
      SHA1: commitSha,
      branch: [{ name: "origin/main", SHA1: commitSha }],
    };
    const build = {
      number: buildNumber,
      building: false,
      result: "FAILURE",
      actions: [
        {
          _class: "hudson.plugins.git.util.BuildData",
          remoteUrls: scmRemoteUrls,
          lastBuiltRevision: revision,
          buildsByBranchName: {
            "origin/main": { buildNumber, revision, marked: revision },
          },
        },
      ],
    };
    for (const [id, link, sha] of [
      [34, buildUrl, commitSha],
      [35, buildUrl.replace("ci.example", "other.example"), commitSha],
      [36, buildUrl, "b".repeat(40)],
    ]) {
      const source = "fixture-jenkins",
        key = `fixture-fail-${id}`;
      f.putProjection("events", id, {
        id,
        source,
        key,
        type: "jenkins.main.failed",
        subject: "main:12",
        received_at: "2026-12-02T04:00:00.000Z",
        detail: JSON.stringify({ number: 12, sha }),
        link,
      });
      f.config().evidence.push({
        kind: "ciBuildObservation",
        repoId: project.repoId,
        eventId: id,
        source,
        key,
        buildUrl: link,
        jobName,
        buildNumber,
        commitSha: sha,
      });
    }
    const { openIntakeSource } =
      await import("../apps/autoloop-intake/source.mjs");
    const { listenIntake } = await import("../apps/autoloop-intake/server.mjs");
    // A standards-valid empty registry keeps the lease check independent of the CI adapter.
    const source = openIntakeSource({ ...f.config(), evidence: [] });
    let listener = await listenIntake(source, f.socketPath);
    let history;
    t.after(async () => {
      await listener.close();
      history?.close();
      source.close();
    });
    let now = Date.parse("2026-12-02T04:00:00.000Z");
    const hub = await createV20Hub(t, {
      leaseMs: 1000,
      clock: () => now,
      integrationsEnv: env(f),
      integrationsConfig: {
        jenkins: {
          enabled: true,
          sourceId: "ci",
          generation: "1",
          baseUrl,
          jobSegments: [jobName],
          repo,
          branch: "main",
          scmBranch: "origin/main",
          scmRemoteUrls,
        },
      },
      integrationsFetch: async (url, init) => {
        assert.equal(url, buildUrl + "api/json");
        assert.equal(init.method, "GET");
        return Response.json(build);
      },
    });
    await writeFile(
      join(hub.rootDir, "configs/healing-rules.json"),
      JSON.stringify({
        version: "1",
        rules: [
          {
            id: "ci",
            name: "CI fixture",
            enabled: true,
            match: { taskType: "ci-failure" },
            processor: {
              engine: "fast",
              action: "create-pr",
              priority: "high",
            },
          },
        ],
      }),
    );
    const { cookie, csrf } = await hub.login();
    const auth = authorized(hub, cookie);
    const imported = await hub.request(
      "/api/healing/integrations/jenkins/builds",
      {
        method: "POST",
        headers: { ...auth.headers, "X-Heal-CSRF": csrf },
        body: { sourceId: "ci", buildNumber },
      },
    );
    assert.equal(imported.status, 200, await imported.clone().text());
    const claim = await hub.request("/api/healing/worker/claim", {
      method: "POST",
      headers: { Authorization: `Bearer ${hub.workerToken}` },
      body: {
        engineId: "fast",
        workerId: "fixture-worker",
        actions: ["create-pr"],
        sourceKinds: ["jenkins"],
        candidateVersions: [2],
      },
    });
    assert.equal(claim.status, 200, await claim.clone().text());
    assert.ok((await claim.json()).lease);
    const stateFile = join(hub.rootDir, "data/console-state.json");
    const stateHash = async () =>
      createHash("sha256")
        .update(await readFile(stateFile))
        .digest("hex");
    const before = await stateHash();
    now += 2000;
    assert.equal((await hub.request(path, auth)).status, 200);
    assert.equal(await stateHash(), before, "intake must not run lease expiry");
    await listener.close();
    history = openIntakeSource(f.config());
    listener = await listenIntake(history, f.socketPath);
    const reply = await hub.request(path, auth);
    assert.equal(reply.status, 200);
    const raw = await reply.text();
    assert.deepEqual(JSON.parse(raw).items, [
      {
        kind: "ciBuildObservation",
        id: 34,
        jobName,
        buildNumber,
        at: "2026-12-02T04:00:00.000Z",
      },
    ]);
    assert.doesNotMatch(
      raw,
      /ci\.example|fixture-jenkins|buildDigest|taskId|generation|commitSha/,
    );
    let query = "?limit=1";
    for (let index = 0; index < 2; index++) {
      const empty = await hub.request(path + query, auth);
      assert.equal(empty.status, 200);
      const page = await empty.json();
      assert.deepEqual(page.items, []);
      assert.ok(page.nextCursor);
      query = `?limit=1&cursor=${page.nextCursor}`;
    }
    const next = await hub.request(path + query, auth);
    assert.deepEqual((await next.json()).items, JSON.parse(raw).items);
    assert.equal(await stateHash(), before);
  },
);

check(
  "wrong or oversized socket responses are not treated as empty or returned to the browser",
  async (t) => {
    const fixture = await intakeFixture(t);
    let response = {
      instance,
      project: "different-project",
      repoId: project.repoId,
      seq: 9,
      observedAt: new Date().toISOString(),
      coverage: "limited",
      truncated: false,
      nextCursor: null,
      items: [],
      raw: "fixture-private-output",
    };
    await socket(t, fixture.socketPath, (_req, res) => {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify(response));
    });
    const hub = await createV20Hub(t, { integrationsEnv: env(fixture) });
    const { cookie } = await hub.login();
    for (const value of [
      response,
      { ...response, project: project.id, raw: "x".repeat(160_000) },
    ]) {
      response = value;
      const result = await hub.request(path, authorized(hub, cookie));
      assert.equal(result.status, 502);
      assert.doesNotMatch(
        await result.text(),
        /fixture-private-output|different-project/,
      );
    }
  },
);
