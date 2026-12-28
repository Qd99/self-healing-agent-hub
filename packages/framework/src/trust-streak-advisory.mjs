// Parse only plain records and dense bounded arrays of own data properties.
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

function list(input, max) {
  if (!Array.isArray(input) || input.length > max ||
      Reflect.ownKeys(input).length !== input.length + 1) return null;
  const result = [];
  for (let i = 0; i < input.length; ++i) {
    const d = Object.getOwnPropertyDescriptor(input, i);
    if (!d?.enumerable || !Object.hasOwn(d, "value")) return null;
    result.push(d.value);
  }
  return result;
}

const id = (s) => typeof s === "string" && s.length <= 64 &&
  /^[A-Za-z0-9]/.test(s) && !/[^A-Za-z0-9._-]/.test(s);
const bounded = (n, min, max) => Number.isSafeInteger(n) && min <= n && n <= max;
const report = (verdict, suggestedLevel = null, passStreak = null, failStreak = null) => ({
  mode: "advisory-only", verdict, suggestedLevel, passStreak, failStreak,
});

// A bounded sequence of declared outcomes yields a level suggestion, never a grant.
export function evaluateTrustStreak(input) {
  const x = record(input, ["subjectId", "policyId", "level", "promoteAfter", "demoteAfter", "events"]);
  if (!x || !id(x.subjectId) || !id(x.policyId) || !bounded(x.level, 0, 3) ||
      !bounded(x.promoteAfter, 1, 128) || !bounded(x.demoteAfter, 1, 128))
    return report("invalid");
  const events = list(x.events, 128);
  if (!events) return report("invalid");

  const seen = new Set();
  let previous = 0, passes = 0, failures = 0;
  for (const raw of events) {
    const e = record(raw, ["id", "subjectId", "policyId", "sequence", "outcome"]);
    if (!e || !id(e.id) || seen.has(e.id) || e.subjectId !== x.subjectId ||
        e.policyId !== x.policyId || !Number.isSafeInteger(e.sequence) ||
        e.sequence <= previous || !["pass", "fail", "unknown"].includes(e.outcome))
      return report("invalid");
    seen.add(e.id);
    if (e.sequence - previous !== 1) { passes = 0; failures = 0; }
    passes = e.outcome === "pass" ? passes + 1 : 0;
    failures = e.outcome === "fail" ? failures + 1 : 0;
    previous = e.sequence;
  }
  if (passes >= x.promoteAfter && x.level < 3) return report("promote", x.level + 1, passes, failures);
  if (failures >= x.demoteAfter && x.level > 0) return report("demote", x.level - 1, passes, failures);
  return report("hold", x.level, passes, failures);
}
