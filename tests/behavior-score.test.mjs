import assert from "node:assert/strict";
import { test } from "node:test";
import { scoreBehavior } from "../scripts/behavior-score.mjs";

const visible = {
  split: "visible",
  baseline: "pass",
  repeat: "pass",
  candidate: "pass",
};
const win = {
  split: "holdout",
  baseline: "fail",
  repeat: "fail",
  candidate: "pass",
};
const tie = { ...visible, split: "holdout" };
const wins = (n) => Array.from({ length: n }, () => ({ ...win }));

test("only deterministic aggregates leave the scorer, with one vote per input", () => {
  const rows = [{ ...visible, input: "private", id: "hidden" }, ...wins(10)];
  const report = scoreBehavior(rows);
  assert.deepEqual(report, {
    accepted: true,
    reasons: [],
    visible: {
      total: 1,
      unknown: 0,
      baseline: 1,
      repeat: 1,
      candidate: 1,
      wins: 0,
      losses: 0,
      noiseFloor: 0,
      netGain: 0,
      pValue: 1,
      alpha: 0.00135,
      significant: false,
    },
    holdout: {
      total: 10,
      unknown: 0,
      baseline: 0,
      repeat: 0,
      candidate: 1,
      wins: 10,
      losses: 0,
      noiseFloor: 0,
      netGain: 1,
      pValue: 1 / 1024,
      alpha: 0.00135,
      significant: true,
    },
  });
  assert.deepEqual(scoreBehavior(rows.reverse()), report);
});

test("ties cannot rescue zero or nine differences, even at the size limit", () => {
  for (const n of [0, 9]) {
    const report = scoreBehavior([
      visible,
      ...wins(n),
      ...Array(49 - n).fill(tie),
    ]);
    assert.equal(report.accepted, false);
    assert.equal(report.holdout.pValue, 2 ** -n);
    assert.ok(report.reasons.includes("not_significant"));
  }
  assert.equal(scoreBehavior([visible, ...wins(49)]).holdout.pValue, 2 ** -49);
  const loss = { ...tie, candidate: "fail" };
  const mixed = scoreBehavior([visible, ...wins(15), loss, { ...loss }]);
  assert.equal(mixed.holdout.losses, 2);
  assert.equal(mixed.holdout.pValue, 154 / 131072);
  assert.equal(mixed.accepted, true);
});

test("either baseline passing counts against a failed candidate exactly once", () => {
  for (const key of ["baseline", "repeat"]) {
    const loss = { ...win, [key]: "pass", candidate: "fail" };
    const rejected = scoreBehavior([visible, ...wins(12), loss]);
    assert.equal(rejected.holdout.pValue, 14 / 8192);
    assert.equal(rejected.accepted, false);
    const accepted = scoreBehavior([visible, ...wins(13), loss]);
    assert.equal(accepted.holdout.pValue, 15 / 16384);
    assert.equal(accepted.holdout.netGain, 12 / 14);
    assert.equal(accepted.accepted, true);
    const regression = scoreBehavior([
      { ...loss, split: "visible" },
      { ...win, split: "visible" },
      ...wins(10),
    ]);
    assert.equal(regression.accepted, false);
    assert.deepEqual(regression.reasons, ["visible_regression"]);
  }
});

test("opposite flips do not cancel, and significant gain must strictly exceed noise", () => {
  const flips = wins(10).map((row, i) => ({
    ...row,
    [i % 2 ? "baseline" : "repeat"]: "pass",
  }));
  const report = scoreBehavior([visible, ...wins(10), ...flips]);
  assert.equal(report.holdout.baseline, 0.25);
  assert.equal(report.holdout.repeat, 0.25);
  assert.equal(report.holdout.noiseFloor, 0.5);
  assert.equal(report.holdout.netGain, 0.5);
  assert.equal(report.holdout.significant, true);
  assert.equal(report.accepted, false);
  assert.deepEqual(report.reasons, ["noise_floor"]);
  assert.equal(scoreBehavior([visible, ...wins(11), ...flips]).accepted, true);
});

test("any unknown blocks acceptance without turning into a win or loss", () => {
  const incomplete = scoreBehavior([visible, { ...win, baseline: "unknown" }]);
  assert.equal(incomplete.holdout.netGain, null);
  assert.equal(incomplete.holdout.pValue, 1);
  assert.equal(incomplete.accepted, false);
  for (const split of ["visible", "holdout"]) {
    for (const key of ["baseline", "repeat", "candidate"]) {
      const row = { ...win, split, [key]: "unknown" };
      const report = scoreBehavior([visible, ...wins(10), row]);
      assert.equal(report.accepted, false);
      assert.deepEqual(report.reasons, ["unknown"]);
      assert.equal(report[split].unknown, 1);
      assert.equal(report[split].wins, split === "visible" ? 0 : 10);
      assert.equal(report[split].losses, 0);
    }
  }
});

test("incomplete holdout preserves public regressions without inferring partial statistics", () => {
  const report = scoreBehavior([
    { ...visible, candidate: "fail" },
    { ...win, repeat: "unknown" },
  ]);
  assert.deepEqual(report.reasons, ["unknown", "visible_regression"]);
});
test("invalid groups, size or states fail closed without echoing data", () => {
  for (const rows of [
    null,
    [],
    [visible],
    [win],
    [visible, ...wins(50)],
    [visible, win, null],
    [visible, win, { ...win, split: "private" }],
    [visible, win, { ...win, repeat: "private" }],
    [visible, win, { ...win, candidate: undefined }],
  ]) {
    assert.throws(() => scoreBehavior(rows), {
      message: "Invalid behavior samples",
    });
  }
});
