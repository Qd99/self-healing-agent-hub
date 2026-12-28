const inputKeys = ["startedAtMs", "firstOutputAtMs", "endedAtMs", "evalPassed", "evalTotal", "costItems"];
const invalid = () => ({ status: "invalid-input", latencyMs: null, ttftMs: null, evalPassBps: null, totalCostMicros: null });
const nullableNat = (n, max) => n === null || (Number.isSafeInteger(n) && n >= 0 && n <= max);

function exactRecord(value, keys) {
  if (!value || typeof value !== "object") return false;
  const proto = Object.getPrototypeOf(value);
  return (proto === null || proto === Object.prototype) &&
    Reflect.ownKeys(value).length === keys.length && keys.every((key) => {
      const desc = Object.getOwnPropertyDescriptor(value, key);
      return desc?.enumerable && Object.hasOwn(desc, "value");
    });
}

function validTimes(times) {
  let lastKnown = 0;
  for (const t of times) {
    if (!nullableNat(t, Number.MAX_SAFE_INTEGER)) return false;
    if (t === null) continue;
    if (t < lastKnown) return false;
    lastKnown = t;
  }
  return true;
}

// undefined signals malformed evidence; null means a valid but incomplete observation.
function costOf(items) {
  if (items === null) return null;
  if (!Array.isArray(items) || items.length > 128 ||
      Reflect.ownKeys(items).length !== items.length + 1) return undefined;
  const ids = new Set();
  let total = 0, complete = items.length > 0;
  for (let i = 0; i < items.length; i++) {
    const item = Object.getOwnPropertyDescriptor(items, i)?.value;
    if (!exactRecord(item, ["id", "costMicros"]) || typeof item.id !== "string" ||
        item.id.length > 64 || !/^[A-Za-z0-9]/.test(item.id) || /[^A-Za-z0-9._-]/.test(item.id) ||
        ids.has(item.id) || !nullableNat(item.costMicros, 1_000_000_000_000)) return undefined;
    ids.add(item.id);
    if (item.costMicros === null) complete = false;
    else total += item.costMicros;
  }
  return complete ? total : null;
}

// Computes independent metrics from a supplied synthetic trace, without an exporter.
export function calculateTraceFormulas(input) {
  if (!exactRecord(input, inputKeys)) return invalid();
  const { startedAtMs, firstOutputAtMs, endedAtMs, evalPassed, evalTotal, costItems } = input;
  if (!validTimes([startedAtMs, firstOutputAtMs, endedAtMs]) ||
      !nullableNat(evalPassed, 1_000_000_000) || !nullableNat(evalTotal, 1_000_000_000) ||
      (evalTotal !== null && evalPassed !== null && evalPassed > evalTotal)) return invalid();
  const totalCostMicros = costOf(costItems);
  if (totalCostMicros === undefined) return invalid();

  const latencyMs = startedAtMs === null || endedAtMs === null ? null : endedAtMs - startedAtMs;
  const ttftMs = startedAtMs === null || firstOutputAtMs === null ? null : firstOutputAtMs - startedAtMs;
  const evalPassBps = evalPassed !== null && evalTotal > 0 ? Math.floor(evalPassed * 10_000 / evalTotal) : null;
  const status = [latencyMs, ttftMs, evalPassBps, totalCostMicros].includes(null) ? "partial" : "complete";
  return { status, latencyMs, ttftMs, evalPassBps, totalCostMicros };
}
