import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { normalizeWorkbenchPayload } from "../apps/healing-hub/src/workbench-records.mjs";
import { deriveDraft } from "../apps/healing-hub/src/testing-governance-model.mjs";

// P0.1: an internal draft from a pinned requirement + PM-selected relation keys.
// These are synthetic workbench knowledge records, not external case mappings,
// generated programs, or evidence that any test of an application has run.
const digest = (value) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const req = {
  projectId: "fixture-app",
  repo: "example/app",
  requirementRef: "REQ-100",
  revision: "3",
  contractHash: "a".repeat(64),
  baselineSha: "b".repeat(40),
  treeSha: "c".repeat(40),
  title: "应用新增深度思考开关",
};
const rules = {
  copy: ["复制", "复制时副本继承开启值；关闭副本开关后，原应用仍开启。"],
  roundtrip: ["导入导出", "导出再导入后，开关值和相同输入下的配置行为均保留。"],
  publish: ["发布", "模拟发布后读取已发布版本，不能以尚未发布的草稿值作证。"],
  debug: ["调试", "调试会话可观察当前草稿的开关值，不修改已发布版本。"],
  template: ["模板", "从模板创建的实例保留开关值；修改实例不改模板。"],
  audit: ["审计", "已约定的更新操作在审计记录中与操作者、操作和目标对应。"],
};
const keys = Object.keys(rules);
const scope = (id, repo) => JSON.stringify([id, repo]);

function record(key, { version = 2, project = scope(req.projectId, req.repo), patch = {} } = {}) {
  const [title, statement] = rules[key];
  const input = {
    title, statement, category: "pattern", status: "approved",
    baselineSha: req.baselineSha, sourceRefs: ["fixture:rules/" + key],
    reviewNote: "合成经验已审核", ...patch,
  };
  // The missing-source fixture deliberately represents an incomplete input,
  // not a record that the ledger could store. Keep that control unchanged.
  const payload = input.sourceRefs.length ? normalizeWorkbenchPayload("knowledge", input) : input;
  return {
    kind: "knowledge", project, key, version, payload, digest: digest(payload),
    actor: "fixture-reviewer", at: "2026-12-27T00:00:00.000Z",
  };
}

function draft(records, { selected = keys, requirement = req, budgetBytes = 6000 } = {}) {
  return deriveDraft(requirement, selected, { records, budgetBytes });
}

function textLines(value) {
  assert.ok(Array.isArray(value) && value.length > 0, "缺少结构化业务描述");
  assert.ok(value.every((line) => typeof line === "string" && line.trim().length > 0));
  return value.join(" ");
}

function expectGap(result, key) {
  assert.equal(result.cases.some((c) => c.relationKey === key), false, "无依据不得设计该项");
  const matching = result.gaps.filter((g) => g.relationKey === key);
  assert.equal(matching.length, 1, "缺项必须显式可见且不能重复");
  assert.ok(typeof matching[0].reason === "string" && matching[0].reason.trim());
}

test("one synthetic toggle produces six sourced internal drafts without ZenTao or a model", () => {
  const rows = keys.map((k) => record(k));
  const result = draft(rows);
  assert.deepEqual(result.gaps, []);
  assert.deepEqual(result.cases.map((c) => c.relationKey).sort(), [...keys].sort());
  assert.equal(new Set(result.cases.map((c) => c.caseId)).size, keys.length);
  for (const c of result.cases) {
    assert.ok(typeof c.caseId === "string" && c.caseId.trim());
    assert.ok(Number.isSafeInteger(c.caseVersion) && c.caseVersion > 0);
    assert.equal(c.required, true);
    textLines(c.preconditions);
    textLines(c.steps);
    textLines(c.expected);
    assert.ok(typeof c.evidenceType === "string" && c.evidenceType.trim());
    const original = rows.find((r) => r.key === c.relationKey);
    assert.equal(c.knowledgeRef.key, original.key);
    assert.equal(c.knowledgeRef.version, original.version);
    assert.equal(c.knowledgeRef.contentDigest, original.digest);
    assert.deepEqual(c.knowledgeRef.sourceRefs, original.payload.sourceRefs);
  }
  assert.match(result.knowledgeDigest, /^[a-f0-9]{64}$/);
  assert.match(result.planDigest, /^[a-f0-9]{64}$/);
});

test("copy case distinguishes the copy's value from the original after editing the copy", () => {
  const result = draft([record("copy")], { selected: ["copy"] });
  assert.equal(result.cases.length, 1);
  const c = result.cases[0];
  const actions = textLines(c.steps);
  const outcomes = textLines(c.expected);
  assert.match(actions, /复制|创建副本/);
  assert.match(actions, /(?:关闭|修改|切换).{0,16}(?:副本|复制品)|(?:副本|复制品).{0,16}(?:关闭|修改|切换)/u);
  assert.match(outcomes, /(?:副本|复制品).{0,20}(?:开启|已开|继承|相同|一致)/u);
  assert.match(outcomes, /(?:原应用|原件|源应用|原始应用).{0,20}(?:开启|已开|保持|不变|不受影响)/u);
});

test("explicit Chinese release relation survives sentence-only lexical mismatch", () => {
  const result = draft([record("publish"), record("debug")], { selected: ["publish"] });
  assert.deepEqual(result.gaps, []);
  assert.deepEqual(result.cases.map((c) => c.relationKey), ["publish"]);
  assert.deepEqual(result.cases[0].knowledgeRef.sourceRefs, ["fixture:rules/publish"]);
});

test("same frozen inputs replay the same cases and digests irrespective of independent row order", () => {
  const rows = keys.map((k) => record(k));
  const a = draft(rows);
  const b = draft([...rows].reverse());
  assert.deepEqual(b, a);
});

test("re-review of unchanged semantics preserves case identity and semantic version", () => {
  const row = record("copy");
  const next = record("copy", { version: 3, patch: { sourceRefs: ["fixture:rules/copy-v3"] } });
  const a = draft([row], { selected: ["copy"] });
  const b = draft([row, next], { selected: ["copy"], requirement: { ...req, revision: "4", contractHash: "d".repeat(64) } });
  assert.equal(a.cases.length, 1);
  assert.equal(b.cases.length, 1);
  assert.equal(b.cases[0].caseId, a.cases[0].caseId);
  assert.equal(b.cases[0].caseVersion, a.cases[0].caseVersion);
  assert.equal(b.cases[0].knowledgeRef.version, 3);
  assert.notEqual(b.knowledgeDigest, a.knowledgeDigest);
  assert.notEqual(b.planDigest, a.planDigest);
});

const exclusions = [
  ["missing knowledge", []],
  ["unapproved knowledge", [record("audit", { patch: { status: "candidate" } })]],
  ["superseded approval", [record("audit"), record("audit", { version: 3, patch: { status: "stale" } })]],
  ["source reference absent", [record("audit", { patch: { sourceRefs: [] } })]],
  ["another code baseline", [record("audit", { patch: { baselineSha: "e".repeat(40) } })]],
  ["same repo but another project", [record("audit", { project: scope("fixture-b", req.repo) })]],
  ["same project id but another repo", [record("audit", { project: scope(req.projectId, "example/other") })]],
];

for (const [reason, unavailable] of exclusions) {
  test("missing evidence stays a visible gap: " + reason, () => {
    const result = draft([record("copy"), ...unavailable], { selected: ["copy", "audit"] });
    assert.deepEqual(result.cases.map((c) => c.relationKey), ["copy"]);
    expectGap(result, "audit");
    assert.equal(result.gaps.length, 1);
  });
}

test("evidence omitted by byte budget remains visibly incomplete", () => {
  const result = draft([record("template")], { selected: ["template"], budgetBytes: 1 });
  expectGap(result, "template");
});
