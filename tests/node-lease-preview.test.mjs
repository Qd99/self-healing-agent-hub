import assert from "node:assert/strict";
import test from "node:test";
import { inspectNodeLeaseMetadata as inspect } from "../packages/framework/src/node-lease-preview.mjs";

const lease = Object.freeze({
  scopeLabel: "fixture-sample",
  issuedAtMs: 10,
  expiresAtMs: 20,
  revokedAtMs: null,
});
const context = Object.freeze({
  expectedScopeLabel: "fixture-sample",
  asOfMs: 15,
  maxTtlMs: 10,
});
const expected = (state) => ({ mode: "advisory-only", state });

for (const [name, l, c, state] of [
  ["before start", {}, { asOfMs: 9 }, "not-yet-started"],
  ["start instant is current", {}, { asOfMs: 10 }, "current-metadata"],
  [
    "last instant before expiry remains current",
    {},
    { asOfMs: 19 },
    "current-metadata",
  ],
  ["expiry instant is excluded", {}, { asOfMs: 20 }, "expired"],
  ["a past expiry remains expired", {}, { asOfMs: 21 }, "expired"],
  [
    "revocation at issue time is observable immediately",
    { revokedAtMs: 10 },
    { asOfMs: 10 },
    "revoked",
  ],
  [
    "revocation at the snapshot instant is observable",
    { revokedAtMs: 15 },
    {},
    "revoked",
  ],
  [
    "revocation remains visible after natural expiry",
    { revokedAtMs: 19 },
    { asOfMs: 21 },
    "revoked",
  ],
  [
    "revocation takes precedence over scope mismatch",
    { revokedAtMs: 12 },
    { expectedScopeLabel: "fixture-other" },
    "revoked",
  ],
  [
    "scope mismatch takes precedence over expiry",
    {},
    { expectedScopeLabel: "fixture-other", asOfMs: 20 },
    "scope-mismatch",
  ],
  [
    "scope mismatch takes precedence over start",
    {},
    { expectedScopeLabel: "fixture-other", asOfMs: 0 },
    "scope-mismatch",
  ],
  ["cap equal to duration is valid", {}, { maxTtlMs: 10 }, "current-metadata"],
  [
    "one millisecond over the cap is invalid even if revoked",
    { revokedAtMs: 12 },
    { maxTtlMs: 9 },
    "invalid",
  ],
  [
    "future revocation is malformed, not a current state",
    { revokedAtMs: 16 },
    {},
    "invalid",
  ],
  [
    "revocation at expiry is malformed",
    { revokedAtMs: 20 },
    { asOfMs: 21 },
    "invalid",
  ],
  ["revocation before issue is malformed", { revokedAtMs: 9 }, {}, "invalid"],
  [
    "zero timestamp is distinct from absent revocation",
    { issuedAtMs: 0, expiresAtMs: 5, revokedAtMs: 0 },
    { asOfMs: 0 },
    "revoked",
  ],
]) {
  test(name, () => {
    const l1 = Object.freeze({ ...lease, ...l }),
      c1 = Object.freeze({ ...context, ...c });
    assert.deepEqual(inspect(l1, c1), expected(state));
    assert.deepEqual(inspect(l1, c1), expected(state));
    assert.deepEqual(l1, { ...lease, ...l });
    assert.deepEqual(c1, { ...context, ...c });
  });
}

test("invalid numeric values are never implicitly converted", () => {
  for (const field of [
    "issuedAtMs",
    "expiresAtMs",
    "revokedAtMs",
    "asOfMs",
    "maxTtlMs",
  ]) {
    for (const bad of [
      -1,
      0.5,
      Number.MAX_SAFE_INTEGER + 1,
      Infinity,
      NaN,
      "12",
      true,
    ]) {
      const l = { ...lease },
        c = { ...context };
      if (field in l) l[field] = bad;
      else c[field] = bad;
      assert.deepEqual(inspect(l, c), expected("invalid"));
    }
  }
});

test("positive duration and positive cap are required", () => {
  assert.deepEqual(
    inspect({ ...lease, expiresAtMs: 10 }, context),
    expected("invalid"),
  );
  assert.deepEqual(
    inspect({ ...lease, expiresAtMs: 9 }, context),
    expected("invalid"),
  );
  assert.deepEqual(
    inspect(lease, { ...context, maxTtlMs: 0 }),
    expected("invalid"),
  );
});

test("safe integer upper boundary can be classified without overflow", () => {
  const max = Number.MAX_SAFE_INTEGER;
  assert.deepEqual(
    inspect(
      { ...lease, issuedAtMs: max - 1, expiresAtMs: max },
      { ...context, asOfMs: max - 1, maxTtlMs: 1 },
    ),
    expected("current-metadata"),
  );
  assert.deepEqual(
    inspect(
      { ...lease, issuedAtMs: max - 1, expiresAtMs: max },
      { ...context, asOfMs: max, maxTtlMs: 1 },
    ),
    expected("expired"),
  );
});

test("exact ordinary record shapes are required", () => {
  for (const key of Object.keys(lease)) {
    const l = { ...lease };
    delete l[key];
    assert.deepEqual(inspect(l, context), expected("invalid"));
  }
  for (const key of Object.keys(context)) {
    const c = { ...context };
    delete c[key];
    assert.deepEqual(inspect(lease, c), expected("invalid"));
  }
  for (const value of [null, [], false, "sample"]) {
    assert.deepEqual(inspect(value, context), expected("invalid"));
    assert.deepEqual(inspect(lease, value), expected("invalid"));
  }
  assert.deepEqual(
    inspect({ ...lease, note: "sample" }, context),
    expected("invalid"),
  );
  assert.deepEqual(
    inspect(lease, { ...context, note: "sample" }),
    expected("invalid"),
  );
});

test("scope labels must be well formed on both records", () => {
  for (const tag of ["fixture-a", "fixture-" + "a".repeat(40)]) {
    assert.deepEqual(
      inspect(
        { ...lease, scopeLabel: tag },
        { ...context, expectedScopeLabel: tag },
      ),
      expected("current-metadata"),
    );
  }
  for (const bad of [
    "fixture-",
    "fixture-X",
    "fixture-1x",
    "fixture-" + "a".repeat(41),
    "fixture-a_b",
    null,
    1,
  ]) {
    assert.deepEqual(
      inspect({ ...lease, scopeLabel: bad }, context),
      expected("invalid"),
    );
    assert.deepEqual(
      inspect(lease, { ...context, expectedScopeLabel: bad }),
      expected("invalid"),
    );
  }
});
