import assert from "node:assert/strict";
import test from "node:test";
import { evaluateSandboxPolicyPreview as preview } from "../packages/framework/src/sandbox-policy-preview.mjs";

const name = "FIXTURE_PAPER_7";
const label = "fixture-paper-7";
const policy = (names = [name], labels = [label]) =>
  Object.freeze({
    placeholderNames: Object.freeze(names),
    destinationLabels: Object.freeze(labels),
  });
const request = (placeholderName = name, destinationLabel = label) =>
  Object.freeze({ placeholderName, destinationLabel });
const hold = (reason) => ({ mode: "advisory-only", status: "hold", reason });
const match = {
  mode: "advisory-only",
  status: "policy-match",
  reason: "declared-match",
};
const invalid = hold("invalid-input");

test("an exact name and label match yields only non-executing metadata", () => {
  const p = policy(["FIXTURE_ALT", name], [label, "fixture-alt"]);
  const q = request();
  assert.deepEqual(preview(p, q), match);
  assert.deepEqual(preview(p, q), match);
  assert.deepEqual(p, {
    placeholderNames: ["FIXTURE_ALT", name],
    destinationLabels: [label, "fixture-alt"],
  });
  assert.deepEqual(q, { placeholderName: name, destinationLabel: label });
});

test("either or both empty lists report not configured", () => {
  for (const p of [policy([], []), policy([], [label]), policy([name], [])])
    assert.deepEqual(preview(p, request()), hold("not-configured"));
});

test("unregistered placeholder and unlisted destination have distinct reasons", () => {
  assert.deepEqual(
    preview(policy(), request("FIXTURE_OTHER", label)),
    hold("placeholder-not-registered"),
  );
  assert.deepEqual(
    preview(policy(), request(name, "fixture-other")),
    hold("destination-not-listed"),
  );
});

test("if both identifiers are unregistered the placeholder is checked first", () => {
  assert.deepEqual(
    preview(policy(), request("FIXTURE_OTHER", "fixture-other")),
    hold("placeholder-not-registered"),
  );
});

test("registration is exact: a legal prefix is not membership", () => {
  assert.deepEqual(
    preview(policy(), request("FIXTURE_PAPER", label)),
    hold("placeholder-not-registered"),
  );
  assert.deepEqual(
    preview(policy(), request(name, "fixture-paper")),
    hold("destination-not-listed"),
  );
});

test("the shortest and longest permitted suffixes can match", () => {
  for (const size of [1, 40]) {
    const n = "FIXTURE_A" + "_".repeat(size - 1);
    const l = "fixture-a" + "-".repeat(size - 1);
    assert.deepEqual(preview(policy([n], [l]), request(n, l)), match);
  }
});

test("32 unique entries per list are valid, 33 in either list is invalid", () => {
  const names = Array.from({ length: 32 }, (_, i) => "FIXTURE_N" + i);
  const labels = Array.from({ length: 32 }, (_, i) => "fixture-n" + i);
  const q = request(names[31], labels[31]);
  assert.deepEqual(preview(policy(names, labels), q), match);
  assert.deepEqual(
    preview(policy([...names, "FIXTURE_N32"], labels), q),
    invalid,
  );
  assert.deepEqual(
    preview(policy(names, [...labels, "fixture-n32"]), q),
    invalid,
  );
});

test("duplicate entries on either side invalidate the whole declaration", () => {
  for (const p of [
    policy([name, name], [label]),
    policy([name], [label, label]),
  ])
    assert.deepEqual(preview(p, request()), invalid);
});

test("invalid placeholder syntax in a request or declaration is invalid, not absent", () => {
  for (const n of [
    "FIXTURE_",
    "FIXTURE_9BAD",
    "FIXTURE_A-Z",
    "fixture_A",
    "FIXTURE_" + "A".repeat(41),
    "FIXTURE_A ",
    null,
    3,
  ]) {
    assert.deepEqual(preview(policy(), request(n, label)), invalid);
    assert.deepEqual(preview(policy([name, n], [label]), request()), invalid);
  }
});

test("invalid destination syntax in a request or declaration is invalid, not absent", () => {
  for (const l of [
    "fixture-",
    "fixture-9bad",
    "fixture-a_b",
    "fixture-A",
    "fixture-" + "a".repeat(41),
    "fixture-a ",
    null,
    3,
  ]) {
    assert.deepEqual(preview(policy(), request(name, l)), invalid);
    assert.deepEqual(preview(policy([name], [label, l]), request()), invalid);
  }
});

test("missing, mistyped or extra policy fields cannot match", () => {
  for (const p of [
    null,
    [],
    {},
    { placeholderNames: [name] },
    { destinationLabels: [label] },
    { placeholderNames: name, destinationLabels: [label] },
    { placeholderNames: [name], destinationLabels: label },
    { ...policy(), note: "demo" },
  ])
    assert.deepEqual(preview(p, request()), invalid);
});

test("the request cannot supply missing policy lists and must have the exact shape", () => {
  for (const q of [
    null,
    [],
    {},
    { placeholderName: name },
    { destinationLabel: label },
    { ...request(), ...policy() },
    { ...request(), note: "demo" },
  ])
    assert.deepEqual(preview(policy(), q), invalid);
});

test("malformed request takes precedence over empty but valid lists", () => {
  assert.deepEqual(preview(policy([], []), { placeholderName: name }), invalid);
});

test("checking one declaration does not register its labels in another", () => {
  const other = policy(["FIXTURE_OTHER"], ["fixture-other"]);
  assert.deepEqual(preview(policy(), request()), match);
  assert.deepEqual(
    preview(other, request()),
    hold("placeholder-not-registered"),
  );
  assert.deepEqual(preview(policy(), request()), match);
});
