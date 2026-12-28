import test from "node:test";
import assert from "node:assert/strict";
import { evaluateCostWindow as evaluate } from "../packages/framework/src/cost-window-assessment.mjs";

const event = (id, atMs, amountMicros) => ({ id, currency: "USD", atMs, amountMicros });
const sample = () => ({ currency: "USD", startMs: 10, endMs: 20, limitMicros: 80, ledgerComplete: true, entries: [] });
function expected(verdict, spentMicros, remainingMicros) {
  return { mode: "advisory-only", verdict, spentMicros, remainingMicros };
}
const invalid = expected("invalid", null, null);
test("half-open interval includes start, excludes end and counts nothing from earlier windows", () => {
  const input = sample();
  input.entries = [event("before", 9, 30), event("start", 10, 20), event("inside", 19, 27), event("end", 20, 40)];
  assert.deepEqual(evaluate(input), expected("within-budget", 47, 33));
});
test("strict overspend: equal is within; one more over limit has zero remaining", () => {
  const input = sample();
  input.entries = [event("first", 10, 80)];
  assert.deepEqual(evaluate(input), expected("within-budget", 80, 0));
  input.entries.push(event("second", 19, 1));
  assert.deepEqual(evaluate(input), expected("over-budget", 81, 0));
});
test("completed empty ledger and zero budget are valid", () => {
  assert.deepEqual(evaluate({ ...sample(), limitMicros: 0 }), expected("within-budget", 0, 0));
});
test("an incomplete ledger is not a proven total, regardless of the partial amount", () => {
  const input = { ...sample(), ledgerComplete: false, entries: [event("a", 10, 90)] };
  assert.deepEqual(evaluate(input), expected("incomplete", null, null));
  input.entries = [];
  assert.deepEqual(evaluate(input), expected("incomplete", null, null));
});
test("identical duplicate IDs count once; distinct IDs with identical amount count twice", () => {
  const a = event("id-a", 12, 25);
  assert.deepEqual(evaluate({ ...sample(), entries: [a, { ...a }, event("id-b", 12, 25)] }), expected("within-budget", 50, 30));
});
test("conflicting duplicate ID is invalid across both amounts and timestamps", () => {
  for (const conflict of [event("a", 12, 26), event("a", 11, 25), event("a", 22, 25)]) {
    assert.deepEqual(evaluate({ ...sample(), entries: [event("a", 12, 25), conflict] }), invalid);
  }
});
test("foreign currency even outside the window is not normalized into the ledger", () => {
  const input = sample();
  input.entries = [{ ...event("a", 21, 1), currency: "JPY" }];
  assert.deepEqual(evaluate(input), invalid);
  assert.deepEqual(evaluate({ ...sample(), currency: "usd" }), invalid);
});
test("invalid windows are not silently swapped or treated as zero duration", () => {
  for (const [startMs, endMs] of [[20, 20], [20, 19], [-1, 20], [2.5, 20]]) {
    assert.deepEqual(evaluate({ ...sample(), startMs, endMs }), invalid);
  }
});
test("integer amounts are never coerced and sums must remain representable", () => {
  for (const amount of [-1, "8", 2.1, Infinity, Number.MAX_SAFE_INTEGER + 1]) {
    assert.deepEqual(evaluate({ ...sample(), entries: [event("a", 10, amount)] }), invalid);
  }
  const entries = [event("a", 10, Number.MAX_SAFE_INTEGER), event("b", 19, 1)];
  assert.deepEqual(evaluate({ ...sample(), entries }), invalid);
  assert.deepEqual(evaluate({ ...sample(), limitMicros: Number.MAX_SAFE_INTEGER, entries: [entries[0]] }), expected("within-budget", Number.MAX_SAFE_INTEGER, 0));
});
test("missing completeness, non-array entries and malformed IDs are not evidence", () => {
  for (const input of [{ ...sample(), ledgerComplete: "true" }, { ...sample(), entries: {} }, { ...sample(), entries: [event("", 10, 0)] }, { ...sample(), entries: [event("a".repeat(65), 10, 0)] }]) {
    assert.deepEqual(evaluate(input), invalid);
  }
});
test("untrusted input is bounded before accumulation", () => {
  const entries = Array.from({ length: 512 }, (_, i) => event("id-" + i, 10, 0));
  assert.deepEqual(evaluate({ ...sample(), entries }), expected("within-budget", 0, 80));
  assert.deepEqual(evaluate({ ...sample(), entries: [...entries, event("id-512", 10, 0)] }), invalid);
});
test("reordering events preserves the result and leaves the caller's order untouched", () => {
  const entries = Object.freeze([event("z", 19, 7), event("a", 11, 9)].map(Object.freeze));
  const input = Object.freeze({ ...sample(), entries });
  const result = evaluate(input);
  assert.deepEqual(result, expected("within-budget", 16, 64));
  assert.deepEqual(evaluate({ ...input, entries: [...entries].reverse() }), result);
  assert.equal(input.entries[0].id, "z");
});
