// Inspect synthetic metadata at the caller's stated instant. No identity or
// permission is issued, verified, extended or revoked by this classification.
const leaseKeys = ["scopeLabel", "issuedAtMs", "expiresAtMs", "revokedAtMs"];
const contextKeys = ["expectedScopeLabel", "asOfMs", "maxTtlMs"];

function values(record, keys) {
  if (record === null || typeof record !== "object") return null;
  const prototype = Object.getPrototypeOf(record);
  if (prototype !== Object.prototype && prototype !== null) return null;
  if (Reflect.ownKeys(record).length !== keys.length) return null;
  return keys.map((key) => {
    const field = Object.getOwnPropertyDescriptor(record, key);
    return field?.enumerable ? field.value : undefined;
  });
}

function validScope(value) {
  return (
    typeof value === "string" && /^fixture-[a-z][a-z0-9-]{0,39}$/.test(value)
  );
}

function milliseconds(value) {
  return Number.isSafeInteger(value) && value >= 0;
}

function report(state) {
  return { mode: "advisory-only", state };
}

export function inspectNodeLeaseMetadata(lease, context) {
  const metadata = values(lease, leaseKeys);
  const snapshot = values(context, contextKeys);
  if (!metadata || !snapshot) return report("invalid");
  const [scope, issued, expires, revoked] = metadata;
  const [expectedScope, asOf, maxTtl] = snapshot;

  if (
    !validScope(scope) ||
    !validScope(expectedScope) ||
    ![issued, expires, asOf, maxTtl].every(milliseconds) ||
    maxTtl === 0 ||
    issued >= expires ||
    expires - issued > maxTtl
  )
    return report("invalid");

  if (revoked !== null) {
    if (
      !milliseconds(revoked) ||
      revoked < issued ||
      revoked >= expires ||
      revoked > asOf
    )
      return report("invalid");
    return report("revoked");
  }
  if (scope !== expectedScope) return report("scope-mismatch");
  if (asOf < issued) return report("not-yet-started");
  if (asOf >= expires) return report("expired");
  return report("current-metadata");
}
