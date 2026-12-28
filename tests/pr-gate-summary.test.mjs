import assert from "node:assert/strict";
import test from "node:test";
import { summarizePrGates } from "../packages/framework/src/pr-gate-summary.mjs";

const receipt = (id, status = "pass", headId = "head-X") => ({ id, headId, status });
const args = (checks, requiredIds = ["A"], overrides = {}) => ({
  headId: "head-X", isDraft: false, hasConflicts: false, unresolvedBlocking: 0, requiredIds, checks, ...overrides,
});
const out = (recommendation, reasons = [], missingIds = []) => ({ mode: "advisory-only", recommendation, reasons, missingIds });
const invalid = out("blocked", ["invalid-input"]);
const check = (input, expected) => assert.deepEqual(summarizePrGates(input), expected);

for (const [status, expected] of [
  ["pass", out("human-review")], ["fail", out("blocked", ["required-failed"])],
  ["skipped", out("wait", ["required-incomplete"])], ["neutral", out("wait", ["required-incomplete"])],
  ["pending", out("wait", ["required-incomplete"])],
]) {
  test("current required check status: " + status, () => check(args([receipt("A", status)]), expected));
}

test("only current required checks contribute; optional or stale outcomes are not substitutes", () => {
  check(args([receipt("A", "pass", "old"), receipt("optional")]), out("wait", ["required-missing"], ["A"]));
  check(args([receipt("A", "fail", "old"), receipt("optional", "fail"), receipt("A")]), out("human-review"));
  check(args([receipt("A", "pass", "old"), receipt("A", "fail")]), out("blocked", ["required-failed"]));
});

test("draft alone waits even with all present; conflict or unresolved finding alone blocks", () => {
  const passed = [receipt("A")];
  check(args(passed, ["A"], { isDraft: true }), out("wait", ["draft"]));
  check(args(passed, ["A"], { hasConflicts: true }), out("blocked", ["conflicts"]));
  check(args(passed, ["A"], { unresolvedBlocking: 1_000_000 }), out("blocked", ["blocking-findings"]));
});

test("collect every reason once in precedence order; sort missing IDs independently", () => {
  const input = args([receipt("A", "pending"), receipt("B", "fail"), receipt("C", "neutral"),
    receipt("D", "fail"), receipt("a", "pass", "old")], ["a", "B", "A", "D", "Z", "C"],
  { isDraft: true, hasConflicts: true, unresolvedBlocking: 2 });
  check(input, out("blocked", ["conflicts", "blocking-findings", "required-failed", "draft",
    "required-missing", "required-incomplete"], ["Z", "a"]));
});

test("distinct heads may carry the same check, duplicate check-head pairs are invalid", () => {
  check(args([receipt("A", "pending", "old"), receipt("A", "pass")]), out("human-review"));
  for (const head of ["head-X", "old"]) {
    check(args([receipt("B", "pending", head), receipt("B", "pass", head), receipt("A")]), invalid);
  }
  check(args([receipt("A"), receipt("A")]), invalid);
});

test("IDs are case-sensitive; unknown shape or invalid check may not be hidden by filtering", () => {
  check(args([receipt("a")]), out("wait", ["required-missing"], ["A"]));
  for (const bad of [receipt("optional", "unknown", "old"), receipt("x", "PASS"), receipt("x", "pass", "bad/label"),
    { id: "A", status: "pass" }, { ...receipt("A"), extra: true }, null]) {
    check(args([bad], ["A"], { hasConflicts: true }), invalid);
  }
});

test("required list cannot be empty, duplicated, malformed or wider than 32", () => {
  for (const ids of [[], ["A", "A"], ["_A"], ["a".repeat(65)], [1], null,
    Array.from({ length: 33 }, (_, i) => "x" + i)]) check(args([], ids), invalid);
  const labels = Array.from({ length: 32 }, (_, i) => "r" + String(i).padStart(2, "0"));
  labels[31] = "z" + "X".repeat(63);
  check(args([], [...labels].reverse()), out("wait", ["required-missing"], labels));
});

test("64 receipts are accepted and the 65th invalidates the whole summary", () => {
  const rows = Array.from({ length: 64 }, (_, i) => receipt("r" + i));
  check(args(rows, ["r0"]), out("human-review"));
  check(args([...rows, receipt("extra")], ["r0"]), invalid);
});

test("booleans, count and exact outer fields are validated before any recommendation", () => {
  for (const bad of [null, [], {}, args([], ["A"], { extra: false }), args({}),
    args([], ["A"], { isDraft: 0 }), args([], ["A"], { hasConflicts: "false" }),
    args([], ["A"], { headId: "" }), args([], ["A"], { headId: "A\n" })]) check(bad, invalid);
  for (const n of [-1, 1_000_001, 1.1, "1", Infinity, NaN]) check(args([], ["A"], { unresolvedBlocking: n }), invalid);
});

test("frozen input and its permutation produce the same minimal advisory", () => {
  const checks = Object.freeze([Object.freeze(receipt("z")), Object.freeze(receipt("B", "skipped"))]);
  const ids = Object.freeze(["z", "A", "B"]);
  const input = Object.freeze(args(checks, ids));
  const expected = out("wait", ["required-missing", "required-incomplete"], ["A"]);
  check(input, expected);
  check(args([...checks].reverse(), [...ids].reverse()), expected);
  check(input, expected);
  assert.deepEqual(ids, ["z", "A", "B"]);
});
