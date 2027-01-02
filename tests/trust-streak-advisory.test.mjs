import test from "node:test";
import assert from "node:assert/strict";
import { evaluateTrustStreak as evaluate } from "../packages/framework/src/trust-streak-advisory.mjs";

const sample = () => ({ subjectId: "team-A", policyId: "rule-1", level: 1, promoteAfter: 2, demoteAfter: 2, events: [] });
const event = (sequence, outcome) => ({ id: "r-" + sequence, subjectId: "team-A", policyId: "rule-1", sequence, outcome });
const result = (verdict, suggestedLevel, passStreak, failStreak) => ({ mode: "advisory-only", verdict, suggestedLevel, passStreak, failStreak });
const invalid = result("invalid", null, null, null);
const run = (events, fields = {}) => evaluate({ ...sample(), ...fields, events });
test("no events holds the current level with known zero counts", () => {
  assert.deepEqual(evaluate(sample()), result("hold", 1, 0, 0));
});
test("arbitrary starting sequence and exact threshold promote one level", () => {
  const events = [event(90, "pass"), event(91, "pass")];
  assert.deepEqual(run(events.slice(0, 1)), result("hold", 1, 1, 0));
  assert.deepEqual(run(events), result("promote", 2, 2, 0));
});
test("many consecutive passes still only suggest one adjacent level", () => {
  assert.deepEqual(run([1, 2, 3, 4].map(n => event(n, "pass"))), result("promote", 2, 4, 0));
});
test("only the latest tail determines the direction", () => {
  assert.deepEqual(run([event(1, "pass"), event(2, "pass"), event(3, "fail")]), result("hold", 1, 0, 1));
  assert.deepEqual(run([event(1, "pass"), event(2, "fail"), event(3, "fail")]), result("demote", 0, 0, 2));
});
test("unknown breaks both kinds of streak", () => {
  for (const outcome of ["pass", "fail"]) {
    assert.deepEqual(run([event(1, outcome), event(2, "unknown")]), result("hold", 1, 0, 0));
  }
});
test("a gap truncates evidence without manufacturing a failure", () => {
  assert.deepEqual(run([event(1, "pass"), event(3, "pass")]), result("hold", 1, 1, 0));
  assert.deepEqual(run([event(1, "fail"), event(3, "fail"), event(4, "fail")]), result("demote", 0, 0, 2));
});
test("boundary levels hold without wrapping or losing the observed streak", () => {
  assert.deepEqual(run([event(1, "pass"), event(2, "pass")], { level: 3 }), result("hold", 3, 2, 0));
  assert.deepEqual(run([event(1, "fail"), event(2, "fail")], { level: 0 }), result("hold", 0, 0, 2));
});
test("duplicate identities, duplicate sequence and out of order records are invalid", () => {
  const a = event(1, "fail"), b = event(2, "fail");
  for (const events of [[a, { ...b, id: a.id }], [a, { ...a, id: "other" }], [b, a]]) assert.deepEqual(run(events), invalid);
});
test("a record from another subject or policy cannot influence the score", () => {
  for (const fields of [{ subjectId: "team-B" }, { policyId: "rule-2" }]) {
    assert.deepEqual(run([event(1, "pass"), { ...event(2, "pass"), ...fields }]), invalid);
  }
});
test("unacceptable levels, thresholds, sequence and outcome do not coerce", () => {
  for (const fields of [{ level: 4 }, { level: -1 }, { promoteAfter: 0 }, { demoteAfter: 129 }, { promoteAfter: "2" }]) assert.deepEqual(run([], fields), invalid);
  for (const fields of [{ sequence: 0 }, { sequence: 2.2 }, { sequence: 2 ** 53 }, { outcome: true }, { id: "" }]) assert.deepEqual(run([{ ...event(1, "pass"), ...fields }]), invalid);
});
test("the event bound is inclusive and cannot be sidestepped by a late valid tail", () => {
  const many = Array.from({ length: 128 }, (_, i) => event(i + 1, "pass"));
  assert.deepEqual(run(many, { promoteAfter: 128 }), result("promote", 2, 128, 0));
  assert.deepEqual(run([...many, event(129, "pass")]), invalid);
});
test("declared data is read without invoking getters or echoing subject identities", () => {
  const e = event(1, "pass");
  let calls = 0;
  Object.defineProperty(e, "outcome", { get() { calls++; return "pass"; } });
  assert.deepEqual(run([e]), invalid);
  assert.equal(calls, 0);
  const rows = Object.freeze([Object.freeze(event(1, "pass"))]);
  assert.deepEqual(run(rows), result("hold", 1, 1, 0));
});
