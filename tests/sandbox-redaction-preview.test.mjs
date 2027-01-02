import test from "node:test";
import assert from "node:assert/strict";
import { previewSandboxRedaction as preview } from "../packages/framework/src/sandbox-redaction-preview.mjs";

const req = (service = "fixture-api", method = "READ") => ({ service, method });
const sample = () => ({ text: "ready", request: req(), rules: [req()] });
const result = (verdict, sanitizedText, redactedCount) => ({ mode: "advisory-only", verdict, sanitizedText, redactedCount });
const invalid = result("invalid", null, null);
test("exact fixture tuple matches and both classified token kinds are masked in full", () => {
  const input = { ...sample(), text: "ready secret:Demo-A retry private:Demo.B_2 done" };
  const out = preview(input);
  assert.deepEqual(out, result("match", "ready [REDACTED] retry [REDACTED] done", 2));
  assert.equal(input.text.includes("Demo-A"), true);
});
test("no-match still performs redaction and never echoes fixture values", () => {
  const input = { ...sample(), text: "secret:Example", rules: [] };
  assert.deepEqual(preview(input), result("no-match", "[REDACTED]", 1));
});
test("method and service must match on one tuple; no cross-product", () => {
  const input = { ...sample(), rules: [req("fixture-api", "WRITE"), req("fixture-cache", "READ")] };
  assert.deepEqual(preview(input), result("no-match", "ready", 0));
});
test("an empty message is valid, whether or not there is a matching declaration", () => {
  assert.deepEqual(preview({ ...sample(), text: "" }), result("match", "", 0));
});
test("every occurrence is redacted; repeated values are not collapsed", () => {
  assert.deepEqual(preview({ ...sample(), text: "private:A private:A failed" }), result("match", "[REDACTED] [REDACTED] failed", 2));
});
test("unrecognized or malformed text is withheld entirely rather than partially echoed", () => {
  for (const text of ["private:", "ready unknown", "ready  done", " done", "retry ", "ready\ndone", "private:样例", "secret:" + "A".repeat(65)]) {
    assert.deepEqual(preview({ ...sample(), text }), invalid);
  }
});
test("the token and overall text limits are enforced independently", () => {
  assert.deepEqual(preview({ ...sample(), text: Array(64).fill("ready").join(" ") }), result("match", Array(64).fill("ready").join(" "), 0));
  assert.deepEqual(preview({ ...sample(), text: Array(65).fill("ready").join(" ") }), invalid);
  assert.deepEqual(preview({ ...sample(), text: Array(40).fill("private:" + "a".repeat(55)).join(" ") }), invalid);
});
test("duplicate declarations, unrecognized services and wildcards never match", () => {
  for (const rules of [[req(), req()], [req("other")], [req("*")], [req("fixture-api", "*")], "all"]) {
    assert.deepEqual(preview({ ...sample(), rules }), invalid);
  }
});
test("invalid request discards even correctly classified text", () => {
  for (const request of [req("fixture-other"), req("fixture-api", "read"), null, {}]) {
    assert.deepEqual(preview({ ...sample(), request, text: "secret:Sample" }), invalid);
  }
});
test("accessor declarations do not execute", () => {
  const input = sample();
  let count = 0;
  Object.defineProperty(input.request, "method", { get() { count++; return "READ"; } });
  assert.deepEqual(preview(input), invalid);
  assert.equal(count, 0);
});
test("frozen input and order of distinct rules leave the preview deterministic", () => {
  const rules = Object.freeze([Object.freeze(req("fixture-assets")), Object.freeze(req())]);
  const input = Object.freeze({ text: "done", request: Object.freeze(req()), rules });
  assert.deepEqual(preview(input), result("match", "done", 0));
  assert.deepEqual(preview({ ...input, rules: [...rules].reverse() }), preview(input));
});
