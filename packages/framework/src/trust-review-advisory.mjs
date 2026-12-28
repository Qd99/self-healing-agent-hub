// Offline triage of synthetic labels. No result is an approval or a grant.
function advisory(risk, route, reason) {
  return { mode: "advisory-only", risk, route, reason };
}

function hold() {
  return advisory("unknown", "hold", "invalid-input");
}

export function classifyTrustReview(snapshot) {
  if (snapshot === null || typeof snapshot !== "object") return hold();
  const prototype = Object.getPrototypeOf(snapshot);
  if (prototype !== Object.prototype && prototype !== null) return hold();
  if (Reflect.ownKeys(snapshot).length !== 2) return hold();

  // Consume only the two named data fields; never invoke accessor properties.
  const change = Object.getOwnPropertyDescriptor(snapshot, "changeClass");
  const stage = Object.getOwnPropertyDescriptor(snapshot, "evidenceStage");
  if (!change?.enumerable || !stage?.enumerable) return hold();
  if (
    !["unreviewed", "single-review", "independent-reviews"].includes(stage.value)
  ) {
    return hold();
  }

  switch (change.value) {
    case "read-only":
      return stage.value === "independent-reviews"
        ? advisory("low", "eligible-for-review", "low-reviewed")
        : advisory("low", "manual-review", "additional-review-needed");
    case "draft-change":
      return advisory("medium", "manual-review", "change-review-needed");
    case "sensitive-change":
      return advisory("high", "manual-review", "sensitive-review-needed");
    default:
      return hold();
  }
}
