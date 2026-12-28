// Parse only plain records of own data properties.
function record(input, keys) {
  if (!input || typeof input !== "object") return null;
  const proto = Object.getPrototypeOf(input);
  if (proto !== null && proto !== Object.prototype) return null;
  if (Reflect.ownKeys(input).length !== keys.length) return null;
  const result = Object.create(null);
  for (const key of keys) {
    const d = Object.getOwnPropertyDescriptor(input, key);
    if (!d?.enumerable || !Object.hasOwn(d, "value")) return null;
    result[key] = d.value;
  }
  return result;
}

const id = (s) => typeof s === "string" && s.length <= 64 &&
  /^[A-Za-z0-9]/.test(s) && !/[^A-Za-z0-9._-]/.test(s);
const identity = ["bugId", "caseId", "testDigest", "environment"];
const deltas = ["removedCases", "removedAssertions", "weakenedAssertions", "newSkips", "newOnly"];
const natural = (n) => Number.isSafeInteger(n) && n >= 0;
const hex = (s, length) => typeof s === "string" && s.length === length && !/[^0-9a-f]/.test(s);
const validIdentity = (x) => id(x.bugId) && id(x.caseId) && hex(x.testDigest, 64) && id(x.environment);
const report = (verdict) => ({ mode: "advisory-only", verdict });

function receipt(value) {
  // null = not supplied, undefined = malformed. Missing optional sequence fields
  // are unknown; identity and typed outcome fields cannot be silently defaulted.
  if (value === null) return null;
  if (typeof value !== "object") return undefined;
  const optional = ["sequence", "sequenceScope"].filter((key) => Object.hasOwn(value, key));
  const r = record(value, [...identity, "sha", "outcome", "failureCode", "exitCode", "assertions", ...optional]);
  if (!r || !validIdentity(r) || !hex(r.sha, 40) ||
      !["failed", "passed", "skipped", "unknown"].includes(r.outcome) ||
      !(r.failureCode === null || id(r.failureCode)) ||
      !(r.exitCode === null || (natural(r.exitCode) && r.exitCode <= 255)) ||
      !(r.assertions === null || natural(r.assertions))) return undefined;
  for (const [key, valid] of [["sequence", natural], ["sequenceScope", id]]) {
    if (!Object.hasOwn(r, key)) r[key] = null;
    if (r[key] !== null && !valid(r[key])) return undefined;
  }
  return r;
}

function contradiction(r, target, isRed) {
  if (!r) return false;
  if (identity.some((key) => r[key] !== target[key]) || r.assertions === 0) return true;
  const expected = isRed ? "failed" : "passed";
  if (r.outcome !== "unknown" && r.outcome !== expected) return true;
  return isRed
    ? r.exitCode === 0 || (r.failureCode !== null && r.failureCode !== target.expectedFailure)
    : (r.exitCode !== null && r.exitCode !== 0) || r.failureCode !== null;
}

function missing(r) {
  return !r || r.outcome === "unknown" || r.assertions === null || r.exitCode === null ||
    r.sequence === null || r.sequenceScope === null;
}

// Compares supplied declarations; does not execute tests, authenticate a clock,
// inspect source code or prove that a test ran. Known violations outrank gaps.
export function evaluateBugReceipts(input) {
  const t = record(input, [...identity, "expectedFailure", "red", "green", "testDiff"]);
  if (!t || !validIdentity(t) || !id(t.expectedFailure)) return report("invalid");
  const red = receipt(t.red), green = receipt(t.green);
  const diff = t.testDiff === null ? null : record(t.testDiff, deltas);
  if (red === undefined || green === undefined ||
      (t.testDiff !== null && (!diff || !deltas.every((key) => natural(diff[key])))))
    return report("invalid");
  if ((diff && deltas.some((key) => diff[key] !== 0)) ||
      contradiction(red, t, true) || contradiction(green, t, false)) return report("blocked");
  if (red && green) {
    if (red.sha === green.sha ||
        (red.assertions !== null && green.assertions !== null && green.assertions < red.assertions))
      return report("blocked");
    if (red.sequenceScope !== null && green.sequenceScope !== null &&
        (red.sequenceScope !== green.sequenceScope ||
         (red.sequence !== null && green.sequence !== null && red.sequence >= green.sequence)))
      return report("blocked");
  }
  if (!diff || missing(red) || missing(green) || red.failureCode === null) return report("incomplete");
  return report("consistent");
}
