import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import test from "node:test";
import { createV20Hub } from "./helpers/v20-hub.mjs";

const jobs = [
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
const pipeline = (name) => ({
  name,
  _class: "org.jenkinsci.plugins.workflow.job.WorkflowJob",
});
const timestamp = Date.parse("2027-01-02T04:00:00.000Z");
const token = "fixture-jenkins-token";
const user = "pipeline-webhook";

function jobPath(name) {
  return `/job/${encodeURIComponent(name)}/`;
}

async function startJenkins(t, { triggerStatus = 201 } = {}) {
  const calls = [];
  const server = createServer((request, response) => {
    const url = new URL(request.url, "http://127.0.0.1");
    calls.push({ method: request.method, path: url.pathname, search: url.search });
    const auth = request.headers.authorization || "";
    if (auth !== "Basic " + Buffer.from(`${user}:${token}`).toString("base64")) {
      response.writeHead(401);
      response.end("denied");
      return;
    }
    if (request.method === "POST") {
      response.writeHead(triggerStatus, { "Content-Type": "text/plain" });
      response.end(triggerStatus === 403 ? "forbidden" : "queued");
      return;
    }
    if (url.pathname === "/crumbIssuer/api/json") {
      response.writeHead(404);
      response.end();
      return;
    }
    if (url.pathname === "/api/json") {
      response.writeHead(200, { "Content-Type": "application/json" });
      response.end(JSON.stringify({ jobs: jobs.map(pipeline) }));
      return;
    }
    const matched = jobs.find((name) => url.pathname.startsWith(jobPath(name)));
    if (!matched) {
      response.writeHead(404);
      response.end();
      return;
    }
    const rest = url.pathname.slice(jobPath(matched).length);
    if (rest === "api/json" || rest === "api/json/") {
      response.writeHead(200, { "Content-Type": "application/json" });
      response.end(
        JSON.stringify({
          builds: [
            { number: 12, building: false, result: matched.includes("unit") ? "FAILURE" : "SUCCESS", timestamp, duration: 1200 },
            { number: 11, building: false, result: "SUCCESS", timestamp: timestamp - 60_000, duration: 800 },
          ],
        }),
      );
      return;
    }
    if (rest === "wfapi/runs") {
      response.writeHead(200, { "Content-Type": "application/json" });
      response.end(
        JSON.stringify([
          {
            id: "12",
            stages: [
              { id: "7", name: "Checkout", status: "SUCCESS", durationMillis: 200 },
              { id: "9", name: '<img src=x onerror=alert(1)>', status: "FAILED", durationMillis: 1000 },
            ],
          },
        ]),
      );
      return;
    }
    if (rest === "12/api/json") {
      response.writeHead(200, { "Content-Type": "application/json" });
      response.end(JSON.stringify({ number: 12, timestamp }));
      return;
    }
    if (rest.startsWith("12/consoleText")) {
      response.writeHead(200, { "Content-Type": "text/plain" });
      response.end(
        `build ${matched} #12\npassword=super-secret\nAuthorization: Bearer abc\n<script>alert(1)</script>\n${"x".repeat(70000)}`,
      );
      return;
    }
    if (rest === "12/wfapi/describe") {
      response.writeHead(200, { "Content-Type": "application/json" });
      response.end(
        JSON.stringify({
          id: "12",
          stages: [
            {
              id: "7",
              name: "Checkout",
              status: "SUCCESS",
              durationMillis: 200,
              _links: { self: { href: "/execution/node/7/wfapi/describe" } },
            },
          ],
        }),
      );
      return;
    }
    if (rest === "12/execution/node/7/wfapi/describe") {
      response.writeHead(200, { "Content-Type": "application/json" });
      response.end(JSON.stringify({ id: "7", stageFlowNodes: [{ id: "8", name: "Shell" }] }));
      return;
    }
    if (rest === "12/execution/node/8/wfapi/log") {
      response.writeHead(200, { "Content-Type": "application/json" });
      response.end(JSON.stringify({ nodeId: "8", text: "stage-ok token=abcd", hasMore: false }));
      return;
    }
    if (url.pathname === "/queue/api/json") {
      response.writeHead(200, { "Content-Type": "application/json" });
      response.end(JSON.stringify({ items: [] }));
      return;
    }
    response.writeHead(404);
    response.end();
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => server.close());
  return { base: `http://127.0.0.1:${server.address().port}/`, calls };
}

async function connected(t, options = {}) {
  const jenkins = await startJenkins(t, options);
  const hub = await createV20Hub(t, {
    integrationsEnv: { TEST_CI_USER: user, TEST_CI_TOKEN: token },
    integrationsConfig: {
      jenkins: {
        enabled: true,
        sourceId: "ci",
        generation: "1",
        baseUrl: jenkins.base,
        allowHttp: true,
        jobSegments: ["smallphone-unit-tests"],
        repo: "owner/repo-name",
        branch: "main",
        scmBranch: "origin/main",
        scmRemoteUrls: ["https://git.example/owner/repo-name.git"],
        usernameEnv: "TEST_CI_USER",
        tokenEnv: "TEST_CI_TOKEN",
        catalogEvidence: "read",
      },
    },
  });
  const session = await hub.login();
  return { hub, jenkins, session };
}

test("catalog stays dynamic for the live ten pipelines and never leaks credentials", async (t) => {
  const { hub, session } = await connected(t);
  const denied = await hub.request("/api/healing/workbench/jenkins-jobs");
  assert.equal(denied.status, 401);
  const response = await hub.request("/api/healing/workbench/jenkins-jobs", {
    headers: { Cookie: session.cookie },
  });
  assert.equal(response.status, 200);
  const body = await response.json();
  assert.equal(body.items.length, 10);
  assert.deepEqual(
    body.items.map((item) => item.jobName).sort(),
    [...jobs].sort(),
  );
  const text = JSON.stringify(body);
  assert.equal(text.includes(token), false);
  assert.equal(text.includes("Basic "), false);
});

test("consoleText fallback redacts secrets, truncates, and stays plain", async (t) => {
  const { hub, session } = await connected(t);
  const jobsResponse = await hub.request("/api/healing/workbench/jenkins-jobs", {
    headers: { Cookie: session.cookie },
  });
  const catalog = await jobsResponse.json();
  const job = catalog.items.find((item) => item.jobName === "smallphone-server-tests");
  const query = new URLSearchParams({
    projectId: "your-project-id",
    source: job.sourceFingerprint,
    number: "12",
    timestampMs: String(timestamp),
    job: job.jobName,
  });
  const response = await hub.request("/api/healing/jenkins/console?" + query, {
    headers: { Cookie: session.cookie },
  });
  assert.equal(response.status, 200);
  const body = await response.json();
  assert.equal(body.jobName, "smallphone-server-tests");
  assert.equal(body.state === "partial" || body.data?.truncated === true, true);
  assert.equal(typeof body.data.truncateAt, "number");
  assert.equal(body.data.text.includes("super-secret"), false);
  assert.equal(body.data.text.includes("Bearer abc"), false);
  assert.equal(body.data.text.includes("<script>alert(1)</script>"), false);
  assert.equal(JSON.stringify(body).includes(token), false);
});

test("high-risk trigger requires confirmHighRisk and upstream 403 stays honest", async (t) => {
  const { hub, session, jenkins } = await connected(t, { triggerStatus: 403 });
  const write = (body) =>
    hub.request("/api/healing/jenkins/trigger", {
      method: "POST",
      headers: {
        Cookie: session.cookie,
        "X-Heal-CSRF": session.csrf,
        Origin: hub.base,
      },
      body,
    });
  const missing = await write({
    requestId: "11111111-1111-4111-8111-111111111111",
    jobName: "smallphone-promote-prod",
    sourceId: "ci",
    confirm: true,
  });
  assert.equal(missing.status, 409);
  assert.equal((await missing.json()).error.code, "HIGH_RISK_CONFIRM_REQUIRED");
  assert.equal(jenkins.calls.some((call) => call.method === "POST"), false);
  const denied = await write({
    requestId: "22222222-2222-4222-8222-222222222222",
    jobName: "smallphone-promote-prod",
    sourceId: "ci",
    confirm: true,
    confirmHighRisk: true,
  });
  assert.equal(denied.status, 403);
  const payload = await denied.json();
  assert.equal(payload.error.code, "UPSTREAM_FORBIDDEN");
  assert.match(payload.error.message, /上游限制写触发/);
  assert.equal(JSON.stringify(payload).includes(token), false);
  const traversal = await write({
    requestId: "33333333-3333-4333-8333-333333333333",
    jobName: "../etc/passwd",
    confirm: true,
  });
  assert.equal(traversal.status, 400);
});

test("unauthenticated trigger is rejected before Jenkins is contacted", async (t) => {
  const { hub, jenkins } = await connected(t);
  const response = await hub.request("/api/healing/jenkins/trigger", {
    method: "POST",
    body: {
      requestId: "44444444-4444-4444-8444-444444444444",
      jobName: "smallphone-unit-tests",
      confirm: true,
    },
  });
  assert.equal(response.status, 401);
  assert.equal(jenkins.calls.some((call) => call.method === "POST"), false);
});
