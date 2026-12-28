import assert from "node:assert/strict";
import test from "node:test";
import { evaluateCostBudget } from "../packages/framework/src/cost-budget.mjs";

const max = Number.MAX_SAFE_INTEGER;
const input = (limitMicros, spentMicros, estimatedMicros) =>
  Object.freeze({ limitMicros, spentMicros, estimatedMicros });
const expected = (decision, reason, remainingMicros) => ({
  decision,
  reason,
  remainingMicros,
});
const invalid = expected("invalid", "invalid-input", null);

for (const [name, args, result] of [
  [
    "under the cap returns the balance before the estimate",
    [100, 40, 30],
    expected("within-budget", "within-limit", 60),
  ],
  [
    "the estimate may equal the remaining balance",
    [100, 40, 60],
    expected("within-budget", "within-limit", 60),
  ],
  [
    "one micro over the remaining balance opens the circuit",
    [100, 40, 61],
    expected("circuit-open", "estimate-exceeds-remaining", 60),
  ],
  [
    "already over the cap takes precedence over the estimate",
    [100, 101, 15],
    expected("circuit-open", "already-over-limit", 0),
  ],
  [
    "already over the cap also rejects a zero estimate",
    [100, 101, 0],
    expected("circuit-open", "already-over-limit", 0),
  ],
  [
    "at the cap permits a zero estimate",
    [100, 100, 0],
    expected("within-budget", "within-limit", 0),
  ],
  [
    "at the cap rejects a positive estimate",
    [100, 100, 1],
    expected("circuit-open", "estimate-exceeds-remaining", 0),
  ],
  [
    "a zero cap permits zero cost",
    [0, 0, 0],
    expected("within-budget", "within-limit", 0),
  ],
  [
    "a zero cap rejects positive spending",
    [0, 0, 1],
    expected("circuit-open", "estimate-exceeds-remaining", 0),
  ],
  [
    "maximum safe cap and estimate are valid",
    [max, 0, max],
    expected("within-budget", "within-limit", max),
  ],
  [
    "the last micro at the safe integer boundary is available",
    [max, max - 1, 1],
    expected("within-budget", "within-limit", 1),
  ],
  [
    "an out-of-range projected sum is over budget, not invalid input",
    [max, max - 1, 2],
    expected("circuit-open", "estimate-exceeds-remaining", 1),
  ],
]) {
  test(name, () => {
    const snapshot = input(...args);
    assert.deepEqual(evaluateCostBudget(snapshot), result);
    assert.deepEqual(evaluateCostBudget(snapshot), result);
    assert.deepEqual(Object.values(snapshot), args);
  });
}

for (const field of ["limitMicros", "spentMicros", "estimatedMicros"]) {
  test(`missing or invalid ${field} cannot produce a budget decision`, () => {
    const valid = { limitMicros: 100, spentMicros: 40, estimatedMicros: 30 };
    const missing = { ...valid };
    delete missing[field];
    assert.deepEqual(evaluateCostBudget(Object.freeze(missing)), invalid);
    for (const value of [
      undefined,
      null,
      false,
      "1",
      -1,
      0.5,
      NaN,
      Infinity,
      -Infinity,
      max + 1,
    ]) {
      assert.deepEqual(
        evaluateCostBudget(Object.freeze({ ...valid, [field]: value })),
        invalid,
      );
    }
  });
}

test("non-record inputs have no balance", () => {
  for (const value of [undefined, null, false, 1, "100", []]) {
    assert.deepEqual(evaluateCostBudget(value), invalid);
  }
});

test("invalid estimates are not hidden by an already overspent balance", () => {
  assert.deepEqual(evaluateCostBudget(input(100, 101, -1)), invalid);
});
