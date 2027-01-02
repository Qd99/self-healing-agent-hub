import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createV20Hub } from "./helpers/v20-hub.mjs";
import { createDeliveryEnvironmentRead } from "../apps/healing-hub/src/delivery-environment.mjs";
import { validateExisting } from "../apps/console/public/v20/api/contract.generated.js";

const projectId = "your-project-id", repo = "owner/repo-name";
const binding = {
  projectId, repo, application: "release", applicationNamespace: "controllers", argoProject: "web",
  sourceRepo: "https://github.com/owner/manifests", environment: "stage",
  destinationNamespace: "preview", destinationServer: "https://kubernetes.default.svc",
};
const revision = "b".repeat(40);
const query = new URLSearchParams({ projectId, repo, environment: binding.environment });
const path = "/api/healing/workbench/delivery-environment?" + query;
const application = {
  metadata: { name: binding.application, namespace: binding.applicationNamespace },
  spec: { project: binding.argoProject, source: { repoURL: binding.sourceRepo, path: "deploy" },
    destination: { namespace: binding.destinationNamespace, server: binding.destinationServer } },
  status: { sync: { status: "Synced", revision }, health: { status: "Healthy" },
    reconciledAt: "2025-01-01T00:00:00Z", history: [
      { id: 1, revision, deployedAt: "2025-01-01T00:00:00Z", source: { repoURL: binding.sourceRepo } },
      { id: 2, revision, deployedAt: "2025-01-01T00:00:00Z", source: { repoURL: "other/repo" } },
    ] },
};
const envFor = origin => ({
  HUB_ARGOCD_BINDINGS: JSON.stringify([binding]), HUB_ARGOCD_ORIGIN: origin, HUB_ARGOCD_READ_TOKEN: "synthetic-argo-reader",
});
const clock = () => Date.parse("2026-12-28T10:05:00Z");

test("authenticated delivery reads a synthetic Argo HTTP application, scopes history and classifies access failures", async t => {
  const calls = [];
  let status = 200, body = application;
  const upstream = createServer((req, res) => {
    const url = new URL(req.url, "http://localhost");
    calls.push({ method: req.method, path: url.pathname, query: Object.fromEntries(url.searchParams),
      bearerMatches: req.headers.authorization === "Bearer synthetic-argo-reader" });
    res.writeHead(status, { "Content-Type": "application/json" });
    res.end(JSON.stringify(body));
  });
  upstream.listen(0, "127.0.0.1");
  await once(upstream, "listening");
  t.after(() => new Promise(resolve => upstream.close(resolve)));
  const dir = await mkdtemp(join(tmpdir(), "delivery-observer-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const receiptFile = join(dir, "v1.json");
  const build = { repo, headCommitSha: "c".repeat(40), buildNumber: 16, timestampMs: Date.parse("2025-01-01T00:00:00Z"),
    digest: "sha256:" + "3".repeat(64), sourceFingerprint: "7".repeat(64) };
  const activation = { ...build, revision, result: "activated", activatedAt: "2025-01-02T00:00:00.000Z" };
  await writeFile(receiptFile, JSON.stringify({ schemaVersion: 1, ...binding, activation }));
  const integrationsEnv = { ...envFor("http://127.0.0.1:" + upstream.address().port),
    HUB_ARGOCD_BINDINGS: JSON.stringify([{ ...binding, receiptFile }]) };
  const hub = await createV20Hub(t, { clock, integrationsEnv });
  const { cookie } = await hub.login();
  const read = (suffix = "") => hub.request(path + suffix, { headers: { Cookie: cookie } });
  assert.equal((await read("&environment=stage")).status, 400);
  assert.equal((await read("&refresh=hard")).status, 400);
  assert.equal(calls.length, 0);
  const got = await read();
  assert.equal(got.status, 200);
  const observation = validateExisting("deliveryEnvironmentRead", await got.json());
  assert.deepEqual(calls, [{ method: "GET", path: "/api/v1/applications/release",
    query: { appNamespace: "controllers", project: "web" }, bearerMatches: true }]);
  assert.equal(observation.matchesProjectRepo, false);
  assert.equal(observation.comparisonVerified, false);
  body = { ...application, metadata: { ...application.metadata, creationTimestamp: "2025-01-01T00:00:00Z" },
    status: { ...application.status, operationState: { phase: "Running" },
      sync: { ...application.status.sync, comparedTo: { source: application.spec.source, destination: application.spec.destination } } } };
  const confirmed = await (await read()).json();
  assert.equal(confirmed.comparisonVerified, true);
  assert.equal(confirmed.instanceCreatedAt, "2025-01-01T00:00:00.000Z");
  assert.equal(confirmed.deploymentPending, true);
  const tag = "1.0.17-g84fe2ab2b9b1";
  body = { ...application, status: { ...application.status,
    sync: { ...body.status.sync, revision: tag },
    history: [{ ...application.status.history[0], revision: tag }],
  } };
  const tagged = validateExisting("deliveryEnvironmentRead", await (await read()).json());
  assert.equal(tagged.comparisonVerified, true);
  assert.equal(tagged.revision, null);
  assert.deepEqual(tagged.history, []);
  assert.equal(tagged.sync, "Synced");
  assert.equal(tagged.health, "Healthy");
  assert.equal(observation.revision, revision);
  assert.deepEqual(observation.receipts, { state: "ready", artifact: null, activation });
  assert.doesNotMatch(JSON.stringify(observation), /v1\.json|synthetic-argo-reader|https?:/);
  assert.equal(observation.observedAt, "2026-12-28T10:05:00.000Z");
  assert.equal(observation.reconciledAt, "2025-01-01T00:00:00.000Z");
  assert.deepEqual(observation.history.map(row => row.id), [1]);
  for (const mismatch of [
    { metadata: { ...application.metadata, namespace: "foreign" } },
    { status: { ...application.status, sync: { ...application.status.sync, comparedTo: {
      source: application.spec.source, destination: application.spec.destination, ignoreDifferences: [{ kind: "Service" }],
    } } } },
    { spec: { ...application.spec, destination: { ...application.spec.destination, server: "https://other" } } },
    { spec: { ...application.spec, sources: [application.spec.source] } },
    // A change in render inputs can leave the old Healthy at precisely the same Git revision.
    ...[{ helm: { values: "replicas: 3" } }, { kustomize: { images: ["widget:old"] } }].map(oldInputs =>
      ({ status: { ...application.status, sync: { ...application.status.sync, comparedTo: {
        source: { ...application.spec.source, ...oldInputs }, destination: application.spec.destination,
      } } } })),
    { status: { ...application.status, sync: { ...application.status.sync,
      comparedTo: { source: { ...application.spec.source, path: "previous" }, destination: application.spec.destination } } } },
  ]) {
    body = { ...application, ...mismatch };
    const response = await read();
    assert.equal(response.status, 409);
    assert.equal((await response.json()).error.code, "ARGO_BINDING_MISMATCH");
  }
  for (const [upstreamStatus, hubStatus, code] of [[401, 502, "ARGO_AUTH_REQUIRED"], [403, 502, "ARGO_AUTH_REQUIRED"],
    [404, 404, "ARGO_APPLICATION_NOT_FOUND"], [503, 502, "UPSTREAM_UNAVAILABLE"]]) {
    status = upstreamStatus;
    const response = await read();
    assert.equal(response.status, hubStatus);
    assert.equal((await response.json()).error.code, code);
  }
});

test("duplicate environment bindings and incomplete connections fail closed before an upstream read", async () => {
  for (const changes of [
    { HUB_ARGOCD_BINDINGS: JSON.stringify([binding, binding]) },
    { HUB_ARGOCD_BINDINGS: "{" },
    { HUB_ARGOCD_ORIGIN: "http://remote.example" },
    { HUB_ARGOCD_READ_TOKEN: "" },
    { HUB_ARGOCD_READ_TOKEN_FILE: "/absent-delivery-source/reader" },
  ]) {
    let count = 0;
    const read = createDeliveryEnvironmentRead({ env: { ...envFor("https://argo.example"), ...changes },
      currentProject: () => ({ id: projectId, repo }), clock, fetchImpl: async () => { count++; } });
    await assert.rejects(read(query), { status: 422, code: "ARGO_CONFIG_INVALID" });
    assert.equal(count, 0);
  }
});

test("a completed upstream observation is discarded if the Hub's project changed during the read", async () => {
  let project = { id: projectId, repo };
  const read = createDeliveryEnvironmentRead({ env: envFor("https://argo.example"), currentProject: () => project,
    clock, fetchImpl: async () => { project = { id: "next", repo }; return Response.json(application); } });
  await assert.rejects(read(query), { status: 409, code: "ARGO_PROJECT_CHANGED" });
});
