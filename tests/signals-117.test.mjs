import assert from "node:assert/strict";
import test from "node:test";
import { snapshot } from "../apps/console/test/helpers/snapshot.mjs";
import { costSummary, overviewStats, sixRings } from "../apps/console/public/workspace97-model.js";
import { renderWorkerUsage } from "../apps/console/public/worker-usage-report.js";
import { inspectDeliveryBinding } from "../apps/healing-hub/src/github-verification.mjs";

const { project, generatedAt } = snapshot();
const scope = JSON.stringify([project.id, project.repo]);
const binding = inspectDeliveryBinding({ projectScope: scope }).binding;
const emptyBinding = inspectDeliveryBinding({}).binding;
const ring = (name, overrides) => sixRings(snapshot(overrides)).find(row => row.name === name);
const task = (id, repo = project.repo) => ({
  task: { id, type: "ci-failure", payload: { repo }, metadata: { createdAt: generatedAt } },
  status: { status: "completed" },
});

test("monitoring counts enabled console trigger sources once, including each known cron job", () => {
  const manual = { enabled: true };
  const webhooks = { enabled: true, events: ["push"] };
  const cron = Object.fromEntries(["healthCheck", "qualityScan", "dependencyAudit"]
    .map(name => [name, { enabled: true, schedule: "0 3 * * *" }]));
  const sources = [{ manual }, { webhooks }, ...Object.keys(cron).map(name => ({ cron: { [name]: cron[name] } }))];
  for (const triggers of [...sources, { manual, webhooks, cron }]) {
    assert.deepEqual(ring("监控", { triggers }), { name: "监控", present: 1, total: 3, score: 33 });
  }
  assert.equal(ring("监控", { triggers: { manual, webhooks, cron },
    monitoring: { namespaces: ["test"] }, activity: [{}] }).score, 100);
});

test("disabled, unknown, array and non-boolean trigger inputs do not signal monitoring", () => {
  const disabled = { enabled: false };
  for (const triggers of [undefined, {}, ["shape-only"], { length: 1 }, { unknown: { enabled: true } },
    { manual: disabled, webhooks: disabled, cron: { healthCheck: disabled } },
    { manual: { enabled: "false" }, webhooks: { enabled: 1 } }, { cron: { other: { enabled: true } } }]) {
    assert.equal(ring("监控", { triggers }).present, 0, JSON.stringify(triggers));
  }
});

test("a PR must belong to this project and repository even when the same repo has legacy history", () => {
  const result = { changes: { pr: 8 } };
  const row = { ...task("local"), result, deliveryBinding: binding };
  const other = { projectScope: JSON.stringify(["other", project.repo]), policyHash: null };
  const invalid = [
    { ...task("empty"), deliveryBinding: emptyBinding },
    { ...task("legacy"), result },
    { ...row, deliveryBinding: emptyBinding },
    { ...row, deliveryBinding: other },
    { ...row, ...task("wrong-repo", "other/repository") },
  ];
  assert.deepEqual(invalid.map(item => ring("上线", { tasks: [item] }).present), [0, 0, 0, 0, 0]);
  assert.equal(ring("上线", { project: {}, tasks: [{ ...row, deliveryBinding: emptyBinding }] }).present, 0);
  assert.equal(ring("上线", { tasks: [...invalid, row] }).present, 1);
  assert.equal(ring("上线", { tasks: [{ ...row, approvalFlow: {} }], capabilities: { approve: true } }).score, 100);
});

test("scope alone and invalid PR numbers are not release signals", () => {
  const row = { ...task("bound"), deliveryBinding: binding };
  const invalid = [undefined, null, 0, -1, 1.25, "8", Number.MAX_SAFE_INTEGER + 1];
  for (const pr of invalid) {
    assert.equal(ring("上线", { tasks: [{ ...row, result: { changes: { pr } } }] }).present, 0, String(pr));
  }
  assert.equal(ring("上线", { tasks: [row] }).present, 0);
});

test("initialized Agent and Run zeros are ledger balances, never task or Worker reports", () => {
  const data = snapshot({ tasks: [task("new")] });
  const collab = { loaded: true, agents: [{ costTotal: 0 }], runs: [{ status: "queued", cost: 0 }] };
  const cost = costSummary(data, collab);
  assert.equal(cost.agentCost, "0（账面值）");
  assert.equal(cost.runCost, "0（账面值）");
  assert.equal(cost.taskCost, "未采集");
  assert.match(renderWorkerUsage(data), /Worker 调用费用<\/dt><dd>未采集/);
  assert.match(renderWorkerUsage(data), /快照任务费用<\/dt><dd>未采集/);
  for (const summary of [undefined, { ...collab, loaded: false },
    { loaded: true, agents: [{}, { costTotal: -1 }], runs: [{ cost: null }, { cost: "0" }] }]) {
    const missing = costSummary(data, summary);
    assert.equal(missing.agentCost, "未采集");
    assert.equal(missing.runCost, "未采集");
  }
});

test("only task measurements determine coverage, including true zero alongside partial ledger amounts", () => {
  const data = snapshot({ tasks: [
    { ...task("free"), result: { cost: 0 } }, task("unknown"),
    { ...task("foreign"), deliveryBinding: { projectScope: "other" }, result: { cost: 75 } },
  ] });
  const collab = { loaded: true, agents: [{ costTotal: 1.5 }, {}, { costTotal: 2 }],
    runs: [{ status: "blocked", cost: 0 }, { status: "waiting_approval", cost: 2 }] };
  const stats = overviewStats(data, collab, Date.parse(generatedAt));
  const cost = stats.decision.cost;
  assert.equal(cost.agentCost, "3.5（部分账面值）");
  assert.equal(cost.runCost, "2（账面值）");
  assert.equal(cost.blockedRuns, 1);
  assert.equal(cost.waitingRuns, 1);
  assert.equal(cost.taskCost, "0（已上报 1/2）");
  assert.deepEqual(stats.today, { amount: "0", reported: 1, total: 2 });
  assert.match(renderWorkerUsage(data), /快照任务费用<\/dt><dd>0（已上报 1\/2）/);
});
