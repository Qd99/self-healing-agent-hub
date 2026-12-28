import assert from "node:assert/strict";
import test from "node:test";
import { calculateTraceFormulas } from "../packages/framework/src/trace-formula-preview.mjs";

const leaf = (id, costMicros) => ({ id, costMicros });
const input = (overrides = {}) => ({
  startedAtMs: 100, firstOutputAtMs: 110, endedAtMs: 150, evalPassed: 2, evalTotal: 3,
  costItems: [leaf("A", 8), leaf("B", 12)], ...overrides,
});
const out = (status, latencyMs, ttftMs, evalPassBps, totalCostMicros) => ({ status, latencyMs, ttftMs, evalPassBps, totalCostMicros });
const invalid = out("invalid-input", null, null, null, null);
const check = (args, expected) => assert.deepEqual(calculateTraceFormulas(args), expected);

test("complete measurements use differences, floor the pass ratio, and sum the leaf amounts", () => {
  check(input(), out("complete", 50, 10, 6666, 20));
});

for (const [label, change, lat, ttft, bps, cost] of [
  ["missing start", { startedAtMs: null }, null, null, 6666, 20],
  ["missing first output", { firstOutputAtMs: null }, 50, null, 6666, 20],
  ["missing end", { endedAtMs: null }, null, 10, 6666, 20],
  ["missing pass count", { evalPassed: null }, 50, 10, null, 20],
  ["missing evaluated count", { evalTotal: null }, 50, 10, null, 20],
  ["zero denominator", { evalPassed: 0, evalTotal: 0 }, 50, 10, null, 20],
  ["no cost record", { costItems: null }, 50, 10, 6666, null],
  ["empty leaf list", { costItems: [] }, 50, 10, 6666, null],
  ["unknown leaf suppresses a partial sum", { costItems: [leaf("A", 0), leaf("B", null)] }, 50, 10, 6666, null],
]) {
  test(label + " preserves unrelated measurements", () => check(input(change), out("partial", lat, ttft, bps, cost)));
}

test("real zero measures remain distinct from missing evidence", () => {
  check(input({ startedAtMs: 0, firstOutputAtMs: 0, endedAtMs: 0, evalPassed: 0, evalTotal: 3, costItems: [leaf("A", 0)] }),
    out("complete", 0, 0, 0, 0));
  check(input({ startedAtMs: null, firstOutputAtMs: null, endedAtMs: null, evalPassed: null, evalTotal: null, costItems: null }),
    out("partial", null, null, null, null));
});

test("timestamps retain exact integer differences near the safe limit", () => {
  const m = Number.MAX_SAFE_INTEGER;
  check(input({ startedAtMs: m - 3, firstOutputAtMs: m - 1, endedAtMs: m }), out("complete", 3, 2, 6666, 20));
});

test("contradictions between any two known times invalidate all output despite a missing third", () => {
  for (const [start, first, end] of [[20, 19, null], [null, 20, 19], [20, null, 19], [5, 7, 6]]) {
    check(input({ startedAtMs: start, firstOutputAtMs: first, endedAtMs: end }), invalid);
  }
});

test("evaluation counts need a valid denominator, not a fabricated zero", () => {
  check(input({ evalTotal: 0, evalPassed: 1 }), invalid);
  check(input({ evalTotal: 2, evalPassed: 3 }), invalid);
  check(input({ evalTotal: 1e9, evalPassed: 1e9 - 1 }), out("complete", 50, 10, 9999, 20));
  check(input({ evalTotal: 1e9, evalPassed: 1e9 }), out("complete", 50, 10, 10000, 20));
});

test("duplicate leaf IDs are invalid even when the amount is absent or equal", () => {
  for (const second of [1, 2, null]) check(input({ costItems: [leaf("A", 1), leaf("A", second)] }), invalid);
});

test("leaf quantities and counts are bounded; 128 maximal distinct amounts sum exactly", () => {
  const leaves = Array.from({ length: 128 }, (_, i) => leaf("x" + i, 1e12));
  leaves[127] = leaf("Z" + "a".repeat(63), 1e12);
  check(input({ costItems: leaves }), out("complete", 50, 10, 6666, 128_000_000_000_000));
  check(input({ costItems: [...leaves, leaf("extra", 0)] }), invalid);
  for (const val of [-1, 1.5, 1e12 + 1, NaN, Infinity, "0"]) check(input({ costItems: [leaf("A", val)] }), invalid);
});

test("only declared synthetic leaf records and canonical IDs are accepted", () => {
  for (const bad of [null, {}, { id: "A" }, { ...leaf("A", 0), extra: true },
    leaf("", 0), leaf("-A", null), leaf("a/b", 0), leaf("a".repeat(65), 0), leaf("A\n", 0)]) {
    check(input({ costItems: [leaf("missing", null), bad] }), invalid);
  }
});

test("validate shapes and numeric types before treating any other field as missing", () => {
  for (const key of ["startedAtMs", "firstOutputAtMs", "endedAtMs"]) {
    for (const val of [-1, 1.5, Number.MAX_SAFE_INTEGER + 1, NaN, Infinity, "0"]) check(input({ [key]: val, costItems: null }), invalid);
  }
  for (const key of ["evalPassed", "evalTotal"]) {
    for (const val of [-1, 1.5, 1e9 + 1, NaN, "0"]) check(input({ [key]: val }), invalid);
  }
  for (const bad of [null, [], {}, input({ costItems: {} }), input({ extra: true })]) check(bad, invalid);
  const missing = input();
  delete missing.firstOutputAtMs;
  check(missing, invalid);
});

test("calculation is insensitive to leaf ordering and never mutates input", () => {
  const costs = Object.freeze([Object.freeze(leaf("z", 12)), Object.freeze(leaf("a", 8))]);
  const first = Object.freeze(input({ costItems: costs }));
  check(first, out("complete", 50, 10, 6666, 20));
  check(input({ costItems: [...costs].reverse() }), out("complete", 50, 10, 6666, 20));
  check(first, out("complete", 50, 10, 6666, 20));
  assert.equal(costs[0].id, "z");
});
