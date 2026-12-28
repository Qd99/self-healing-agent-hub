// Evaluate a same-currency budget snapshot in integer millionths.
// This is an observation, not a reservation, charge, or execution permit.
function readMicros(snapshot, field) {
  const value = Object.getOwnPropertyDescriptor(snapshot, field)?.value;
  return Number.isSafeInteger(value) && value >= 0 ? value : null;
}

function assessment(decision, reason, remainingMicros) {
  return { decision, reason, remainingMicros };
}

export function evaluateCostBudget(snapshot) {
  if (!snapshot || typeof snapshot !== "object" || Array.isArray(snapshot)) {
    return assessment("invalid", "invalid-input", null);
  }
  const limit = readMicros(snapshot, "limitMicros");
  const spent = readMicros(snapshot, "spentMicros");
  const estimate = readMicros(snapshot, "estimatedMicros");
  if (limit === null || spent === null || estimate === null) {
    return assessment("invalid", "invalid-input", null);
  }
  if (spent > limit) {
    return assessment("circuit-open", "already-over-limit", 0);
  }

  // Compare against the balance rather than adding two possibly large integers.
  const remainingMicros = Math.max(0, limit - spent);
  if (estimate > remainingMicros) {
    return assessment(
      "circuit-open",
      "estimate-exceeds-remaining",
      remainingMicros,
    );
  }
  return assessment("within-budget", "within-limit", remainingMicros);
}
