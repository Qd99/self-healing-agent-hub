import assert from "node:assert/strict";
import test from "node:test";
import { classifyTrustReview } from "../packages/framework/src/trust-review-advisory.mjs";

const report = (risk, route, reason) => ({
  mode: "advisory-only",
  risk,
  route,
  reason,
});
const hold = report("unknown", "hold", "invalid-input");
const stages = ["unreviewed", "single-review", "independent-reviews"];
const matrix = [
  [
    "read-only",
    [
      report("low", "manual-review", "additional-review-needed"),
      report("low", "manual-review", "additional-review-needed"),
      report("low", "eligible-for-review", "low-reviewed"),
    ],
  ],
  [
    "draft-change",
    stages.map(() => report("medium", "manual-review", "change-review-needed")),
  ],
  [
    "sensitive-change",
    stages.map(() =>
      report("high", "manual-review", "sensitive-review-needed"),
    ),
  ],
];

for (const [changeClass, outcomes] of matrix) {
  for (const [index, evidenceStage] of stages.entries()) {
    test(`${changeClass} / ${evidenceStage} yields only the advisory record`, () => {
      const snapshot = Object.freeze({ changeClass, evidenceStage });
      assert.deepEqual(classifyTrustReview(snapshot), outcomes[index]);
      assert.deepEqual(classifyTrustReview(snapshot), outcomes[index]);
      assert.deepEqual(snapshot, { changeClass, evidenceStage });
    });
  }
}

test("missing and extra fields hold the proposed review", () => {
  for (const value of [
    {},
    { changeClass: "read-only" },
    { evidenceStage: "independent-reviews" },
    {
      changeClass: "read-only",
      evidenceStage: "independent-reviews",
      note: "sample",
    },
  ]) {
    assert.deepEqual(classifyTrustReview(Object.freeze(value)), hold);
  }
});

test("labels are exact, with no case folding or implicit default route", () => {
  for (const changeClass of [
    "",
    "read-ONLY",
    " read-only",
    "other",
    null,
    1,
    {},
  ]) {
    assert.deepEqual(
      classifyTrustReview({
        changeClass,
        evidenceStage: "independent-reviews",
      }),
      hold,
    );
  }
  for (const evidenceStage of [
    "",
    "later",
    " single-review",
    "SINGLE-REVIEW",
    null,
    false,
    [],
  ]) {
    assert.deepEqual(
      classifyTrustReview({ changeClass: "read-only", evidenceStage }),
      hold,
    );
  }
});

test("non-record and array inputs yield hold, not exceptions", () => {
  for (const value of [undefined, null, false, 1, "read-only", []]) {
    assert.deepEqual(classifyTrustReview(value), hold);
  }
});

test("recommendations do not depend on a previous record", () => {
  const low = {
    changeClass: "read-only",
    evidenceStage: "independent-reviews",
  };
  const high = {
    changeClass: "sensitive-change",
    evidenceStage: "independent-reviews",
  };
  const first = classifyTrustReview(low);
  assert.deepEqual(first, report("low", "eligible-for-review", "low-reviewed"));
  assert.deepEqual(
    classifyTrustReview(high),
    report("high", "manual-review", "sensitive-review-needed"),
  );
  assert.deepEqual(first, report("low", "eligible-for-review", "low-reviewed"));
  assert.deepEqual(classifyTrustReview(low), first);
});
