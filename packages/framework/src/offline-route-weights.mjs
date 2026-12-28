const BPS = 10_000;
const LIMIT = 1_000_000;
const bounded = (n, lo, hi) => Number.isInteger(n) && n >= lo && n <= hi;
const ordinal = (a, b) => a < b ? -1 : a > b ? 1 : 0;
const result = (status, routes = []) => ({ mode: "advisory-only", status, routes });

function exactRecord(value, keys) {
  if (!value || typeof value !== "object") return false;
  const proto = Object.getPrototypeOf(value);
  return (proto === null || proto === Object.prototype) &&
    Reflect.ownKeys(value).length === keys.length && keys.every((key) => {
      const descriptor = Object.getOwnPropertyDescriptor(value, key);
      return descriptor?.enumerable && Object.hasOwn(descriptor, "value");
    });
}

function validRow(row) {
  if (!exactRecord(row, ["id", "successes", "failures"])) return false;
  return typeof row.id === "string" && row.id.length <= 64 && /^[A-Za-z0-9]/.test(row.id) &&
    !/[^A-Za-z0-9._-]/.test(row.id) && bounded(row.successes, 0, LIMIT) && bounded(row.failures, 0, LIMIT);
}

function assess({ id, successes, failures }, minSamples, maxFailureBps) {
  const n = successes + failures;
  let state = "insufficient", score = 0;
  if (n >= minSamples) {
    if (failures * BPS > n * maxFailureBps) {
      state = "circuit-open";
    } else {
      score = Math.floor(BPS * successes / n);
      state = score > 0 ? "eligible" : "no-weight";
    }
  }
  return { route: { id, state, weightBps: 0 }, score };
}

function distribute(eligible, totalScore) {
  const remainders = [];
  let remaining = BPS;
  for (const { route, score } of eligible) {
    const numerator = score * BPS;
    route.weightBps = Math.floor(numerator / totalScore);
    remaining -= route.weightBps;
    remainders.push({ route, remainder: numerator % totalScore });
  }
  remainders.sort((a, b) => b.remainder - a.remainder || ordinal(a.route.id, b.route.id));
  for (let i = 0; i < remaining; i++) remainders[i].route.weightBps++;
}

// Returns an offline allocation suggestion, never selects or invokes a route.
export function suggestRouteWeights(input) {
  if (!exactRecord(input, ["minSamples", "maxFailureBps", "rows"]) ||
      !bounded(input.minSamples, 1, LIMIT) || !bounded(input.maxFailureBps, 0, BPS) ||
      !Array.isArray(input.rows) || input.rows.length > 64 ||
      Reflect.ownKeys(input.rows).length !== input.rows.length + 1) return result("invalid-input");

  const seen = new Set();
  const assessed = [];
  for (let i = 0; i < input.rows.length; i++) {
    const row = Object.getOwnPropertyDescriptor(input.rows, i)?.value;
    if (!validRow(row) || seen.has(row.id)) return result("invalid-input");
    seen.add(row.id);
    assessed.push(assess(row, input.minSamples, input.maxFailureBps));
  }
  assessed.sort((a, b) => ordinal(a.route.id, b.route.id));
  const eligible = assessed.filter(({ score }) => score > 0);
  const routes = assessed.map(({ route }) => route);
  if (!eligible.length) return result("no-evidence", routes);

  distribute(eligible, eligible.reduce((sum, item) => sum + item.score, 0));
  return result("suggested", routes);
}
