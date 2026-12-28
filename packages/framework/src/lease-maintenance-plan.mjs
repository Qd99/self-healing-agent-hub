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
const generation = (n) => Number.isSafeInteger(n) && n > 0;
const report = (verdict, plan = []) => ({ mode: "advisory-only", verdict, plan });

// Build a plan from fixture metadata. No worker, identity provider or cleanup is invoked.
export function planLeaseMaintenance(input) {
  const x = record(input, ["scope", "nowMs", "leases", "requests"]);
  if (!x || !id(x.scope) || !natural(x.nowMs)) return report("invalid");
  const leases = list(x.leases, 128), requests = list(x.requests, 128);
  if (!leases || !requests) return report("invalid");
  const rows = new Map();
  for (const raw of leases) {
    const lease = record(raw, ["id", "generation", "expiresAtMs"]);
    if (!lease || !id(lease.id) || rows.has(lease.id) || !generation(lease.generation) ||
        !natural(lease.expiresAtMs)) return report("invalid");
    rows.set(lease.id, { lease, revoke: false, extension: lease.expiresAtMs });
  }
  for (const raw of requests) {
    const r = record(raw, ["id", "generation", "scope", "kind", "newExpiresAtMs"]);
    if (!r || !id(r.id) || !id(r.scope) || !generation(r.generation) ||
        !(r.kind === "renew" ? natural(r.newExpiresAtMs) : r.kind === "revoke" && r.newExpiresAtMs === null))
      return report("invalid");
    const row = rows.get(r.id);
    if (!row || r.scope !== x.scope || r.generation !== row.lease.generation) continue;
    if (r.kind === "revoke") row.revoke = true;
    else row.extension = Math.max(row.extension, r.newExpiresAtMs);
  }
  const plan = [...rows.keys()].sort().map((key) => {
    const { lease, revoke, extension } = rows.get(key);
    let action = "none";
    if (revoke) action = "suggest-revoke";
    else if (lease.expiresAtMs <= x.nowMs) action = "suggest-cleanup";
    else if (extension > lease.expiresAtMs) action = "suggest-renew";
    return { id: key, generation: lease.generation, action,
      newExpiresAtMs: action === "suggest-renew" ? extension : null };
  });
  return report("planned", plan);
}
