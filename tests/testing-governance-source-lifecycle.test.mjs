import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { buildSourceLedger } from "../apps/healing-hub/src/testing-governance-sources.mjs";

// One catalogue, three dates. A change of asOf is the only varying input.
const hash = (s) => createHash("sha256").update(s).digest("hex");
const request = {
  projectId: "orders", repo: "example/orders", requirementRef: "REQ-7", revision: 1,
  title: "Order display", contractHash: hash("order display"), baselineSha: "a".repeat(40),
  treeSha: "b".repeat(40), allowedPaths: ["docs/"], ruleVersion: "1",
  budget: { perFileBytes: 512, totalReadBytes: 4096, contextBytes: 2048 },
};
const plan = ["index", "story", "contract", "display-order", "test-meta", "history"].map((key, i) => ({
  step: i + 2, key, mode: i === 4 ? "metadata" : "full", template: "list-view", required: true, priority: 1,
}));
function source(key, version, content, extra = {}) {
  return {
    projectId: request.projectId, repo: request.repo, baselineSha: request.baselineSha, treeSha: request.treeSha,
    key, version, path: "docs/" + key + ".md", content, contentDigest: hash(content),
    byteLength: Buffer.byteLength(content), date: "2026-11-01", status: "available", ...extra,
  };
}
const catalog = [
  ...plan.filter((p) => p.step !== 5).map((p) => source(p.key, 1, p.key)),
  source("display-order", 1, "按创建时间排序", { status: "approved", effectiveFrom: "2026-11-01" }),
  source("display-order", 2, "按交付时间排序", {
    status: "approved", date: "2026-12-01", effectiveFrom: "2026-12-10",
    effectiveTo: "2026-12-20", supersedes: [1],
  }),
];
function evaluate(asOf) {
  const l = buildSourceLedger({ ...request, asOf }, plan, catalog);
  return {
    l, selected: l.steps.find((s) => s.step === 5).items.filter((e) => e.decision === "adopted").map((e) => e.version),
  };
}

test("the earlier approved ordering remains in effect before its successor starts", () => {
  const { l, selected } = evaluate("2026-12-08");
  assert.deepEqual(selected, [1]);
  assert.equal(l.readiness, "ready");
  assert.deepEqual(l.gaps, []);
});

test("the approved replacement is selected during its effective period", () => {
  const { l, selected } = evaluate("2026-12-15");
  assert.deepEqual(selected, [2]);
  assert.equal(l.readiness, "ready");
  assert.deepEqual(l.gaps, []);
});

test("expiry does not reinstate a retired decision without new approval", () => {
  const { l, selected } = evaluate("2026-12-23");
  assert.deepEqual(selected, [], "no currently effective display-order approval");
  assert.equal(l.readiness, "needs-input");
  assert.ok(l.gaps.some((g) => g.step === 5 && g.key === "display-order" && g.required === true));
});
