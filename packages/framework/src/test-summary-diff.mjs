// Compare declared metadata, not test source or executions. A clean comparison
// only says that the supported transformations revealed no regression.
const blocking = new Set([
  "case-removed",
  "assertion-removed",
  "skip-introduced",
  "only-introduced",
  "assertion-weakened",
]);

function record(input, keys) {
  if (input === null || typeof input !== "object" || Array.isArray(input))
    return null;
  const proto = Object.getPrototypeOf(input);
  if (proto !== Object.prototype && proto !== null) return null;
  const out = Object.create(null);
  for (const key of Reflect.ownKeys(input)) {
    if (!keys.includes(key)) return null;
    const d = Object.getOwnPropertyDescriptor(input, key);
    if (!d?.enumerable || !Object.hasOwn(d, "value")) return null;
    out[key] = d.value;
  }
  return out;
}

function list(input, max, parse) {
  if (!Array.isArray(input) || input.length > max) return null;
  if (Reflect.ownKeys(input).length !== input.length + 1) return null;
  const out = [];
  for (let i = 0; i < input.length; i++) {
    const field = Object.getOwnPropertyDescriptor(input, i);
    if (!field?.enumerable || !Object.hasOwn(field, "value")) return null;
    const item = parse(field.value);
    if (!item) return null;
    out.push(item);
  }
  return out;
}

function label(value, max) {
  return (
    typeof value === "string" &&
    value.length > 0 &&
    value.length <= max &&
    value === value.trim()
  );
}

function literal(value) {
  return (
    value === null ||
    typeof value === "boolean" ||
    Number.isFinite(value) ||
    (typeof value === "string" && value.length <= 256)
  );
}

function assertion(input) {
  const a = record(input, ["id", "subject", "operator", "expected"]);
  if (
    !a ||
    !label(a.id, 64) ||
    !label(a.subject, 128) ||
    !label(a.operator, 32)
  )
    return null;
  const hasExpected = Object.hasOwn(a, "expected");
  if (a.operator === "equals" && !hasExpected) return null;
  if (a.operator === "present" && hasExpected) return null;
  if (hasExpected && !literal(a.expected)) return null;
  return a;
}

function testCase(input) {
  const c = record(input, ["id", "mode", "assertions"]);
  if (!c || !label(c.id, 64) || !["run", "skip", "only"].includes(c.mode))
    return null;
  const assertions = list(c.assertions, 64, assertion);
  return assertions && { id: c.id, mode: c.mode, assertions };
}

function indexSide(input, side, note) {
  const summary = record(input, ["cases"]);
  const cases = summary && list(summary.cases, 128, testCase);
  if (!cases) {
    note("invalid-" + side);
    return null;
  }
  // Only diagnose duplicates if every record on this side was well-formed.
  const byCase = new Map();
  for (const c of cases) {
    if (byCase.has(c.id)) note("duplicate-case-id-" + side, c.id);
    const byAssertion = new Map();
    for (const a of c.assertions) {
      if (byAssertion.has(a.id))
        note("duplicate-assertion-id-" + side, c.id, a.id);
      byAssertion.set(a.id, a);
    }
    byCase.set(c.id, { mode: c.mode, assertions: byAssertion });
  }
  return byCase;
}

function known(operator) {
  return operator === "equals" || operator === "present";
}

function assertionChange(before, after) {
  if (!known(after.operator) || (before && !known(before.operator)))
    return "unknown-operator";
  if (!before) return null;
  if (before.subject !== after.subject) return "subject-changed";
  if (before.operator === "equals") {
    if (after.operator === "present") return "assertion-weakened";
    if (before.expected !== after.expected) return "expected-changed";
  }
  return null;
}

function compareCatalogs(before, after, note) {
  if (!before.size || !after.size) note("empty-catalog");

  for (const id of before.keys()) {
    if (!after.has(id)) note("case-removed", id);
  }
  for (const [id, next] of after) {
    const previous = before.get(id);
    if (next.mode !== "run" && next.mode !== previous?.mode)
      note(next.mode + "-introduced", id);
    if (next.mode !== "skip" && !next.assertions.size)
      note("empty-assertions", id);
    if (previous) {
      for (const aid of previous.assertions.keys()) {
        if (!next.assertions.has(aid)) note("assertion-removed", id, aid);
      }
    }
    for (const [aid, a] of next.assertions) {
      const reason = assertionChange(previous?.assertions.get(aid), a);
      if (reason) note(reason, id, aid);
    }
  }
}

function compareFinding(a, b) {
  for (const field of ["caseId", "assertionId", "reason"]) {
    const x = a[field] ?? "";
    const y = b[field] ?? "";
    if (x < y) return -1;
    if (x > y) return 1;
  }
  return 0;
}

export function compareTestSummaries(before, after) {
  const unique = new Map();
  function note(reason, caseId = null, assertionId = null) {
    unique.set(JSON.stringify([caseId, assertionId, reason]), {
      reason,
      caseId,
      assertionId,
    });
  }
  const oldCatalog = indexSide(before, "before", note);
  const newCatalog = indexSide(after, "after", note);
  if (!unique.size) compareCatalogs(oldCatalog, newCatalog, note);
  const findings = [...unique.values()].sort(compareFinding);
  let verdict = "no-regression-observed";
  if (findings.some(({ reason }) => blocking.has(reason))) verdict = "blocked";
  else if (findings.length) verdict = "needs-review";
  return { mode: "advisory-only", verdict, findings };
}
