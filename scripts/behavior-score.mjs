const alpha = 0.00135;
const states = new Set(["pass", "fail", "unknown"]);

// P(X >= wins) = P(X <= losses) for a fair coin. With at most 49
// differences, even the intermediate integer products fit in 53 bits.
function signTest(wins, losses) {
  const n = wins + losses;
  let term = 1;
  let tail = 1;
  for (let k = 1; k <= losses; k++) {
    term = (term * (n - k + 1)) / k;
    tail += term;
  }
  return tail / 2 ** n;
}

function summarize(rows) {
  let unknown = 0;
  let first = 0;
  let second = 0;
  let passed = 0;
  let flips = 0;
  let wins = 0;
  let losses = 0;
  for (const { baseline, repeat, candidate } of rows) {
    if ([baseline, repeat, candidate].includes("unknown")) {
      unknown++;
      continue;
    }
    if (baseline === "pass") first++;
    if (repeat === "pass") second++;
    if (candidate === "pass") passed++;
    if (baseline !== repeat) flips++;
    const eitherPassed = baseline === "pass" || repeat === "pass";
    if (!eitherPassed && candidate === "pass") wins++;
    if (eitherPassed && candidate === "fail") losses++;
  }
  const known = rows.length - unknown;
  const rate = (count) => (known ? count / known : null);
  const pValue = signTest(wins, losses);
  return {
    total: rows.length,
    unknown,
    baseline: rate(first),
    repeat: rate(second),
    candidate: rate(passed),
    wins,
    losses,
    noiseFloor: rate(flips),
    netGain: rate(wins - losses),
    pValue,
    alpha,
    significant: pValue <= alpha,
  };
}

// The caller supplies one row per distinct input across both splits.
export function scoreBehavior(samples) {
  if (!Array.isArray(samples) || samples.length > 50) {
    throw new TypeError("Invalid behavior samples");
  }
  const groups = { visible: [], holdout: [] };
  for (const row of samples) {
    const { split, baseline, repeat, candidate } = row ?? {};
    if (
      (split !== "visible" && split !== "holdout") ||
      !states.has(baseline) ||
      !states.has(repeat) ||
      !states.has(candidate)
    ) {
      throw new TypeError("Invalid behavior samples");
    }
    groups[split].push({ baseline, repeat, candidate });
  }
  if (!groups.visible.length || !groups.holdout.length) {
    throw new TypeError("Invalid behavior samples");
  }

  const visible = summarize(groups.visible);
  const holdout = summarize(groups.holdout);
  const reasons = [];
  if (visible.unknown || holdout.unknown) reasons.push("unknown");
  if (visible.losses) reasons.push("visible_regression");
  if (holdout.netGain !== null && holdout.netGain <= holdout.noiseFloor) {
    reasons.push("noise_floor");
  }
  if (!holdout.significant) reasons.push("not_significant");
  return { accepted: reasons.length === 0, reasons, visible, holdout };
}
