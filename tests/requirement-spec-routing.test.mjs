import assert from "node:assert/strict";
import test from "node:test";
import { evaluateRequirementSpec as evaluate } from "../packages/framework/src/requirement-spec-routing.mjs";

const base = Object.freeze({
  size: "medium",
  confidence: "adequate",
  decomposition: "ready",
});
const complete = Object.freeze({
  risks: "fixture risk",
  acceptance: "fixture check",
  scope: "fixture scope",
  goal: "fixture goal",
});
const fields = ["goal", "scope", "acceptance", "risks"];
const result = (route, reason, missingFields = []) => ({
  mode: "advisory-only",
  route,
  reason,
  missingFields,
});
const draft = (reason, missingFields = []) =>
  result("draft", reason, missingFields);

for (const [name, patch, expected] of [
  [
    "small without a spec is a candidate, not a dispatched task",
    { size: "small" },
    result("task-candidate", "small-task-candidate"),
  ],
  [
    "small with a valid partial spec does not report missing fields",
    { size: "small", spec: Object.freeze({ goal: " " }) },
    result("task-candidate", "small-task-candidate"),
  ],
  [
    "small with a full spec remains a candidate",
    { size: "small", spec: complete },
    result("task-candidate", "small-task-candidate"),
  ],
  [
    "medium complete spec goes to review",
    { spec: complete },
    result("spec-review", "spec-ready"),
  ],
  [
    "large complete spec goes to review",
    { size: "large", spec: complete },
    result("spec-review", "spec-ready"),
  ],
  [
    "unknown size is a draft despite a complete spec",
    { size: "unknown", spec: complete },
    draft("size-unknown"),
  ],
  [
    "low confidence precedes small size",
    { size: "small", confidence: "low" },
    draft("confidence-insufficient"),
  ],
  [
    "unknown confidence precedes unknown size",
    { size: "unknown", confidence: "unknown" },
    draft("confidence-insufficient"),
  ],
  [
    "failure to decompose precedes confidence and size",
    { size: "unknown", confidence: "low", decomposition: "failed" },
    draft("decomposition-failed"),
  ],
  [
    "failure to decompose precedes spec completeness",
    { decomposition: "failed", spec: Object.freeze({}) },
    draft("decomposition-failed"),
  ],
  [
    "invalid spec shape precedes decomposition failure",
    { decomposition: "failed", spec: null },
    draft("invalid-input"),
  ],
  [
    "unknown size precedes missing spec fields",
    { size: "unknown", spec: Object.freeze({}) },
    draft("size-unknown"),
  ],
  [
    "omitted medium spec reports all four",
    { size: "medium" },
    draft("spec-incomplete", fields),
  ],
  [
    "empty large spec reports all four",
    { size: "large", spec: Object.freeze({}) },
    draft("spec-incomplete", fields),
  ],
  [
    "empty and whitespace-only values retain the fixed field order",
    {
      spec: Object.freeze({
        risks: " ",
        acceptance: "  ",
        scope: "x",
        goal: "",
      }),
    },
    draft("spec-incomplete", ["goal", "acceptance", "risks"]),
  ],
]) {
  test(name, () => {
    const snapshot = Object.freeze({ ...base, ...patch });
    const original = JSON.stringify(snapshot);
    assert.deepEqual(evaluate(snapshot), expected);
    assert.deepEqual(evaluate(snapshot), expected);
    assert.equal(JSON.stringify(snapshot), original);
  });
}

test("all sixteen field-presence combinations give the canonical missing list", () => {
  for (let mask = 0; mask < 16; mask++) {
    const retained = fields.filter((_, i) => mask & (1 << i));
    const spec = Object.freeze(
      Object.fromEntries(retained.toReversed().map((k) => [k, "  fixture  "])),
    );
    const missing = fields.filter((k) => !retained.includes(k));
    const expected = missing.length
      ? draft("spec-incomplete", missing)
      : result("spec-review", "spec-ready");
    for (const size of ["medium", "large"])
      assert.deepEqual(
        evaluate(Object.freeze({ ...base, size, spec })),
        expected,
      );
  }
});

test("invalid supplied spec fields reject a small requirement too", () => {
  for (const key of fields) {
    for (const value of [null, 42, false, [], {}, undefined])
      assert.deepEqual(
        evaluate({ ...base, size: "small", spec: { [key]: value } }),
        draft("invalid-input"),
      );
  }
  for (const spec of [
    null,
    17,
    false,
    "sample",
    [],
    undefined,
    { ...complete, note: "sample" },
  ])
    assert.deepEqual(
      evaluate({ ...base, size: "small", spec }),
      draft("invalid-input"),
    );
});

test("required outer fields are exact and cannot be supplied by the spec", () => {
  for (const key of ["size", "confidence", "decomposition"]) {
    const snapshot = { ...base };
    delete snapshot[key];
    assert.deepEqual(evaluate(snapshot), draft("invalid-input"));
    for (const value of ["", null, 1, " other", {}, ["ready"]])
      assert.deepEqual(
        evaluate({ ...base, [key]: value }),
        draft("invalid-input"),
      );
  }
  for (const bad of [null, [], false, "sample", { ...base, note: "demo" }])
    assert.deepEqual(evaluate(bad), draft("invalid-input"));
});

test("changing a later request does not revise earlier missing fields", () => {
  const before = evaluate({ ...base });
  assert.deepEqual(
    evaluate({ ...base, size: "small", spec: complete }),
    result("task-candidate", "small-task-candidate"),
  );
  assert.deepEqual(before, draft("spec-incomplete", fields));
});
