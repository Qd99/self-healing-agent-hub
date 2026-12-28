import assert from "node:assert/strict";
import test from "node:test";
import { createV20Hub } from "./helpers/v20-hub.mjs";

const origin = "https://argo.example";
const projectId = "your-project-id", repo = "owner/repo-name";
const revision = "a".repeat(40);
const mapping = { projectId, repo, environment: "stage", application: "widget",
  applicationNamespace: "controller", argoProject: "team", sourceRepo: "https://github.com/" + repo,
  destinationNamespace: "test-apps", destinationName: "testing" };
const app = { metadata: { name: "widget", namespace: "controller" }, spec: {
  project: "team", source: { repoURL: mapping.sourceRepo },
  destination: { name: "testing", namespace: "test-apps" } },
  status: { sync: { status: "Synced", revision }, health: { status: "Healthy" },
    reconciledAt: "2026-12-28T10:00:00Z", resources: [
      { kind: "Deployment", name: "widget", namespace: "test-apps", status: "Synced" },
      { kind: "Deployment", name: "foreign-workload", namespace: "other" },
    ], history: [{ id: 1, revision, deployedAt: "2026-12-28T09:00:00Z", source: { repoURL: mapping.sourceRepo } }] } };

test("project-bound Argo reads separate application observations, namespace resources and denied access", async t => {
  let response = () => Response.json(app);
  const reads = [];
  const hub = await createV20Hub(t, { integrationsEnv: {
    HUB_ARGOCD_ORIGIN: origin, HUB_ARGOCD_BINDINGS: JSON.stringify([mapping]), HUB_ARGOCD_READ_TOKEN: "fixture-reader",
  }, integrationsFetch: async (url, options) => {
    reads.push(String(url)); assert.equal(options.redirect, "error");
    assert.equal(new Headers(options.headers).get("Authorization"), "Bearer fixture-reader");
    return response();
  }});
  const {cookie} = await hub.login();
  const path = "/api/healing/workbench/delivery-environment";
  const query = new URLSearchParams({projectId, repo});
  const read = (suffix = "") => hub.request(path + "?" + query + suffix, {headers:{Cookie:cookie}});
  const catalog = await read();
  assert.equal(catalog.status, 200);
  assert.deepEqual((await catalog.json()).environments, ["stage"]);
  assert.equal(reads.length, 0);
  for (const suffix of ["&environment=other", "&url=upstream"]) assert.ok((await read(suffix)).status >= 400);
  assert.equal((await hub.request(path + "?projectId=wrong&repo=wrong%2Frepo&environment=stage", {headers:{Cookie:cookie}})).status, 409);
  assert.equal(reads.length, 0);
  assert.equal((await hub.request(path + "?" + query + "&environment=stage")).status, 401);
  const got = await read("&environment=stage"); assert.equal(got.status, 200);
  const data = await got.json();
  assert.equal(data.sync, "Synced"); assert.equal(data.health, "Healthy"); assert.equal(data.revision, revision);
  assert.equal(data.matchesProjectRepo, true); assert.equal(data.history[0].revision, revision);
  assert.equal(data.resources.length, 1); assert.equal(data.resources[0].kind, "Deployment");
  assert.doesNotMatch(JSON.stringify(data), /foreign-workload|fixture-reader|https:/);
  assert.equal(new URL(reads[0]).pathname, "/api/v1/applications/widget");
  response = () => Response.json({...app, spec: {...app.spec, project:"other"}});
  assert.equal((await read("&environment=stage")).status, 409);
  response = () => new Response("", {status:401});
  const denied = await read("&environment=stage");
  assert.equal(denied.status, 502); assert.equal((await denied.json()).code,"ARGO_AUTH_REQUIRED");
  assert.equal((await hub.request(path + "?" + query, {method:"POST", headers:{Cookie:cookie}})).status, 405);
});

test("delivery catalog is honest when no deployment binding exists", async t => {
  const hub = await createV20Hub(t);
  const {cookie} = await hub.login();
  const reply = await hub.request("/api/healing/workbench/delivery-environment?" + new URLSearchParams({projectId, repo}), {headers:{Cookie:cookie}});
  assert.equal(reply.status, 200);
  assert.deepEqual((await reply.json()).environments, []);
});
