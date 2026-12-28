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
const natural = (n) => Number.isSafeInteger(n) && n >= 0;
const report = (verdict, spentMicros = null, remainingMicros = null) => ({
  mode: "advisory-only", verdict, spentMicros, remainingMicros,
});

// Half-open event-time window in one declared currency; never reserves a budget.
export function evaluateCostWindow(input) {
  const w = record(input, ["currency", "startMs", "endMs", "limitMicros", "ledgerComplete", "entries"]);
  if (!w || typeof w.currency !== "string" || w.currency.length !== 3 ||
      /[^A-Z]/.test(w.currency) || !natural(w.startMs) || !natural(w.endMs) ||
      w.startMs >= w.endMs || !natural(w.limitMicros) || typeof w.ledgerComplete !== "boolean")
    return report("invalid");
  const entries = list(w.entries, 512);
  if (!entries) return report("invalid");

  const facts = new Map();
  let spent = 0;
  for (const raw of entries) {
    const e = record(raw, ["id", "currency", "atMs", "amountMicros"]);
    if (!e || !id(e.id) || e.currency !== w.currency || !natural(e.atMs) ||
        !natural(e.amountMicros)) return report("invalid");
    const prior = facts.get(e.id);
    if (prior) {
      if (e.atMs !== prior.atMs || e.amountMicros !== prior.amountMicros) return report("invalid");
      continue;
    }
    facts.set(e.id, e);
    if (w.startMs <= e.atMs && e.atMs < w.endMs) {
      if (e.amountMicros > Number.MAX_SAFE_INTEGER - spent) return report("invalid");
      spent += e.amountMicros;
    }
  }
  if (!w.ledgerComplete) return report("incomplete");
  return report(spent > w.limitMicros ? "over-budget" : "within-budget", spent,
    Math.max(0, w.limitMicros - spent));
}
