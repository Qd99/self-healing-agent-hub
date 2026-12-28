/** Report field presence only; never infer an approved requirement from text. */
const fields = [
  ["goal", "text"],
  ["scope", "list"],
  ["nonGoals", "list"],
  ["acceptanceCriteria", "list"],
  ["evaluationMetrics", "list"],
  ["phase", "text"],
  ["riskDescription", "text"],
];
const allowedKeys = new Set(["schemaVersion", "kind", "status", ...fields.map(([field]) => field)]);
const record = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
const nonblank = (value) => typeof value === "string" && value.trim().length > 0;

function stateOf(input, field, type) {
  if (!Object.hasOwn(input, field)) return "missing";
  const value = input[field];
  if (type === "text") {
    if (typeof value !== "string") return "invalid";
    return nonblank(value) ? "present" : "missing";
  }
  if (!Array.isArray(value)) return "invalid";
  if (value.length === 0) return "missing";
  return [...value].every(nonblank) ? "present" : "invalid";
}

export function inspectRequirementDraft(input) {
  const report = { scope: "provided-requirement-draft", authorizes: false };
  if (!record(input) || !Object.hasOwn(input, "kind") || input.kind !== "hub-requirement-draft")
    return { ...report, status: "unstructured", fields: [] };

  if (
    !Object.hasOwn(input, "schemaVersion") || input.schemaVersion !== 1 ||
    !Object.hasOwn(input, "status") || input.status !== "proposed" ||
    Object.keys(input).some((key) => !allowedKeys.has(key))
  ) throw new TypeError("Invalid proposed requirement draft");

  const observed = fields.map(([field, type]) => ({ field, state: stateOf(input, field, type) }));
  return {
    ...report,
    status: observed.every(({ state }) => state === "present") ? "fields-present" : "incomplete",
    fields: observed,
  };
}
