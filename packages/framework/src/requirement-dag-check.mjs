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
const report = (verdict, order = []) => ({ mode: "advisory-only", verdict, order });

// Validate the whole declared graph before returning any order. Sorting the
// bounded set once gives a stable ASCII tie-break independent of input order.
export function checkRequirementDag(input) {
  const envelope = record(input, ["tasks"]);
  const tasks = envelope && list(envelope.tasks, 128);
  if (!tasks) return report("invalid");
  const graph = new Map();
  for (const raw of tasks) {
    const row = record(raw, ["id", "dependsOn"]);
    const dependencies = row && list(row.dependsOn, 128);
    if (!dependencies || !id(row.id) || graph.has(row.id) || !dependencies.every(id) ||
        new Set(dependencies).size !== dependencies.length) return report("invalid");
    graph.set(row.id, { dependencies, successors: [], remaining: dependencies.length });
  }
  for (const [key, node] of graph) {
    for (const predecessor of node.dependencies) {
      const source = graph.get(predecessor);
      if (!source) return report("missing-dependency");
      source.successors.push(key);
    }
  }
  const ids = [...graph.keys()].sort(), order = [];
  while (order.length < ids.length) {
    const next = ids.find((key) => graph.get(key).remaining === 0);
    if (next === undefined) return report("cycle");
    const node = graph.get(next);
    node.remaining = -1;
    order.push(next);
    for (const key of node.successors) graph.get(key).remaining--;
  }
  return report("valid", order);
}
