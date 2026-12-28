import test from "node:test";
import assert from "node:assert/strict";
import {
  appendWorkbenchRecord,
  validateWorkbenchRecords,
} from "../apps/healing-hub/src/workbench-records.mjs";
import { deriveDraft } from "../apps/healing-hub/src/testing-governance-model.mjs";

const project = { id: "fixture-app", repo: "example/app" };
const req = {
  projectId: project.id, repo: project.repo, requirementRef: "REQ-101",
  revision: "1", contractHash: "a".repeat(64), baselineSha: "b".repeat(40),
  treeSha: "c".repeat(40), title: "新增配置复制功能",
};
const rule = {
  title: "复制", statement: "副本保留开关值，编辑副本不影响原件。",
  category: "pattern", sourceRefs: ["fixture:rules/copy"], baselineSha: req.baselineSha,
};

function fromLedger() {
  const state = {};
  const append = (expectedVersion, actor, status, reviewNote) => appendWorkbenchRecord(
    state, project,
    { kind: "knowledge", key: "copy", expectedVersion, payload: { ...rule, status, reviewNote } },
    actor, "2026-12-27T00:00:00.000Z",
  );
  append(0, "fixture-author", "candidate", "");
  append(1, "fixture-reviewer", "approved", "已核对规则");
  const restored = JSON.parse(JSON.stringify(state.workbenchRecords));
  validateWorkbenchRecords(restored);
  return restored;
}

const draft = (records) => deriveDraft(req, ["copy"], { records, budgetBytes: 6000 });

test("normal approved workbench knowledge produces a sourced copy draft", () => {
  const rows = fromLedger();
  const result = draft(rows);
  assert.deepEqual(result.gaps, []);
  assert.equal(result.cases.length, 1);
  const c = result.cases[0];
  assert.equal(c.relationKey, "copy");
  assert.deepEqual(c.expected, [rule.statement]);
  assert.equal(c.knowledgeRef.contentDigest, rows[1].digest);
  assert.equal(c.knowledgeRef.version, 2);
  assert.match(c.semanticDigest, /^[0-9a-f]{64}$/);
  assert.match(result.planDigest, /^[0-9a-f]{64}$/);
});

test("equivalent JSON member order preserves the full case and plan digests", () => {
  const rows = fromLedger();
  const other = rows.map((r) => ({
    ...r, payload: Object.fromEntries(Object.entries(r.payload).reverse()),
  }));
  validateWorkbenchRecords(other);
  const a = draft(rows), b = draft(other);
  assert.equal(a.cases.length, 1);
  assert.deepEqual(b.gaps, [], "same business fields must not become a missing-source gap");
  assert.equal(b.cases.length, 1);
  assert.match(a.cases[0].semanticDigest, /^[0-9a-f]{64}$/);
  assert.match(a.planDigest, /^[0-9a-f]{64}$/);
  assert.equal(b.cases[0].semanticDigest, a.cases[0].semanticDigest);
  assert.equal(b.planDigest, a.planDigest);
});
