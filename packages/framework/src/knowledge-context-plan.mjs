const emptyPlan = (status) => ({ status, selectedIds: [], omittedIds: [], usedBytes: 0 });

function exactRecord(value, keys) {
  if (!value || typeof value !== "object") return false;
  const proto = Object.getPrototypeOf(value);
  return (proto === Object.prototype || proto === null) &&
    Reflect.ownKeys(value).length === keys.length &&
    keys.every((key) => {
      const descriptor = Object.getOwnPropertyDescriptor(value, key);
      return descriptor?.enumerable && Object.hasOwn(descriptor, "value");
    });
}

function validLabel(value) {
  return typeof value === "string" && value.length >= 1 && value.length <= 64 &&
    /^[A-Za-z0-9]/.test(value) && !/[^A-Za-z0-9._-]/.test(value);
}

function indexEntries(list, field, validNumber) {
  if (!Array.isArray(list) || list.length > 128 ||
      Reflect.ownKeys(list).length !== list.length + 1) return null;
  const byId = new Map();
  for (let i = 0; i < list.length; i++) {
    const slot = Object.getOwnPropertyDescriptor(list, i);
    const item = slot?.value;
    if (!exactRecord(item, ["id", "revision", field]) ||
        !validLabel(item.id) || !validLabel(item.revision) ||
        !validNumber(item[field]) || byId.has(item.id)) return null;
    byId.set(item.id, item);
  }
  return byId;
}

// Plans whole declared references only; neither fetches content nor injects it.
export function planKnowledgeContext(input) {
  if (!exactRecord(input, ["budgetBytes", "catalog", "requests"]) ||
      !Number.isSafeInteger(input.budgetBytes) || input.budgetBytes < 0) return emptyPlan("invalid-input");

  const catalog = indexEntries(input.catalog, "bytes", (n) => Number.isSafeInteger(n) && n > 0);
  const requests = indexEntries(input.requests, "priority", (n) => Number.isInteger(n) && n >= 0 && n <= 9);
  if (!catalog || !requests) return emptyPlan("invalid-input");

  const ranked = [...requests.values()];
  if (ranked.some(({ id, revision }) => catalog.get(id)?.revision !== revision)) return emptyPlan("broken-reference");
  ranked.sort((a, b) => b.priority - a.priority || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));

  const plan = emptyPlan("planned");
  for (const { id } of ranked) {
    const { bytes } = catalog.get(id);
    if (bytes <= input.budgetBytes - plan.usedBytes) {
      plan.selectedIds.push(id);
      plan.usedBytes += bytes;
    } else {
      plan.omittedIds.push(id);
    }
  }
  return plan;
}
