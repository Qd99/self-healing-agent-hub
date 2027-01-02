const MAX_SAMPLE = 1_000_000_000;
const outcome = (status, trailingBreaches = 0) => ({ mode: "advisory-only", status, trailingBreaches });
const inRange = (n, min, max) => Number.isInteger(n) && n >= min && n <= max;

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

function validPolicy(policy) {
  return exactRecord(policy, ["minRequests", "maxErrorBps", "maxP95Ms", "consecutiveBreaches"]) &&
    inRange(policy.minRequests, 1, MAX_SAMPLE) && inRange(policy.maxErrorBps, 0, 10_000) &&
    inRange(policy.maxP95Ms, 0, MAX_SAMPLE) && inRange(policy.consecutiveBreaches, 1, 32);
}

function classifyWindow(sample, policy) {
  if (!exactRecord(sample, ["requests", "errors", "p95Ms"]) ||
      !inRange(sample.requests, 0, MAX_SAMPLE) || !inRange(sample.errors, 0, sample.requests) ||
      !(sample.p95Ms === null || inRange(sample.p95Ms, 0, MAX_SAMPLE))) return "invalid";
  if (sample.requests < policy.minRequests || sample.p95Ms === null) return "unknown";
  // Both products are bounded by 10^13, so no division or rounding is needed.
  return sample.errors * 10_000 > policy.maxErrorBps * sample.requests || sample.p95Ms > policy.maxP95Ms
    ? "breach" : "healthy";
}

// A retrospective signal over supplied windows. No probe, release, or rollback action.
export function evaluateReleaseHealth(input) {
  if (!exactRecord(input, ["policy", "windows"]) || !validPolicy(input.policy)) return outcome("invalid-input");
  const { windows, policy } = input;
  if (!Array.isArray(windows) || windows.length > 128 ||
      Reflect.ownKeys(windows).length !== windows.length + 1) return outcome("invalid-input");

  let latest = "unknown";
  let trailing = 0;
  for (let i = 0; i < windows.length; i++) {
    latest = classifyWindow(Object.getOwnPropertyDescriptor(windows, i)?.value, policy);
    if (latest === "invalid") return outcome("invalid-input");
    trailing = latest === "breach" ? trailing + 1 : 0;
  }
  if (latest === "unknown") return outcome("insufficient-evidence");
  if (latest === "healthy") return outcome("within-threshold");
  return outcome(trailing >= policy.consecutiveBreaches ? "rollback-review" : "watch", trailing);
}
