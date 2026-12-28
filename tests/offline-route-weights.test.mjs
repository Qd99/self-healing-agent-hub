import assert from "node:assert/strict";
import test from "node:test";
import { suggestRouteWeights } from "../packages/framework/src/offline-route-weights.mjs";

const row = (id, successes, failures = 0) => ({ id, successes, failures });
const args = (rows, minSamples = 1, maxFailureBps = 10000) => ({ minSamples, maxFailureBps, rows });
const route = (id, state, weightBps = 0) => ({ id, state, weightBps });
const out = (status, routes = []) => ({ mode: "advisory-only", status, routes });
const check = (input, expected) => assert.deepEqual(suggestRouteWeights(input), expected);
const invalid = out("invalid-input");

test("no rows do not produce an implicit fallback", () => check(args([]), out("no-evidence")));

test("insufficient observations precede failure detection and do not allocate weight", () => {
  check(args([row("A", 0, 0), row("B", 0, 2)], 3, 0),
    out("no-evidence", [route("A", "insufficient"), route("B", "insufficient")]));
});

test("exact minSamples and failure threshold are inclusive", () => {
  check(args([row("A", 9, 1)], 10, 1000), out("suggested", [route("A", "eligible", 10000)]));
  check(args([row("A", 9, 1)], 10, 999), out("no-evidence", [route("A", "circuit-open")]));
});

test("any positive failure trips a zero limit, but zero failures remains eligible", () => {
  check(args([row("a", 10), row("b", 999999, 1)], 1, 0),
    out("suggested", [route("a", "eligible", 10000), route("b", "circuit-open")]));
});

test("zero empirical score is not converted to a nonzero minimum or uniform fallback", () => {
  check(args([row("all-failed", 0, 3), row("rounded", 1, 10000)]),
    out("no-evidence", [route("all-failed", "no-weight"), route("rounded", "no-weight")]));
  check(args([row("just-one-bp", 1, 9999), row("rounded", 1, 10000)]),
    out("suggested", [route("just-one-bp", "eligible", 10000), route("rounded", "no-weight")]));
});

test("exclude under-sampled and open rows from the normalization denominator", () => {
  check(args([row("C", 1), row("A", 9, 1), row("B", 0, 10)], 10, 1000),
    out("suggested", [route("A", "eligible", 10000), route("B", "circuit-open"), route("C", "insufficient")]));
});

test("largest fractional remainder receives the last basis point, not greatest score", () => {
  check(args([row("a", 4), row("b", 2, 2), row("c", 1, 3)]), out("suggested", [
    route("a", "eligible", 5714), route("b", "eligible", 2857), route("c", "eligible", 1429),
  ]));
});

test("equal remainders use ordinal IDs, not input order or locale", () => {
  const rows = [row("a", 300), row("Z", 30), row("0", 3)];
  const expected = out("suggested", [route("0", "eligible", 3334), route("Z", "eligible", 3333), route("a", "eligible", 3333)]);
  check(args(rows), expected);
  check(args([...rows].reverse()), expected);
});

test("frequency does not dominate equal empirical success rates", () => {
  check(args([row("A", 1, 1), row("B", 1000000, 1000000)]), out("suggested", [
    route("A", "eligible", 5000), route("B", "eligible", 5000),
  ]));
});

test("all 64 rows are retained and distributed weights sum to 10000", () => {
  const rows = Array.from({ length: 64 }, (_, i) => row("x" + String(i).padStart(2, "0"), 1));
  const result = suggestRouteWeights(args([...rows].reverse()));
  assert.deepEqual(result, out("suggested", rows.map(({ id }, i) => route(id, "eligible", i < 16 ? 157 : 156))));
  assert.equal(result.routes.reduce((sum, r) => sum + r.weightBps, 0), 10000);
  check(args([...rows, row("x64", 1)]), invalid);
});

test("invalid or duplicate candidate records reject the entire input, not just one row", () => {
  for (const bad of [row("A", 1), row("", 1), row("_A", 1), row("A/B", 1), row("x".repeat(65), 1),
    row("B", 1000001), row("B", -1), row("B", 1.5), row("B", 1, Infinity), row("B", 1, "0"),
    null, { id: "B", successes: 1 }, { ...row("B", 1), extra: true }]) {
    check(args([row("A", 1), bad]), invalid);
  }
});

test("policy numbers and outer structure are validated before no-evidence", () => {
  for (const n of [0, -1, 1000001, 1.5, "1", null, NaN]) check(args([], n), invalid);
  for (const f of [-1, 10001, 0.5, "0", NaN]) check(args([], 1, f), invalid);
  for (const bad of [null, [], {}, { ...args([]), override: true }, args(null), args({})]) check(bad, invalid);
  check(args([], 1000000), out("no-evidence"));
});

test("frozen input stays untouched and advice is independent between calls", () => {
  const long = "a" + "B".repeat(63);
  const rows = Object.freeze([Object.freeze(row(long, 1)), Object.freeze(row("A", 1))]);
  const input = Object.freeze(args(rows));
  const expected = out("suggested", [route("A", "eligible", 5000), route(long, "eligible", 5000)]);
  check(input, expected);
  check(args([]), out("no-evidence"));
  check(input, expected);
  assert.equal(rows[0].id, long);
});
