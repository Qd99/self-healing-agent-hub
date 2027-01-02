const advice = (status, missingScopes = [], excessScopes = []) => ({
  mode: "advisory-only", status, missingScopes, excessScopes,
});

function exactRecord(value, keys) {
  if (!value || typeof value !== "object") return false;
  const proto = Object.getPrototypeOf(value);
  return (proto === null || proto === Object.prototype) &&
    Reflect.ownKeys(value).length === keys.length && keys.every((key) => {
      const field = Object.getOwnPropertyDescriptor(value, key);
      return field?.enumerable && Object.hasOwn(field, "value");
    });
}

function dataList(value, max) {
  if (!Array.isArray(value) || value.length > max || Reflect.ownKeys(value).length !== value.length + 1) return false;
  for (let i = 0; i < value.length; i++) {
    const element = Object.getOwnPropertyDescriptor(value, i);
    if (!element?.enumerable || !Object.hasOwn(element, "value")) return false;
  }
  return true;
}

const validKind = (kind) => kind === "fixture-user" || kind === "fixture-app";
const fixtureLabel = (s) => typeof s === "string" && s.length <= 48 &&
  /^fixture-[a-z]/.test(s) && !/[^a-z0-9-]/.test(s);
const labelSet = (list) => dataList(list, 32) && list.every(fixtureLabel) &&
  new Set(list).size === list.length;

function indexBindings(bindings) {
  if (!dataList(bindings, 64)) return null;
  const byKind = new Map([["fixture-user", new Map()], ["fixture-app", new Map()]]);
  for (const item of bindings) {
    if (!exactRecord(item, ["subjectKind", "label", "scope"]) ||
        !validKind(item.subjectKind) || !fixtureLabel(item.label) || !fixtureLabel(item.scope)) return null;
    const index = byKind.get(item.subjectKind);
    if (index.has(item.label)) return null;
    index.set(item.label, item.scope);
  }
  return byKind;
}

// Compares synthetic declarations; cannot authenticate a subject or authorize an operation.
export function inspectIdentityScopeMap(input) {
  if (!exactRecord(input, ["subjectKind", "bindings", "declaredLabels", "requiredScopes"]) ||
      !validKind(input.subjectKind) || !labelSet(input.declaredLabels) ||
      !labelSet(input.requiredScopes)) return advice("invalid-input");
  const byKind = indexBindings(input.bindings);
  if (!byKind) return advice("invalid-input");

  const mapped = new Set();
  const index = byKind.get(input.subjectKind);
  for (const label of input.declaredLabels) {
    if (!index.has(label)) return advice("unknown-mapping");
    mapped.add(index.get(label));
  }
  const required = new Set(input.requiredScopes);
  const missing = [...required].filter((scope) => !mapped.has(scope)).sort();
  const excess = [...mapped].filter((scope) => !required.has(scope)).sort();
  return advice(missing.length || excess.length ? "mismatch" : "exact-declaration", missing, excess);
}
