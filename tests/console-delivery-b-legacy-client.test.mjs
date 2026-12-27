import assert from "node:assert/strict";
import test from "node:test";
import { createV20Client } from "../apps/console/public/v20/api/client.js";
import { deliveryList } from "../apps/console/public/v20/domains/operations/delivery-model.js";
import { json, snapshot } from "../apps/console/test/helpers/snapshot.mjs";
import { publicTask } from "../apps/healing-hub/src/console-domain.mjs";
import { bindingFor, delivered, generatedAt, project, scope } from "./fixtures/delivery-b-evidence.mjs";

test("a normal delivery response from the preceding V20 wire format retains the task without promoting its old CI summary", async (t) => {
  const entry = delivered(7);
  const binding = bindingFor(entry);
  // Same ordinary prior-version result/CI fixture as console-v20-delivery; no release evidence was collected.
  entry.verification = { schemaVersion: 1, provider: "github", status: "passed", checkedAt: generatedAt,
    target: binding.target, checks: { pullRequest: "pass", commit: "pass", files: "pass", ci: "pass" },
    statuses: [{ context: "fixture", state: "success", id: 1, updatedAt: generatedAt }],
    message: "Fixture CI complete" };
  const current = { ...publicTask(entry), deliveryEvidence: {
    mode: "fixture", artifacts: [], environments: [], reasons: ["archive-missing"],
  } };
  // b206cbe2 published precisely these two binding fields. A normal old response has no origin field.
  const legacy = { ...current, deliveryBinding: { projectScope: scope(project), policyHash: binding.target.policyHash } };
  const base = snapshot({ project, generatedAt });
  const wire = (item, revision) => ({ view: "delivery", mode: "live", revision, generatedAt, project,
    storage: { status: "read-only" }, auth: base.auth, csrfToken: base.csrfToken, tasks: [item] });
  const req = [], delivery = "/api/healing/workbench/delivery";
  const replies = [wire(current, 2), wire(legacy, 3)];
  const app = createV20Client({ fetch: async (path, init) => {
    req.push([init.method, path]);
    assert.equal(init.method, "GET");
    if (path === "/api/healing/snapshot") return json(base);
    assert.equal(path, delivery);
    assert.ok(replies.length, "no request beyond the two local JSON responses");
    return json(replies.shift());
  } });
  await app.read();
  const control = await app.read({ delivery: true });
  assert.equal(deliveryList(control).rows[0].entry.task.id, entry.task.id);
  t.diagnostic("current-format control accepted; next response is the normal older server format");
  assert.equal(Object.hasOwn(legacy.deliveryBinding, "policyOrigin"), false);
  const view = await app.read({ delivery: true });
  assert.deepEqual(req, [["GET", "/api/healing/snapshot"], ["GET", delivery], ["GET", delivery]]);
  assert.equal(view.revision, 3);
  const list = deliveryList(view, { deliveryQuery: "#" + entry.result.changes.pr });
  assert.equal(list.total, 1);
  assert.equal(list.rows.length, 1, "the previous-format delivery remains searchable by PR");
  const [row] = list.rows;
  assert.deepEqual(row.entry.deliveryBinding.policyOrigin, {
    status: "unverified", recordRef: null, frozenRevision: null, reasonCode: "policy-origin-missing",
  });
  assert.equal(row.entry.deliveryBinding.policyHash, null, "the received digest is not a current trusted binding");
  assert.equal(row.ci.state, "unknown", "a prior positive receipt is not new confirmation without an origin");
  assert.deepEqual([row.entry.task.id, row.entry.title, row.entry.task.payload.repo, row.target.prNumber,
    row.target.headCommitSha, row.target.expectedTreeSha, row.activity.files, row.entry.task.payload.context.source.buildNumber],
  [entry.task.id, entry.title, project.repo, entry.result.changes.pr, entry.result.changes.commit,
    entry.proposal.candidate.treeSha, entry.result.changes.files, entry.task.payload.context.source.buildNumber]);
});
