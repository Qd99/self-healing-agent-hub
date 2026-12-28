import assert from "node:assert/strict";
import test from "node:test";
import { inspectIdentityScopeMap } from "../packages/framework/src/identity-scope-preview.mjs";

const user = "fixture-user", app = "fixture-app";
const a = "fixture-a", b = "fixture-b", c = "fixture-c", d = "fixture-d", e = "fixture-e";
const bind = (label, scope, subjectKind = user) => ({ subjectKind, label, scope });
const args = (bindings, declaredLabels, requiredScopes, subjectKind = user) => ({ subjectKind, bindings, declaredLabels, requiredScopes });
const out = (status, missingScopes = [], excessScopes = []) => ({ mode: "advisory-only", status, missingScopes, excessScopes });
const invalid = out("invalid-input");
const check = (input, expected) => assert.deepEqual(inspectIdentityScopeMap(input), expected);

test("two empty declarations agree without granting anything", () => {
  check(args([], [], []), out("exact-declaration"));
  check(args([bind(a, c)], [], []), out("exact-declaration"));
});

test("mapping is resolved only in the declared synthetic category", () => {
  const bindings = [bind(a, b), bind(a, c, app)];
  check(args(bindings, [a], [b], user), out("exact-declaration"));
  check(args(bindings, [a], [c], app), out("exact-declaration"));
  check(args(bindings, [a], [b], app), out("mismatch", [b], [c]));
});

test("a missing mapping does not borrow a mapping from a different category", () => {
  check(args([bind(a, b)], [a], [b], app), out("unknown-mapping"));
});

test("one unresolved declared label suppresses partial difference output", () => {
  check(args([bind(a, b)], [a, d], [c]), out("unknown-mapping"));
});

test("aliases share one mapped scope rather than double-counting", () => {
  check(args([bind(a, c), bind(b, c)], [b, a], [c]), out("exact-declaration"));
  check(args([bind(a, c), bind(b, c)], [b, a], []), out("mismatch", [], [c]));
});

test("missing and excess are independent sorted sets, not counts", () => {
  const bindings = [bind(a, e), bind(b, d)];
  check(args(bindings, [b, a], [c, a]), out("mismatch", [a, c], [d, e]));
  check(args(bindings, [], [d]), out("mismatch", [d], []));
  check(args(bindings, [a], []), out("mismatch", [], [e]));
});

test("duplicate mapping keys fail even when the rows are identical or unused", () => {
  check(args([bind(a, b), bind(a, b)], [], []), invalid);
  check(args([bind(a, b, app), bind(a, c, app)], [e], [], user), invalid);
});

test("duplicate declared labels or required scopes are invalid, not set normalization", () => {
  check(args([bind(a, c)], [a, a], [c]), invalid);
  check(args([], [], [c, c]), invalid);
});

test("all labels and scopes must use the bounded fixture vocabulary", () => {
  const longest = "fixture-" + "x".repeat(40);
  check(args([bind("fixture-a0-b", longest)], ["fixture-a0-b"], [longest]), out("exact-declaration"));
  for (const id of ["", "fixture-", "fixture-3a", "fixture--a", "fixture-A", "fixture-x/y", "fixture-a\n", longest + "x", 7]) {
    check(args([bind(id, c)], [], []), invalid);
    check(args([bind(a, id)], [], []), invalid);
    check(args([], [id], []), invalid);
    check(args([], [], [id]), invalid);
  }
});

test("exact fields and both category tags are validated before mapping", () => {
  for (const bad of [null, [], {}, { ...args([], [], []), extra: true }, args(null, [], []),
    args([], null, []), args([], [], null), args([], [], [], "unknown-kind"),
    args([null], [], []), args([bind(a, b, "unknown-kind")], [], []),
    args([{ ...bind(a, b), extra: true }], [e], []), args([{ subjectKind: app, label: a }], [], [])]) check(bad, invalid);
});

test("bounded lists include the exact maximum", () => {
  const labels = Array.from({ length: 32 }, (_, i) => "fixture-x" + i);
  const rows = [...labels.map((id) => bind(id, id)), ...labels.map((id) => bind(id, a, app))];
  check(args(rows, labels, labels), out("exact-declaration"));
  check(args([...rows, bind(e, e)], [], []), invalid);
  check(args(rows, [...labels, e], []), invalid);
  check(args(rows, [], [...labels, e]), invalid);
});

test("advice is deterministic under reordered arrays, leaves frozen inputs unchanged", () => {
  const bindings = Object.freeze([Object.freeze(bind(c, b)), Object.freeze(bind(a, e))]);
  const declared = Object.freeze([c, a]), required = Object.freeze([d, b]);
  const input = Object.freeze(args(bindings, declared, required));
  const expected = out("mismatch", [d], [e]);
  check(input, expected);
  check(args([...bindings].reverse(), [...declared].reverse(), [...required].reverse()), expected);
  check(input, expected);
  assert.deepEqual(declared, [c, a]);
});
