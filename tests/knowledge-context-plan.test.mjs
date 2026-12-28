import assert from "node:assert/strict";
import test from "node:test";
import { planKnowledgeContext } from "../packages/framework/src/knowledge-context-plan.mjs";

const entry = (id, bytes = 1, revision = "v1") => ({ id, revision, bytes });
const req = (id, priority = 0, revision = "v1") => ({ id, revision, priority });
const args = (budgetBytes, catalog, requests) => ({ budgetBytes, catalog, requests });
const planned = (selectedIds, omittedIds, usedBytes) => ({
  status: "planned", selectedIds, omittedIds, usedBytes,
});
const empty = (status) => ({ status, selectedIds: [], omittedIds: [], usedBytes: 0 });
const invalid = (input) => assert.deepEqual(planKnowledgeContext(input), empty("invalid-input"));
const broken = (input) => assert.deepEqual(planKnowledgeContext(input), empty("broken-reference"));

test("empty and unrequested entries select no data", () => {
  assert.deepEqual(planKnowledgeContext(args(0, [], [])), planned([], [], 0));
  assert.deepEqual(planKnowledgeContext(args(20, [entry("not-requested")], [])), planned([], [], 0));
});

test("a whole reference that just fits is selected; one byte short omits it", () => {
  const check = (b) => planKnowledgeContext(args(b, [entry("A", 9)], [req("A")]));
  assert.deepEqual(check(9), planned(["A"], [], 9));
  assert.deepEqual(check(8), planned([], ["A"], 0));
  assert.deepEqual(check(0), planned([], ["A"], 0));
});

test("priority precedes size and is not a global count optimizer", () => {
  const input = args(6, [entry("A", 3), entry("B", 3), entry("Z", 6)],
    [req("A", 5), req("B", 5), req("Z", 9)]);
  assert.deepEqual(planKnowledgeContext(input), planned(["Z"], ["A", "B"], 6));
});

test("continue after a too-large entry and preserve processing order separately", () => {
  const input = args(7, [entry("A", 4), entry("b", 8), entry("C", 5), entry("D", 3)],
    [req("D", 1), req("C", 2), req("b", 9), req("A", 3)]);
  assert.deepEqual(planKnowledgeContext(input), planned(["A", "D"], ["b", "C"], 7));
});

test("equal priority sorts by ordinal ID independent of catalog and request order", () => {
  const ids = ["a0", "Z", "A", "a", "0"];
  const catalog = ids.map((id) => entry(id));
  const requests = ids.map((id) => req(id, 4));
  const expected = planned(["0", "A", "Z"], ["a", "a0"], 3);
  assert.deepEqual(planKnowledgeContext(args(3, catalog, requests)), expected);
  assert.deepEqual(planKnowledgeContext(args(3, [...catalog].reverse(), [...requests].reverse())), expected);
});

test("resolve every reference before planning even when an earlier item would fit", () => {
  broken(args(5, [entry("A", 5)], [req("A", 9), req("B")]));
  broken(args(0, [entry("A")], [req("a")]));
});

test("revision must match exactly even when the budget is zero", () => {
  broken(args(1, [entry("A")], [req("A", 9, "v2")]));
  broken(args(0, [entry("A")], [req("A", 0, "V1")]));
});

test("catalog and request IDs must each be unique regardless of revision", () => {
  invalid(args(3, [entry("A"), entry("A", 2, "v2")], []));
  invalid(args(3, [entry("A")], [req("A"), req("A", 9, "v2")]));
});

test("invalid shape or duplicate takes precedence over missing or stale references", () => {
  invalid(args(2, [entry("A"), entry("A")], [req("missing")]));
  invalid(args(0, [entry("A", 0)], [req("A", 0, "stale")]));
  invalid(args(3, [entry("ok"), entry("bad", -1)], [req("ok")]));
});

test("only ordinary declared fields are accepted, not inline content or policy overrides", () => {
  for (const input of [null, [], {}, { budgetBytes: 0, catalog: [] },
    { ...args(3, [], []), extra: 1 }, args(3, null, []), args(3, [], {}),
    args(3, [{ ...entry("A"), body: "synthetic text" }], [req("A")]),
    args(3, [entry("A")], [{ ...req("A"), bytes: 0 }]),
    args(3, [{ id: "A", bytes: 1 }], []), args(3, [], [{ id: "A", priority: 0 }])]) invalid(input);
});

test("budgets, byte counts, and priorities reject out-of-contract numbers", () => {
  for (const b of [-1, 0.5, "1", null, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1]) invalid(args(b, [], []));
  for (const b of [0, -1, 1.5, "1", NaN, Infinity, Number.MAX_SAFE_INTEGER + 1]) invalid(args(2, [entry("A", b)], []));
  for (const p of [-1, 10, 0.5, null, "9", NaN, Infinity]) invalid(args(1, [entry("A")], [req("A", p)]));
});

test("safe integer maximum stays exact and no amount above the budget is admitted", () => {
  const m = Number.MAX_SAFE_INTEGER;
  const input = args(m, [entry("A", m - 1), entry("B", 2), entry("C", 1)],
    [req("A", 3), req("B", 2), req("C", 1)]);
  assert.deepEqual(planKnowledgeContext(input), planned(["A", "C"], ["B"], m));
});

test("labels allow boundary lengths and reject malformed labels on either side", () => {
  const full = "0" + "x".repeat(63);
  assert.deepEqual(planKnowledgeContext(args(2, [entry(full, 2, "A.b_c-0")],
    [req(full, 9, "A.b_c-0")])), planned([full], [], 2));
  for (const label of ["", " ", "-A", "_x", ".v1", "A/B", "a b", "标签", "a".repeat(65), 1]) {
    invalid(args(1, [entry(label)], [])); invalid(args(1, [entry("A", 1, label)], []));
    invalid(args(1, [], [req(label)])); invalid(args(1, [], [req("A", 0, label)]));
  }
});

test("128 entries accepted, excess on either side cannot return a partial plan", () => {
  const ids = Array.from({ length: 128 }, (_, i) => "x" + String(i).padStart(3, "0"));
  const catalog = ids.map((id) => entry(id)), requests = ids.map((id) => req(id));
  assert.deepEqual(planKnowledgeContext(args(128, catalog, requests)), planned(ids, [], 128));
  invalid(args(128, [...catalog, entry("extra")], requests));
  invalid(args(128, catalog, [...requests, req("extra")]));
});

test("frozen input stays unchanged and repeated calls make identical decisions", () => {
  const catalog = Object.freeze([Object.freeze(entry("B")), Object.freeze(entry("A"))]);
  const requests = Object.freeze([Object.freeze(req("B")), Object.freeze(req("A"))]);
  const input = Object.freeze(args(1, catalog, requests));
  const expected = planned(["A"], ["B"], 1);
  assert.deepEqual(planKnowledgeContext(input), expected);
  assert.deepEqual(planKnowledgeContext(input), expected);
  assert.deepEqual(requests.map((r) => r.id), ["B", "A"]);
});
