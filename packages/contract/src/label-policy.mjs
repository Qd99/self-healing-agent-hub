/** Inspect a supplied label list against a proposed catalog, not a permission gate. */
const exclusiveDimensions = ["priority", "status"];
const record = (value) =>
  value !== null && typeof value === "object" && !Array.isArray(value);
const labelText = (value) => typeof value === "string" && value.trim().length > 0;
const atom = (value) =>
  labelText(value) && value === value.trim() && !/[/:]/.test(value);
const requireValid = (condition) => {
  if (!condition) throw new TypeError("Invalid proposed label policy or label list");
};
const sortedDistinct = (items) => [...new Set(items)].sort();

function readCatalog(manifest) {
  requireValid(
    record(manifest) && manifest.schemaVersion === 1 &&
    manifest.status === "proposed" && manifest.separator === "/" &&
    record(manifest.dimensions) && record(manifest.aliases) &&
    Array.isArray(manifest.ambiguous),
  );
  const dimensions = new Set();
  const canonical = new Map();
  for (const [dimension, definition] of Object.entries(manifest.dimensions)) {
    requireValid(
      /^[a-z][a-z0-9-]*$/.test(dimension) && record(definition) &&
      definition.exclusive === exclusiveDimensions.includes(dimension) &&
      Array.isArray(definition.values) && definition.values.length > 0,
    );
    dimensions.add(dimension);
    for (const value of definition.values) {
      requireValid(atom(value));
      const name = dimension + "/" + value;
      requireValid(!canonical.has(name));
      canonical.set(name, dimension);
    }
  }
  requireValid(exclusiveDimensions.every((dimension) => dimensions.has(dimension)));

  const dimensionOf = (label) => {
    const dimension = /^([^/:]+)[/:]/.exec(label)?.[1].trim().toLowerCase();
    return dimensions.has(dimension) ? dimension : null;
  };
  const aliases = new Map();
  for (const [label, target] of Object.entries(manifest.aliases)) {
    // Only explicitly recorded, same-value separator variants are equivalent.
    requireValid(
      typeof target === "string" && canonical.has(target) &&
      label === target.replace("/", ":"),
    );
    aliases.set(label, target);
  }
  const ambiguous = new Set();
  for (const label of manifest.ambiguous) {
    requireValid(
      labelText(label) && dimensionOf(label) !== null &&
      !canonical.has(label) && !aliases.has(label) && !ambiguous.has(label),
    );
    ambiguous.add(label);
  }
  return { canonical, aliases, ambiguous, dimensionOf };
}

export function inspectIssueLabels(manifest, input) {
  const { canonical, aliases, ambiguous, dimensionOf } = readCatalog(manifest);
  requireValid(
    record(input) && Array.isArray(input.labels) &&
    (input.complete === undefined || typeof input.complete === "boolean"),
  );
  const labels = [...input.labels];
  requireValid(labels.every(labelText));
  const complete = input.complete === true;
  const observations = labels.map((label) => {
    const dimension = dimensionOf(label);
    if (canonical.has(label))
      return { label, classification: "known", dimension, canonical: label };
    if (aliases.has(label))
      return { label, classification: "equivalent-alias", dimension, canonical: aliases.get(label) };
    return {
      label,
      classification: ambiguous.has(label) ? "ambiguous" : dimension ? "unknown" : "unmanaged",
      dimension,
      canonical: null,
    };
  });
  const exclusive = exclusiveDimensions.map((dimension) => {
    const rows = observations.filter((row) => row.dimension === dimension);
    const canonicalValues = sortedDistinct(rows.filter((row) => row.canonical !== null).map((row) => row.canonical));
    const unresolvedLabels = sortedDistinct(rows.filter((row) => row.canonical === null).map((row) => row.label));
    return {
      dimension,
      canonicalValues,
      unresolvedLabels,
      status: canonicalValues.length > 1 ? "conflict"
        : !complete || unresolvedLabels.length ? "indeterminate" : "no-conflict-observed",
    };
  });
  const unresolved = observations.some((row) => row.classification === "unknown" || row.classification === "ambiguous");
  return {
    scope: "provided-issue-labels",
    coverage: complete ? "caller-declared-complete" : "partial",
    observations,
    exclusive,
    status: exclusive.some((dimension) => dimension.status === "conflict") ? "conflict"
      : !complete || unresolved ? "indeterminate" : "no-conflict-observed",
    authorizes: false,
  };
}
