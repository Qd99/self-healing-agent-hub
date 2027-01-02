// Evaluate declared, single-run aggregate evidence; this does not run mutants,
// authenticate a report, or decide whether to retain a generated test.
const mutantFields = ["total", "killed", "survived", "equivalent", "unresolved"];
const assertionFields = ["total", "detected", "missed", "unresolved"];

function fields(value, keys) {
  if (value === null || typeof value !== "object") return null;
  const proto = Object.getPrototypeOf(value);
  if (proto !== null && proto !== Object.prototype) return null;
  if (Reflect.ownKeys(value).length !== keys.length) return null;
  const out = Object.create(null);
  for (const key of keys) {
    const field = Object.getOwnPropertyDescriptor(value, key);
    if (!field?.enumerable || !Object.hasOwn(field, "value")) return null;
    out[key] = field.value;
  }
  return out;
}

const natural = (n) => Number.isSafeInteger(n) && n >= 0;
const validThreshold = (bps) => natural(bps) && bps <= 10000;
const report = (verdict, mutationScoreBps = null, assertionDetectionBps = null) => ({
  mode: "advisory-only", verdict, mutationScoreBps, assertionDetectionBps,
});

function partition(value, keys) {
  const counts = fields(value, keys);
  if (!counts || !keys.every((k) => natural(counts[k]))) return null;
  const accounted = keys.slice(1).reduce((sum, k) => sum + BigInt(counts[k]), 0n);
  return accounted === BigInt(counts.total) ? counts : null;
}

function basisPoints(hits, misses) {
  const denominator = BigInt(hits) + BigInt(misses);
  return denominator === 0n ? null : Number((BigInt(hits) * 10000n) / denominator);
}

export function evaluateTestEffectiveness(input) {
  const parts = fields(input, ["mutation", "assertions", "thresholds"]);
  if (!parts) return report("invalid");
  const m = partition(parts.mutation, mutantFields);
  const a = partition(parts.assertions, assertionFields);
  const t = fields(parts.thresholds, ["mutationBps", "assertionBps"]);
  if (!m || !a || !t || !validThreshold(t.mutationBps) || !validThreshold(t.assertionBps))
    return report("invalid");

  const mutation = basisPoints(m.killed, m.survived);
  const assertions = basisPoints(a.detected, a.missed);
  if (m.unresolved || a.unresolved || mutation === null || assertions === null)
    return report("incomplete", mutation, assertions);

  // With integral thresholds, floor(x) >= threshold is exactly x >= threshold.
  const met = mutation >= t.mutationBps && assertions >= t.assertionBps;
  return report(met ? "meets-thresholds" : "below-threshold", mutation, assertions);
}
