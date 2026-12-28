const fields = ["baseVersion", "targetVersion", "changedIds", "selectedIds"];
const result = (status, change, selectedIds = []) => ({ status, change, selectedIds });

function validShape(input) {
  if (!input || typeof input !== "object") return false;
  const proto = Object.getPrototypeOf(input);
  return (proto === null || proto === Object.prototype) &&
    Reflect.ownKeys(input).length === fields.length &&
    fields.every((key) => {
      const field = Object.getOwnPropertyDescriptor(input, key);
      return field?.enumerable && Object.hasOwn(field, "value");
    });
}

function versionTuple(version) {
  if (typeof version !== "string" || version.length > 20 || /[^0-9.]/.test(version)) return null;
  const parts = version.split(".");
  if (parts.length !== 3 || parts.some((part) => !/^(0|[1-9][0-9]{0,5})$/.test(part))) return null;
  return parts.map(Number);
}

function idSet(ids) {
  if (!Array.isArray(ids) || ids.length > 128 || Reflect.ownKeys(ids).length !== ids.length + 1) return null;
  const set = new Set();
  for (let i = 0; i < ids.length; i++) {
    const id = Object.getOwnPropertyDescriptor(ids, i)?.value;
    if (typeof id !== "string" || id.length > 64 || !/^[A-Za-z0-9]/.test(id) ||
        /[^A-Za-z0-9._-]/.test(id) || set.has(id)) return null;
    set.add(id);
  }
  return set;
}

function classify(base, target) {
  const firstDifference = base.findIndex((part, index) => part !== target[index]);
  if (firstDifference === -1) return "same";
  if (target[firstDifference] < base[firstDifference]) return "downgrade";
  return ["major", "minor", "patch"][firstDifference];
}

// Classifies a supplied manifest for review, not upstream API compatibility.
export function classifyUpstreamPlan(input) {
  if (!validShape(input)) return result("invalid-input", "unknown");
  const base = versionTuple(input.baseVersion);
  const target = versionTuple(input.targetVersion);
  const changed = idSet(input.changedIds);
  const selected = idSet(input.selectedIds);
  if (!base || !target || !changed || !selected) return result("invalid-input", "unknown");

  const change = classify(base, target);
  if ((change === "same" && changed.size > 0) || [...selected].some((id) => !changed.has(id))) {
    return result("inconsistent-plan", change);
  }
  if (change === "same") return result("no-change", change);
  const cautious = change === "major" || change === "downgrade" || base[0] === 0 || selected.size === 0;
  return result(cautious ? "manual-review" : "review-candidate", change, [...selected].sort());
}
