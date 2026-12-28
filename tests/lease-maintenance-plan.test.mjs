import test from "node:test";
import assert from "node:assert/strict";
import { planLeaseMaintenance as evaluate } from "../packages/framework/src/lease-maintenance-plan.mjs";

const lease = (id = "A", expiresAtMs = 15, generation = 2) => ({ id, expiresAtMs, generation });
const req = (kind, newExpiresAtMs, fields = {}) => ({ scope: "zone-A", id: "A", generation: 2, kind, newExpiresAtMs, ...fields });
const step = (action, newExpiresAtMs = null, id = "A", generation = 2) => ({ id, generation, action, newExpiresAtMs });
const run = (leases, requests, fields = {}) => evaluate({ scope: "zone-A", nowMs: 10, leases, requests, ...fields });
const planned = (...plan) => ({ mode: "advisory-only", verdict: "planned", plan });
const invalid = { mode: "advisory-only", verdict: "invalid", plan: [] };
test("empty ledger produces an empty advisory, not a maintenance side effect", () => {
  assert.deepEqual(run([], []), planned());
});
test("a live lease with no matching request remains untouched", () => {
  assert.deepEqual(run([lease()], []), planned(step("none")));
});
test("later extension wins and duplicates are idempotent", () => {
  const requests = [req("renew", 20), req("renew", 25), req("renew", 25)];
  assert.deepEqual(run([lease()], requests), planned(step("suggest-renew", 25)));
  assert.deepEqual(run([lease()], [...requests].reverse()), planned(step("suggest-renew", 25)));
});
test("renewal must actually extend, not merely retain or shorten", () => {
  assert.deepEqual(run([lease()], [req("renew", 15), req("renew", 14)]), planned(step("none")));
});
test("expiry at now is inclusive, and a request cannot revive a lapsed lease", () => {
  for (const expiry of [9, 10]) {
    assert.deepEqual(run([lease("A", expiry)], [req("renew", 25)]), planned(step("suggest-cleanup")));
  }
});
test("revocation outranks expiry and extension; duplicate revocations do not duplicate the plan", () => {
  const requests = [req("renew", 25), req("revoke", null), req("revoke", null)];
  for (const expiry of [10, 15]) assert.deepEqual(run([lease("A", expiry)], requests), planned(step("suggest-revoke")));
});
test("scope, generation and lease identity are matched independently", () => {
  const ignored = [req("revoke", null, { scope: "zone-B" }), req("revoke", null, { generation: 1 }), req("revoke", null, { id: "B" })];
  assert.deepEqual(run([lease()], ignored), planned(step("none")));
});
test("invalid request structure blocks the report even when it would not match", () => {
  for (const request of [req("revoke", 5), req("renew", null), req("renew", -1), req("unknown", null, { scope: "zone-B" })]) {
    assert.deepEqual(run([lease()], [request]), invalid);
  }
});
test("duplicate lease IDs are ambiguous, including when their generation differs", () => {
  assert.deepEqual(run([lease(), lease("A", 20, 3)], []), invalid);
});
test("malformed lease times, generation and clock are rejected", () => {
  for (const l of [lease("", 15), lease("A", -1), lease("A", 15, 0), lease("A", 15.5)]) assert.deepEqual(run([l], []), invalid);
  assert.deepEqual(run([lease()], [], { nowMs: "10" }), invalid);
});
test("suggestions are sorted independently of input order without mutating it", () => {
  const leases = Object.freeze([Object.freeze(lease("b", 8)), Object.freeze(lease("A", 15))]);
  assert.deepEqual(run(leases, []), planned(step("none"), step("suggest-cleanup", null, "b")));
  assert.equal(leases[0].id, "b");
});
test("size bounds apply independently to both lists", () => {
  const rows = Array.from({ length: 128 }, (_, i) => lease("L-" + i));
  assert.equal(run(rows, []).plan.length, 128);
  assert.deepEqual(run([...rows, lease("extra")], []), invalid);
  assert.deepEqual(run([lease()], Array(129).fill(req("revoke", null))), invalid);
});
