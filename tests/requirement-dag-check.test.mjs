import test from "node:test";
import assert from "node:assert/strict";
import { checkRequirementDag as evaluate } from "../packages/framework/src/requirement-dag-check.mjs";

const row = (id, ...dependsOn) => ({ id, dependsOn });
const run = (...tasks) => evaluate({ tasks });
const result = (verdict, ...order) => ({ mode: "advisory-only", verdict, order });
test("empty and single isolated task are valid", () => {
  assert.deepEqual(run(), result("valid"));
  assert.deepEqual(run(row("A")), result("valid", "A"));
});
test("the smallest currently-ready ID is chosen after every step, not once per layer", () => {
  assert.deepEqual(run(row("Z"), row("C", "A"), row("A")), result("valid", "A", "C", "Z"));
});
test("dependency orientation is predecessor before dependent for chains and diamonds", () => {
  const rows = [row("A", "M", "Z"), row("Z", "B"), row("M", "B"), row("B")];
  const want = result("valid", "B", "M", "Z", "A");
  assert.deepEqual(run(...rows), want);
  assert.deepEqual(run(...rows.reverse()), want);
});
test("ASCII order is locale independent including mixed case", () => {
  assert.deepEqual(run(row("b"), row("a"), row("A"), row("Z")), result("valid", "A", "Z", "a", "b"));
});
test("cycles return no partial order even when another component is acyclic", () => {
  assert.deepEqual(run(row("A"), row("B", "C"), row("C", "B")), result("cycle"));
  assert.deepEqual(run(row("A", "A")), result("cycle"));
});
test("missing endpoints outrank cycles anywhere in the graph", () => {
  assert.deepEqual(run(row("A", "A"), row("B", "C")), result("missing-dependency"));
});
test("duplicate declarations are invalid, not collapsed silently", () => {
  assert.deepEqual(run(row("A"), row("A")), result("invalid"));
  assert.deepEqual(run(row("A"), row("B", "A", "A")), result("invalid"));
});
test("invalid shape outranks missing dependency without retaining an order", () => {
  for (const bad of [row(""), { id: "C", dependsOn: "A" }, row("A", null), null]) {
    assert.deepEqual(run(row("B", "missing"), bad), result("invalid"));
  }
});
test("a 128-node chain is handled completely and larger input is rejected", () => {
  const names = Array.from({ length: 128 }, (_, n) => "n-" + n);
  const rows = names.map((name, n) => n === 0 ? row(name) : row(name, names[n-1]));
  assert.deepEqual(run(...[...rows].reverse()), result("valid", ...names));
  assert.deepEqual(run(...rows, row("extra")), result("invalid"));
});
test("original nodes, edges and ordering are not modified", () => {
  const first = Object.freeze({ id: "B", dependsOn: Object.freeze(["A"]) });
  const second = Object.freeze({ id: "A", dependsOn: Object.freeze([]) });
  const input = Object.freeze({ tasks: Object.freeze([first, second]) });
  assert.deepEqual(evaluate(input), result("valid", "A", "B"));
  assert.deepEqual(evaluate(input), result("valid", "A", "B"));
  assert.equal(input.tasks[0], first);
});
