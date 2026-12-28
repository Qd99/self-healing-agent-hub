import test from "node:test";
import assert from "node:assert/strict";
import { evaluateBugReceipts as evaluate } from "../packages/framework/src/bug-receipt-assessment.mjs";

function sample() {
  const target = { bugId: "issue-A", caseId: "case-3", testDigest: "a".repeat(64), environment: "offline" };
  const red = { ...target, sequenceScope: "trial-A", sequence: 30, sha: "1".repeat(40), outcome: "failed", exitCode: 1, failureCode: "value-mismatch", assertions: 2 };
  const green = { ...target, sequenceScope: "trial-A", sequence: 31, sha: "2".repeat(40), outcome: "passed", exitCode: 0, failureCode: null, assertions: 3 };
  const testDiff = { removedCases: 0, removedAssertions: 0, weakenedAssertions: 0, newSkips: 0, newOnly: 0 };
  return { ...target, expectedFailure: "value-mismatch", red, green, testDiff };
}
const result = verdict => ({ mode: "advisory-only", verdict });
test("matching red and green declarations with preserved assertions are consistent", () => {
  const input = sample();
  assert.deepEqual(evaluate(input), result("consistent"));
  input.green.assertions = input.red.assertions;
  assert.deepEqual(evaluate(input), result("consistent"));
});
test("red must identify the named failure, not merely exit nonzero", () => {
  const input = sample();
  input.red.failureCode = "setup-error";
  assert.deepEqual(evaluate(input), result("blocked"));
  input.red.failureCode = null;
  assert.deepEqual(evaluate(input), result("incomplete"));
});
test("two labels on the same commit are not red/green evidence for a change", () => {
  const input = sample();
  input.green.sha = input.red.sha;
  assert.deepEqual(evaluate(input), result("blocked"));
});
test("required identity must match in both receipts", () => {
  for (const side of ["red", "green"]) {
    for (const [key, value] of [["bugId", "issue-B"], ["caseId", "case-4"], ["testDigest", "b".repeat(64)], ["environment", "another"]]) {
      const input = sample();
      input[side][key] = value;
      assert.deepEqual(evaluate(input), result("blocked"));
    }
  }
});
test("lost or zero assertions cannot make green credible", () => {
  for (const [side, count] of [["red", 0], ["green", 0], ["green", 1]]) {
    const input = sample();
    input[side].assertions = count;
    assert.deepEqual(evaluate(input), result("blocked"));
  }
});
test("exit/outcome contradiction or a residual green failure blocks", () => {
  for (const [side, fields] of [["red", { exitCode: 0 }], ["green", { exitCode: 2 }], ["green", { failureCode: "value-mismatch" }], ["red", { outcome: "passed" }], ["green", { outcome: "failed" }]]) {
    const input = sample();
    Object.assign(input[side], fields);
    assert.deepEqual(evaluate(input), result("blocked"));
  }
});
test("a skipped attempt is a known violation even with the other receipt missing", () => {
  const input = sample();
  input.green = null;
  input.red.outcome = "skipped";
  assert.deepEqual(evaluate(input), result("blocked"));
});
test("absent evidence remains incomplete; zero totals are never imputed", () => {
  for (const key of ["red", "green", "testDiff"]) {
    const input = sample();
    input[key] = null;
    assert.deepEqual(evaluate(input), result("incomplete"));
  }
  for (const key of ["exitCode", "assertions"]) {
    const input = sample();
    input.green[key] = null;
    assert.deepEqual(evaluate(input), result("incomplete"));
  }
  const input = sample();
  input.red.outcome = "unknown";
  assert.deepEqual(evaluate(input), result("incomplete"));
});
test("each anti-deletion or anti-weakening signal separately blocks with missing receipts", () => {
  for (const key of Object.keys(sample().testDiff)) {
    const input = sample();
    input.testDiff[key] += 1;
    input.red = null;
    assert.deepEqual(evaluate(input), result("blocked"));
  }
});
test("invalid structure takes precedence over already-known contradictions", () => {
  const input = sample();
  input.testDiff.newOnly = 1;
  for (const fields of [{ exitCode: 256 }, { assertions: "2" }, { sha: "abc" }]) {
    assert.deepEqual(evaluate({ ...input, red: { ...input.red, ...fields } }), result("invalid"));
  }
  assert.deepEqual(evaluate({ ...input, testDiff: { ...input.testDiff, weakenedAssertions: -1 } }), result("invalid"));
});
test("input is immutable and result is a fixed advisory, not an authorization", () => {
  const input = sample();
  [input.red, input.green, input.testDiff, input].forEach(Object.freeze);
  assert.deepEqual(evaluate(input), result("consistent"));
  assert.equal(input.red.exitCode, 1);
});
test("same-clock declared ordering rejects a reversed or tied pair; missing order stays unknown", () => {
  for (const t of [30, 29]) {
    const input = sample();
    input.green.sequence = t;
    assert.deepEqual(evaluate(input), result("blocked"));
  }
  for (const side of ["red", "green"]) {
    const input = sample();
    input[side].sequence = null;
    assert.deepEqual(evaluate(input), result("incomplete"));
  }
});
test("the clock uses bounded measurement values without string coercion", () => {
  const input = sample();
  for (const sequence of [-1, "30", 2 ** 53]) {
    assert.deepEqual(evaluate({ ...input, red: { ...input.red, sequence } }), result("invalid"));
  }
});
test("unrelated sequence domains are not comparable, and a missing domain is no evidence", () => {
  const input = sample();
  input.green.sequenceScope = "other-trial";
  assert.deepEqual(evaluate(input), result("blocked"));
  delete input.green.sequenceScope;
  assert.deepEqual(evaluate(input), result("incomplete"));
  input.green.sequenceScope = null;
  assert.deepEqual(evaluate(input), result("incomplete"));
});
test("missing sequence is incomplete, and two distinct nonadjacent ticks can be consistent", () => {
  const input = sample();
  input.green.sequence = 300;
  assert.deepEqual(evaluate(input), result("consistent"));
  delete input.red.sequence;
  assert.deepEqual(evaluate(input), result("incomplete"));
});
