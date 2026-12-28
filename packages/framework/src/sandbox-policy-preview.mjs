// Compare synthetic declaration labels only. A match grants no access.
const placeholder = /^FIXTURE_[A-Z][A-Z0-9_]{0,39}$/;
const destination = /^fixture-[a-z][a-z0-9-]{0,39}$/;

function hold(reason) {
  return { mode: "advisory-only", status: "hold", reason };
}

function ownData(record, key) {
  const descriptor = Object.getOwnPropertyDescriptor(record, key);
  return descriptor?.enumerable ? descriptor.value : undefined;
}

function fields(record, first, second) {
  if (record === null || typeof record !== "object" || Array.isArray(record))
    return null;
  const proto = Object.getPrototypeOf(record);
  if (proto !== Object.prototype && proto !== null) return null;
  if (Reflect.ownKeys(record).length !== 2) return null;
  return [ownData(record, first), ownData(record, second)];
}

function validLabel(value, pattern) {
  return typeof value === "string" && pattern.test(value);
}

function declaredLabels(list, pattern) {
  if (!Array.isArray(list) || list.length > 32) return null;
  if (Reflect.ownKeys(list).length !== list.length + 1) return null;
  const result = new Set();
  for (let i = 0; i < list.length; i++) {
    const value = ownData(list, i);
    if (!validLabel(value, pattern) || result.has(value)) return null;
    result.add(value);
  }
  return result;
}

export function evaluateSandboxPolicyPreview(policy, request) {
  const lists = fields(policy, "placeholderNames", "destinationLabels");
  const labels = fields(request, "placeholderName", "destinationLabel");
  if (!lists || !labels) return hold("invalid-input");
  const names = declaredLabels(lists[0], placeholder);
  const destinations = declaredLabels(lists[1], destination);
  const [name, label] = labels;
  if (
    !names ||
    !destinations ||
    !validLabel(name, placeholder) ||
    !validLabel(label, destination)
  )
    return hold("invalid-input");

  if (!names.size || !destinations.size) return hold("not-configured");
  if (!names.has(name)) return hold("placeholder-not-registered");
  if (!destinations.has(label)) return hold("destination-not-listed");
  return {
    mode: "advisory-only",
    status: "policy-match",
    reason: "declared-match",
  };
}
