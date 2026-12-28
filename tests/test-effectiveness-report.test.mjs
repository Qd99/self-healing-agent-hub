import test from "node:test";
import assert from "node:assert/strict";
import { evaluateTestEffectiveness as evaluate } from "../packages/framework/src/test-effectiveness-report.mjs";

function sample() {
  return {
    mutation: { total: 10, killed: 6, survived: 2, equivalent: 2, unresolved: 0 },
    assertions: { total: 4, detected: 2, missed: 2, unresolved: 0 },
    thresholds: { mutationBps: 7500, assertionBps: 5000 },
  };
}
function expected(verdict, mutationScoreBps, assertionDetectionBps) {
  return { mode: "advisory-only", verdict, mutationScoreBps, assertionDetectionBps };
}
const invalid = expected("invalid", null, null);

test("threshold equality counts; equivalent mutants are not in the denominator", () => {
  assert.deepEqual(evaluate(sample()), expected("meets-thresholds", 7500, 5000));
});
test("mutation and assertion evidence are not interchangeable", () => {
  const input = sample();
  input.thresholds.assertionBps = 5100;
  assert.deepEqual(evaluate(input), expected("below-threshold", 7500, 5000));
  input.thresholds = { mutationBps: 7501, assertionBps: 0 };
  assert.deepEqual(evaluate(input), expected("below-threshold", 7500, 5000));
});
test("an unresolved mutant leaves the report incomplete even with sufficient partial scores", () => {
  const input = sample();
  input.mutation.total += 1;
  input.mutation.unresolved = 1;
  assert.deepEqual(evaluate(input), expected("incomplete", 7500, 5000));
});
test("an unresolved assertion trial leaves the whole report incomplete", () => {
  const input = sample();
  input.assertions.total += 2;
  input.assertions.unresolved = 2;
  assert.deepEqual(evaluate(input), expected("incomplete", 7500, 5000));
});
test("all equivalent is not a perfect mutation score, even with a zero threshold", () => {
  const input = sample();
  input.mutation = { total: 10, killed: 0, survived: 0, equivalent: 10, unresolved: 0 };
  input.thresholds.mutationBps = 0;
  assert.deepEqual(evaluate(input), expected("incomplete", null, 5000));
});
test("no assertion controls is unknown, not zero or a pass", () => {
  const input = sample();
  input.assertions = { total: 0, detected: 0, missed: 0, unresolved: 0 };
  input.thresholds.assertionBps = 0;
  assert.deepEqual(evaluate(input), expected("incomplete", 7500, null));
});
test("zero and full scores are valid endpoints when support exists", () => {
  const input = sample();
  input.mutation = { total: 2, killed: 0, survived: 2, equivalent: 0, unresolved: 0 };
  input.assertions = { total: 2, detected: 2, missed: 0, unresolved: 0 };
  input.thresholds = { mutationBps: 0, assertionBps: 10000 };
  assert.deepEqual(evaluate(input), expected("meets-thresholds", 0, 10000));
});
test("fractional basis points are floored rather than rounded", () => {
  const input = sample();
  input.mutation = { total: 3, killed: 2, survived: 1, equivalent: 0, unresolved: 0 };
  input.thresholds.mutationBps = 6667;
  assert.deepEqual(evaluate(input), expected("below-threshold", 6666, 5000));
});
test("a safe-integer ratio just below the threshold never rounds up at scale", () => {
  const input = sample();
  const total = 9007199254740991, killed = 9006298534815516;
  input.mutation = { total, killed, survived: total - killed, equivalent: 0, unresolved: 0 };
  input.thresholds.mutationBps = 9999;
  assert.deepEqual(evaluate(input), expected("below-threshold", 9998, 5000));
});
test("both conservation laws apply independently", () => {
  for (const section of ["mutation", "assertions"]) {
    const input = sample();
    input[section].total += 1;
    assert.deepEqual(evaluate(input), invalid);
  }
});
test("unsafe sums cannot round back to the declared total", () => {
  const input = sample();
  input.mutation = { total: Number.MAX_SAFE_INTEGER, killed: Number.MAX_SAFE_INTEGER, survived: 1, equivalent: 0, unresolved: 0 };
  assert.deepEqual(evaluate(input), invalid);
});
test("counts cannot be coerced from text or use negative, nonfinite, fractional or unsafe values", () => {
  for (const value of ["2", -1, NaN, Infinity, 2.5, 2 ** 53, null]) {
    const input = sample();
    input.assertions.detected = value;
    assert.deepEqual(evaluate(input), invalid);
  }
});
test("basis point thresholds are required bounded integers", () => {
  for (const value of [undefined, -1, 10001, 50.25, "5000"]) {
    const input = sample();
    input.thresholds.assertionBps = value;
    assert.deepEqual(evaluate(input), invalid);
  }
});
test("missing evidence structures are invalid, not a zero-count complete report", () => {
  for (const input of [null, [], {}, { mutation: {}, assertions: {}, thresholds: {} }]) {
    assert.deepEqual(evaluate(input), invalid);
  }
});
test("declarations are not callbacks: accessors are not evaluated", () => {
  const input = sample();
  let invoked = 0;
  Object.defineProperty(input.mutation, "total", { get() { invoked += 1; return 10; } });
  assert.deepEqual(evaluate(input), invalid);
  assert.equal(invoked, 0);
});
test("the evaluator is deterministic and leaves the input untouched", () => {
  const input = sample();
  for (const part of Object.values(input)) Object.freeze(part);
  Object.freeze(input);
  const one = evaluate(input);
  const two = evaluate(input);
  assert.deepEqual(one, two);
  assert.deepEqual(input, sample());
});
