import assert from "node:assert/strict";
import test from "node:test";
import { createDeliveryCanvasController } from "../apps/console/public/v20/app/delivery-canvas-controller.js";

const snapshot = { project: { id: "one", repo: "team/app" }, auth: { actor: "operator" } };
const later = () => Promise.withResolvers();
const tick = () => new Promise(resolve => setImmediate(resolve));

test("late catalog and application observations cannot cross project or environment", async () => {
  const pending = [];
  const controller = createDeliveryCanvasController({ read(action, {query}) {
    const request = later();
    pending.push({ query, ...request });
    return request.promise;
  }, render() {} });
  controller.bind(snapshot);
  const first = controller.refresh();
  pending[0].resolve({ projectId: "one", repo: "team/app", environments: ["stage", "prod"] });
  await tick();
  assert.equal(pending[1].query.environment, "stage");
  controller.select("environment", "prod");
  pending[2].resolve({ projectId: "one", repo: "team/app", environment: "prod", application: "new" });
  pending[1].resolve({ projectId: "one", repo: "team/app", environment: "stage", application: "old" });
  await first;
  await tick();
  assert.equal(controller.state().observation.application, "new");
  const second = controller.refresh();
  controller.bind({ ...snapshot, project: { id: "other", repo: "team/app" } });
  pending[3].resolve({ projectId: "one", repo: "team/app", environments: ["old"] });
  await second;
  assert.equal(controller.state().state, "idle");
  assert.deepEqual(controller.state().environments, []);
});

test("Jenkins details require the selected source, timestamp, stage and build", async () => {
  const sourceFingerprint = "b".repeat(64);
  const binding = { projectId: "one", sourceFingerprint };
  const snapshotWithJob = { ...snapshot, integrations: { jenkins: { configured: true, jobName: "deploy", sourceFingerprint } } };
  const build = { number: 2, timestampMs: 300, stages: [{ id: "compile" }] };
  const reads = [];
  const controller = createDeliveryCanvasController({ async read(action, {query}) {
    reads.push(action);
    if (action === "deliveryEnvironmentRead") return { projectId:"one", repo:"team/app", environments:[] };
    if (action === "jenkinsBuildsRead") return { ...binding, jobName:"deploy", state:"ready", items:[build] };
    return { ...binding, buildNumber:2, timestampMs:299, part:query.part, stageId:query.stageId ?? null,
      state:"ready", data:{text:"foreign"}, metadata:{jobName:"deploy"} };
  }, render() {} });
  controller.bind(snapshotWithJob);
  assert.deepEqual(reads, []);
  await controller.refresh();
  const result = controller.state();
  assert.equal(result.state, "unconfigured");
  assert.equal(result.jenkins.parameters, null);
  assert.equal(result.jenkins.log, null);
  assert.equal(result.jenkins.logState, "mismatch");
});

test("an open environment sample ages on the Hub timeline without polling its upstream", async () => {
  const observedAt = "2026-12-28T12:00:00Z";
  let elapsed = 800, reads = 0;
  const controller = createDeliveryCanvasController({ elapsed: () => elapsed, render() {}, async read(action, { query }) {
    reads++;
    const scope = { projectId: "one", repo: "team/app" };
    return query.environment ? { ...scope, environment: "stage", observedAt, reconciledAt: observedAt }
      : { ...scope, environments: ["stage"] };
  } });
  controller.bind(snapshot);
  await controller.refresh();
  elapsed += 300_001;
  assert.equal(controller.state().asOfMs, Date.parse(observedAt) + 300_001);
  assert.equal(reads, 2);
  controller.bind(null);
  assert.equal(controller.state().asOfMs, undefined);
});
