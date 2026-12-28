// Offline triage only: routes describe review candidates; no tasks are created.
const inputFields = ["size", "confidence", "decomposition", "spec"];
const specFields = ["goal", "scope", "acceptance", "risks"];

function readRecord(value, allowedFields) {
  if (value === null || typeof value !== "object") return null;
  const proto = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) return null;

  const record = Object.create(null);
  for (const key of Reflect.ownKeys(value)) {
    if (!allowedFields.includes(key)) return null;
    const field = Object.getOwnPropertyDescriptor(value, key);
    if (!field?.enumerable || !Object.hasOwn(field, "value")) return null;
    record[key] = field.value;
  }
  return record;
}

function advise(route, reason, missingFields = []) {
  return { mode: "advisory-only", route, reason, missingFields };
}

export function evaluateRequirementSpec(input) {
  const item = readRecord(input, inputFields);
  if (
    !item ||
    !["small", "medium", "large", "unknown"].includes(item.size) ||
    !["adequate", "low", "unknown"].includes(item.confidence) ||
    !["ready", "failed"].includes(item.decomposition)
  )
    return advise("draft", "invalid-input");

  const spec = Object.hasOwn(item, "spec")
    ? readRecord(item.spec, specFields)
    : Object.create(null);
  if (!spec || Object.values(spec).some((text) => typeof text !== "string"))
    return advise("draft", "invalid-input");

  if (item.decomposition === "failed")
    return advise("draft", "decomposition-failed");
  if (item.confidence !== "adequate")
    return advise("draft", "confidence-insufficient");
  if (item.size === "unknown") return advise("draft", "size-unknown");
  if (item.size === "small")
    return advise("task-candidate", "small-task-candidate");

  const missing = specFields.filter((key) => !spec[key]?.trim());
  return missing.length
    ? advise("draft", "spec-incomplete", missing)
    : advise("spec-review", "spec-ready");
}
