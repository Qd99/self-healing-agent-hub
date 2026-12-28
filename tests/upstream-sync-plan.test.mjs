import assert from "node:assert/strict";
import test from "node:test";
import { classifyUpstreamPlan } from "../packages/framework/src/upstream-sync-plan.mjs";

const plan = (baseVersion, targetVersion, changedIds = ["A"], selectedIds = ["A"]) => ({
  baseVersion, targetVersion, changedIds, selectedIds,
});
const out = (status, change, selectedIds = []) => ({ status, change, selectedIds });
const invalid = (input) => assert.deepEqual(classifyUpstreamPlan(input), out("invalid-input", "unknown"));

for (const [from, to, change, status] of [
  ["1.2.2", "1.2.10", "patch", "review-candidate"],
  ["1.2.10", "1.10.0", "minor", "review-candidate"],
  ["2.99.99", "10.0.0", "major", "manual-review"],
  ["0.0.0", "0.0.1", "patch", "manual-review"],
  ["0.2.99", "0.10.0", "minor", "manual-review"],
  ["0.99.1", "1.0.0", "major", "manual-review"],
  ["10.0.0", "2.99.99", "downgrade", "manual-review"],
  ["1.10.0", "1.2.99", "downgrade", "manual-review"],
  ["1.2.10", "1.2.2", "downgrade", "manual-review"],
]) {
  test(from + " to " + to + " is a " + change + " with " + status, () => {
    assert.deepEqual(classifyUpstreamPlan(plan(from, to)), out(status, change, ["A"]));
  });
}

test("same version is a no-op only for an empty manifest", () => {
  assert.deepEqual(classifyUpstreamPlan(plan("2.0.0", "2.0.0", [], [])), out("no-change", "same"));
  for (const selected of [[], ["A"]]) {
    assert.deepEqual(classifyUpstreamPlan(plan("2.0.0", "2.0.0", ["A"], selected)),
      out("inconsistent-plan", "same"));
  }
});

test("a selection outside the changed manifest is inconsistent for each version relation", () => {
  for (const [target, change] of [
    ["1.0.0", "same"], ["0.9.0", "downgrade"], ["1.0.1", "patch"],
    ["1.1.0", "minor"], ["2.0.0", "major"],
  ]) {
    assert.deepEqual(classifyUpstreamPlan(plan("1.0.0", target, ["A"], ["A", "a"])),
      out("inconsistent-plan", change));
  }
});

test("an upgrade with no selected IDs needs manual review", () => {
  for (const changed of [[], ["A"]]) {
    assert.deepEqual(classifyUpstreamPlan(plan("1.0.0", "1.1.0", changed, [])),
      out("manual-review", "minor"));
  }
});

test("partial selection is exact, ordered independently of both input lists and immutable", () => {
  const changed = Object.freeze(["z", "B", "b", "A", "0"]);
  const selected = Object.freeze(["b", "A", "0", "B"]);
  const input = Object.freeze(plan("1.0.0", "1.0.1", changed, selected));
  const expected = out("review-candidate", "patch", ["0", "A", "B", "b"]);
  assert.deepEqual(classifyUpstreamPlan(input), expected);
  assert.deepEqual(classifyUpstreamPlan(input), expected);
  assert.deepEqual(classifyUpstreamPlan(plan("1.0.0", "1.0.1", [...changed].reverse(), [...selected].reverse())), expected);
  assert.deepEqual(selected, ["b", "A", "0", "B"]);
});

test("both version fields require three bounded canonical decimal components", () => {
  for (const value of ["", "1.2", "1.2.3.4", "1.02.3", "00.0.0", "1.0.00",
    "1.0.0-alpha", "1.0.0+build", "v1.0.0", "1.0.0 ", " 1.0.0", "1.0.0\n",
    "1e2.0.0", "-1.0.0", "1.0.０", "1000000.0.0", "0.1000000.0", "0.0.1000000", null, 1]) {
    invalid(plan(value, "1.0.0")); invalid(plan("1.0.0", value));
  }
  assert.deepEqual(classifyUpstreamPlan(plan("999999.999999.999998", "999999.999999.999999")),
    out("review-candidate", "patch", ["A"]));
});

test("both ID sets reject malformed, duplicate or excess values before version routing", () => {
  for (const bad of [null, {}, [""], [" a"], ["_a"], ["A/B"], ["x\n"], [23], ["A", "A"], ["a".repeat(65)]]) {
    invalid(plan("1.0.0", "2.0.0", bad, ["missing"]));
    invalid(plan("1.0.0", "1.0.0", ["A"], bad));
  }
  const ids = Array.from({ length: 128 }, (_, i) => "x" + String(i).padStart(3, "0"));
  ids[127] = "z" + "0".repeat(63);
  assert.deepEqual(classifyUpstreamPlan(plan("1.0.0", "1.1.0", ids, [...ids].reverse())),
    out("review-candidate", "minor", ids));
  invalid(plan("1.0.0", "1.1.0", [...ids, "extra"], []));
  invalid(plan("1.0.0", "1.1.0", ids, [...ids, "extra"]));
});

test("outer shape is strict and never interprets operational data", () => {
  for (const bad of [null, [], {}, { ...plan("1.0.0", "1.1.0"), extra: true },
    { baseVersion: "1.0.0", targetVersion: "1.1.0", changedIds: [] }]) invalid(bad);
});
