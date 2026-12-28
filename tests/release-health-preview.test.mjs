import assert from "node:assert/strict";
import test from "node:test";
import { evaluateReleaseHealth } from "../packages/framework/src/release-health-preview.mjs";

const policy = Object.freeze({ minRequests: 100, maxErrorBps: 100, maxP95Ms: 50, consecutiveBreaches: 2 });
const w = (requests = 100, errors = 0, p95Ms = 50) => ({ requests, errors, p95Ms });
const out = (status, trailingBreaches = 0) => ({ mode: "advisory-only", status, trailingBreaches });
const evaluate = (windows, change = {}) => evaluateReleaseHealth({ policy: { ...policy, ...change }, windows });
const invalid = out("invalid-input");

for (const [label, windows, status, tail] of [
  ["no observations", [], "insufficient-evidence", 0],
  ["not enough requests", [w(99, 99, 100)], "insufficient-evidence", 0],
  ["zero traffic", [w(0, 0, 0)], "insufficient-evidence", 0],
  ["missing latency even at high error rate", [w(100, 100, null)], "insufficient-evidence", 0],
  ["threshold equality healthy on both signals", [w(100, 1, 50)], "within-threshold", 0],
  ["sole error breach", [w(100, 2, 50)], "watch", 1],
  ["sole latency breach", [w(100, 0, 51)], "watch", 1],
  ["two signals in one window count once", [w(100, 2, 51)], "watch", 1],
  ["consecutive different signals accumulate", [w(100, 2), w(100, 0, 51)], "rollback-review", 2],
  ["track complete suffix beyond trigger", [w(100, 2), w(100, 2), w(100, 2)], "rollback-review", 3],
  ["old breach reset by a healthy window", [w(100, 2), w(), w(100, 2)], "watch", 1],
  ["old breach reset by null p95", [w(100, 2), w(100, 2, null), w(100, 2)], "watch", 1],
  ["old breach reset by a sparse window", [w(100, 2), w(99, 2), w(100, 2)], "watch", 1],
  ["newest recovered window dominates prior alarm", [w(100, 2), w(100, 2), w()], "within-threshold", 0],
  ["newest unknown never inherits a prior alarm", [w(100, 2), w(100, 2), w(0, 0, null)], "insufficient-evidence", 0],
]) {
  test(label, () => assert.deepEqual(evaluate(windows), out(status, tail)));
}

test("rate comparison keeps precision at large values rather than rounding BPS", () => {
  const cfg = { minRequests: 1, maxErrorBps: 9999, consecutiveBreaches: 1 };
  assert.deepEqual(evaluate([w(1_000_000_000, 999_900_000)], cfg), out("within-threshold"));
  assert.deepEqual(evaluate([w(1_000_000_000, 999_900_001)], cfg), out("rollback-review", 1));
  assert.deepEqual(evaluate([w(999_999_999, 999_900_000)], cfg), out("rollback-review", 1));
});

test("extreme allowed policies use strict greater-than comparisons", () => {
  assert.deepEqual(evaluate([w(1, 0, 0)], { minRequests: 1, maxErrorBps: 0, maxP95Ms: 0 }), out("within-threshold"));
  assert.deepEqual(evaluate([w(1, 1, 0)], { minRequests: 1, maxErrorBps: 0, maxP95Ms: 0 }), out("watch", 1));
  assert.deepEqual(evaluate([w(1e9, 1e9, 1e9)], { minRequests: 1e9, maxErrorBps: 10000, maxP95Ms: 1e9 }), out("within-threshold"));
});

test("last 32 qualifying breaches trigger review, 128 observations is the upper limit", () => {
  const cfg = { consecutiveBreaches: 32 };
  const bad = () => w(100, 2);
  assert.deepEqual(evaluate(Array.from({ length: 31 }, bad), cfg), out("watch", 31));
  assert.deepEqual(evaluate(Array.from({ length: 32 }, bad), cfg), out("rollback-review", 32));
  assert.deepEqual(evaluate(Array.from({ length: 128 }, bad), cfg), out("rollback-review", 128));
  assert.deepEqual(evaluate(Array.from({ length: 129 }, bad), cfg), invalid);
});

test("policy bounds are explicit and finite integer fields are mandatory", () => {
  for (const [key, lo, hi] of [
    ["minRequests", 1, 1e9], ["maxErrorBps", 0, 10000], ["maxP95Ms", 0, 1e9], ["consecutiveBreaches", 1, 32],
  ]) {
    for (const v of [lo - 1, hi + 1, 1.5, "1", null, Infinity, NaN]) {
      assert.deepEqual(evaluate([], { [key]: v }), invalid);
    }
    const short = { ...policy };
    delete short[key];
    assert.deepEqual(evaluateReleaseHealth({ policy: short, windows: [] }), invalid);
  }
});

test("all windows validated, even ones superseded by later sufficient samples", () => {
  for (const bad of [w(0, 1, null), w(1e9 + 1), w(1, -1), w(1, 0, -1), w(1, 0, 1e9 + 1),
    w(3.5), w(100, "3"), w(2, 0, Infinity), { requests: 10, errors: 0 }, { ...w(), extra: false }]) {
    assert.deepEqual(evaluate([bad, w(100, 2), w(100, 2)]), invalid);
  }
});

test("outer record and policy reject extra fields without interpreting them", () => {
  for (const bad of [null, [], {}, { policy, windows: {} }, { policy, windows: [], extra: true },
    { policy: { ...policy, other: true }, windows: [] }]) assert.deepEqual(evaluateReleaseHealth(bad), invalid);
});

test("frozen observations are not altered; no state crosses evaluations", () => {
  const input = Object.freeze({ policy, windows: Object.freeze([Object.freeze(w(100, 2))]) });
  assert.deepEqual(evaluateReleaseHealth(input), out("watch", 1));
  assert.deepEqual(evaluate([]), out("insufficient-evidence"));
  assert.deepEqual(evaluateReleaseHealth(input), out("watch", 1));
});
