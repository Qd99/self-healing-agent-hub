const LIMIT = 1_000_000_000;
const within = () => ({ status: "within", reason: "within-tolerance" });
const unknown = (reason) => ({ status: "unknown", reason });
const bounded = (n, lo, hi) => Number.isInteger(n) && n >= lo && n <= hi;

function exactRecord(value, keys) {
  if (!value || typeof value !== "object") return false;
  const proto = Object.getPrototypeOf(value);
  return (proto === null || proto === Object.prototype) &&
    Reflect.ownKeys(value).length === keys.length &&
    keys.every((key) => {
      const descriptor = Object.getOwnPropertyDescriptor(value, key);
      return descriptor?.enumerable && Object.hasOwn(descriptor, "value");
    });
}

function validSnapshot(snapshot) {
  if (!exactRecord(snapshot, ["workloadId", "value", "samples"])) return false;
  const { workloadId, value, samples } = snapshot;
  return typeof workloadId === "string" && workloadId.length <= 64 &&
    /^[A-Za-z0-9]/.test(workloadId) && !/[^A-Za-z0-9._-]/.test(workloadId) &&
    (value === null || bounded(value, 0, LIMIT)) && bounded(samples, 0, LIMIT);
}

// Evaluates declared observations only; neither collects samples nor infers significance.
export function comparePerfBaseline(input) {
  const invalid = { status: "invalid", reason: "invalid-input" };
  if (!exactRecord(input, ["metric", "baseline", "candidate", "toleranceBps", "minSamples"])) return invalid;
  const { metric, baseline, candidate, toleranceBps, minSamples } = input;
  if ((metric !== "latency-ms" && metric !== "throughput-rps") ||
      !validSnapshot(baseline) || !validSnapshot(candidate) ||
      !bounded(toleranceBps, 0, 10_000) || !bounded(minSamples, 1, LIMIT)) return invalid;

  if (baseline.workloadId !== candidate.workloadId) return unknown("workload-mismatch");
  if (baseline.value === null || candidate.value === null ||
      baseline.samples < minSamples || candidate.samples < minSamples) return unknown("insufficient-evidence");
  if (baseline.value === 0) return candidate.value === 0 ? within() : unknown("zero-baseline");

  const increase = candidate.value - baseline.value;
  const worseBy = metric === "latency-ms" ? increase : -increase;
  // Integer cross-products fit exactly: the maximum magnitude is 10^13.
  return worseBy * 10_000 > baseline.value * toleranceBps
    ? { status: "regression", reason: "tolerance-exceeded" }
    : within();
}
