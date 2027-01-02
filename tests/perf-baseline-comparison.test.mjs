import assert from "node:assert/strict";
import test from "node:test";
import { comparePerfBaseline } from "../packages/framework/src/perf-baseline-comparison.mjs";

const snap = (value, samples = 10, workloadId = "demo-A") => ({ workloadId, value, samples });
const input = (metric, baseline, candidate, toleranceBps = 1000, minSamples = 10) => ({
  metric, baseline, candidate, toleranceBps, minSamples,
});
const result = (status, reason) => ({ status, reason });
const within = result("within", "within-tolerance");
const regression = result("regression", "tolerance-exceeded");
const invalid = result("invalid", "invalid-input");
const unknown = (why) => result("unknown", why);

for (const [metric, value, expected] of [
  ["latency-ms", 109, within], ["latency-ms", 110, within], ["latency-ms", 111, regression],
  ["throughput-rps", 91, within], ["throughput-rps", 90, within], ["throughput-rps", 89, regression],
]) {
  test(metric + " compares " + value + " against an explicit ten percent tolerance", () => {
    assert.deepEqual(comparePerfBaseline(input(metric, snap(100), snap(value))), expected);
  });
}

test("improvement and exact equality do not regress even at zero tolerance", () => {
  for (const [metric, good, bad] of [["latency-ms", 0, 101], ["throughput-rps", 110, 99]]) {
    for (const v of [good, 100]) assert.deepEqual(comparePerfBaseline(input(metric, snap(100), snap(v), 0)), within);
    assert.deepEqual(comparePerfBaseline(input(metric, snap(100), snap(bad), 0)), regression);
  }
});

test("zero baseline with a nonzero observation is unknown for either metric, not a percentage", () => {
  for (const metric of ["latency-ms", "throughput-rps"]) {
    assert.deepEqual(comparePerfBaseline(input(metric, snap(0), snap(0))), within);
    assert.deepEqual(comparePerfBaseline(input(metric, snap(0), snap(8))), unknown("zero-baseline"));
  }
});

test("mismatched workloads preclude comparisons even when an observation is missing", () => {
  assert.deepEqual(comparePerfBaseline(input("latency-ms", snap(null, 0, "A"), snap(10, 10, "a"))),
    unknown("workload-mismatch"));
});

test("both sides need a real observation and the minimum number of samples", () => {
  for (const pair of [[snap(null), snap(0)], [snap(0), snap(null)], [snap(0, 9), snap(1)],
    [snap(0), snap(1, 9)], [snap(0, 0), snap(0, 0)]]) {
    assert.deepEqual(comparePerfBaseline(input("latency-ms", ...pair)), unknown("insufficient-evidence"));
  }
  assert.deepEqual(comparePerfBaseline(input("latency-ms", snap(0, 10), snap(0, 10))), within);
});

test("integer cross-products preserve a one-unit regression at large sizes", () => {
  const b = snap(900_000_000, 1e9);
  assert.deepEqual(comparePerfBaseline(input("latency-ms", b, snap(990_000_000, 1e9), 1000, 1e9)), within);
  assert.deepEqual(comparePerfBaseline(input("latency-ms", b, snap(990_000_001, 1e9), 1000, 1e9)), regression);
  assert.deepEqual(comparePerfBaseline(input("throughput-rps", b, snap(809_999_999), 1000)), regression);
  assert.deepEqual(comparePerfBaseline(input("throughput-rps", snap(1e9), snap(0), 10000)), within);
});

test("invalid numbers or labels are rejected before mismatch or insufficient evidence", () => {
  const good = input("latency-ms", snap(10), snap(10));
  for (const [k, values] of [["value", [-1, 1e9 + 1, 1.5, "1", Infinity, NaN]],
    ["samples", [-1, 1e9 + 1, 1.5, "1", null]], ["workloadId", ["", "-a", "x/y", "x\n", "x".repeat(65)]]]) {
    for (const side of ["baseline", "candidate"]) {
      for (const v of values) assert.deepEqual(comparePerfBaseline({ ...good, [side]: { ...good[side], [k]: v } }), invalid);
    }
  }
  for (const [key, values] of [["metric", ["", "LATENCY", "p99"]],
    ["minSamples", [0, 1.5, 1e9 + 1, null]], ["toleranceBps", [-1, 10001, 1.1, "0", NaN]]]) {
    for (const v of values) assert.deepEqual(comparePerfBaseline({ ...good, [key]: v }), invalid);
  }
});

test("exact outer and snapshot shapes reject partial or extended evidence", () => {
  const good = input("latency-ms", snap(10), snap(12));
  for (const bad of [null, [], {}, { ...good, override: true }, { ...good, baseline: null },
    { ...good, candidate: { ...snap(12), ignored: false } }, { ...good, baseline: { workloadId: "A", value: null } }]) {
    assert.deepEqual(comparePerfBaseline(bad), invalid);
  }
});

test("results contain only fixed status and reason; frozen inputs remain unchanged", () => {
  const id = "1" + "x".repeat(63);
  const b = Object.freeze(snap(100, 10, id)), c = Object.freeze(snap(50, 10, id));
  const first = Object.freeze(input("latency-ms", b, c));
  assert.deepEqual(comparePerfBaseline(first), within);
  assert.deepEqual(comparePerfBaseline(input("throughput-rps", b, c)), regression);
  assert.deepEqual(comparePerfBaseline(first), within);
});
