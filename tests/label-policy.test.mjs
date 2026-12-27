import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { renderReviewEvidence } from "../apps/console/public/v20/domains/analysis/review-evidence.js";

const manifestUrl = new URL("../configs/hub-label-policy.proposed.json", import.meta.url);
const cli = fileURLToPath(new URL("../scripts/check-label-policy.mjs", import.meta.url));
const equivalents = {
  "module:jenkins": "module/jenkins",
  "priority:P0": "priority/P0",
  "risk:high": "risk/high",
  "source:research": "source/research",
};
const ambiguous = ["type:architecture", "status:proposed", "review:passed", "agent:auto-dev"];
const getCatalog = async () => JSON.parse(await readFile(manifestUrl, "utf8"));
const getInspector = async () => (await import("../packages/contract/src/label-policy.mjs")).inspectIssueLabels;
async function fixture() {
  return { catalog: await getCatalog(), inspect: await getInspector() };
}
const observed = (report, label) => report.observations.find((row) => row.label === label);
const exclusive = (report, dimension) => report.exclusive.find((row) => row.dimension === dimension);
function assertNotAuthority(report) {
  assert.equal(report.scope, "provided-issue-labels");
  assert.equal(report.authorizes, false);
  assert.deepEqual(Object.keys(report).sort(), ["authorizes", "coverage", "exclusive", "observations", "scope", "status"]);
}
function freeze(value) {
  if (value && typeof value === "object") {
    Object.values(value).forEach(freeze);
    Object.freeze(value);
  }
  return value;
}

test("existing review UI treats observed labels as non-authoritative independently of proposed policy", () => {
  const item = { number: 44, kind: "issue", state: "open", contractHash: "a".repeat(64), baselineSha: "b".repeat(40), bodyTruncated: false, bodyRedacted: false, labels: ["review/已通过", "agent/auto-dev"] };
  const project = { id: "fixture", repo: "fixture/repository" };
  const markup = renderReviewEvidence({ detail: { state: "ready", value: { source: "github", item, sync: { sourceInstanceId: `github:${project.repo}` } } } }, { mode: "issues", number: 44 }, project, () => "#requirements", true);
  assert.match(markup, /GitHub 标签（仅观察，不具授权效力）：review\/已通过、agent\/auto-dev/);
  assert.match(markup, /不证明独立评审，不代表需求通过或登记、开发、发布授权/);
});

test("proposed catalog records the evidenced slash values and only explicit equivalent aliases", async () => {
  const catalog = await getCatalog();
  assert.equal(catalog.status, "proposed");
  assert.equal(catalog.schemaVersion, 1);
  assert.equal(catalog.separator, "/");
  assert.deepEqual(catalog.aliases, equivalents);
  for (const name of ambiguous) assert.ok(catalog.ambiguous.includes(name), name);
  for (const name of [...Object.values(equivalents), "type/requirement", "priority/P1", "status/待评审", "status/待开发", "review/未评审"]) {
    const [dimension, value] = name.split("/");
    assert.ok(catalog.dimensions[dimension].values.includes(value), name);
  }
  assert.deepEqual(Object.entries(catalog.dimensions).filter(([, d]) => d.exclusive).map(([name]) => name).sort(), ["priority", "status"]);
});

test("known names, exact equivalent aliases and unmanaged labels are preserved in deterministic read-only output", async () => {
  const { catalog, inspect } = await fixture();
  const labels = ["custom note", ...Object.keys(equivalents), ...Object.values(equivalents), "team:qa"];
  const input = { labels, complete: true };
  const before = structuredClone({ catalog, input });
  const report = inspect(freeze(catalog), freeze(input));
  assertNotAuthority(report);
  assert.equal(report.coverage, "caller-declared-complete");
  assert.equal(report.status, "no-conflict-observed");
  assert.deepEqual(report.observations.map((r) => r.label), labels);
  for (const [label, canonical] of Object.entries(equivalents)) {
    const dimension = canonical.split("/")[0];
    assert.deepEqual(observed(report, label), { label, classification: "equivalent-alias", dimension, canonical });
    assert.deepEqual(observed(report, canonical), { label: canonical, classification: "known", dimension, canonical });
  }
  for (const label of ["custom note", "team:qa"]) assert.deepEqual(observed(report, label), { label, classification: "unmanaged", dimension: null, canonical: null });
  assert.deepEqual(exclusive(report, "priority"), { dimension: "priority", canonicalValues: ["priority/P0"], unresolvedLabels: [], status: "no-conflict-observed" });
  assert.deepEqual({ catalog, input }, before);
  assert.deepEqual(inspect(catalog, input), report);
});

test("historically ambiguous or unlisted spellings never infer a canonical match or authorization", async () => {
  const { catalog, inspect } = await fixture();
  const labels = [...ambiguous, "priority:P1", "priority/P99", "module:other", "status/待评审", "review/未评审"];
  const report = inspect(catalog, { labels, complete: true });
  assertNotAuthority(report);
  assert.equal(report.status, "indeterminate");
  for (const label of ambiguous) {
    assert.equal(observed(report, label).classification, "ambiguous", label);
    assert.equal(observed(report, label).canonical, null, label);
  }
  for (const label of ["priority:P1", "priority/P99", "module:other"]) {
    assert.equal(observed(report, label).classification, "unknown", label);
    assert.equal(observed(report, label).canonical, null, label);
  }
  assert.equal(observed(report, "status/待评审").classification, "known");
  assert.deepEqual(exclusive(report, "priority"), { dimension: "priority", canonicalValues: [], unresolvedLabels: ["priority/P99", "priority:P1"], status: "indeterminate" });
  assert.deepEqual(exclusive(report, "status"), { dimension: "status", canonicalValues: ["status/待评审"], unresolvedLabels: ["status:proposed"], status: "indeterminate" });
  assert.equal(inspect(catalog, { labels: ["type:architecture"], complete: true }).status, "indeterminate", "ambiguity outside exclusive dimensions still needs review");
});

for (const complete of [true, false]) {
  test(`priority and status conflict cannot be hidden by aliases, unknown labels or complete=${complete}`, async () => {
    const { catalog, inspect } = await fixture();
    const labels = ["priority:P0", "priority/P0", "priority/P1", "status/待评审", "status/待开发", "status:proposed", "untouched custom"];
    const report = inspect(catalog, { labels, complete });
    assertNotAuthority(report);
    assert.equal(report.status, "conflict");
    assert.deepEqual(report.exclusive.map((d) => d.dimension), ["priority", "status"]);
    assert.deepEqual(exclusive(report, "priority"), { dimension: "priority", canonicalValues: ["priority/P0", "priority/P1"], unresolvedLabels: [], status: "conflict" });
    const status = exclusive(report, "status");
    assert.deepEqual(new Set(status.canonicalValues), new Set(["status/待评审", "status/待开发"]));
    assert.deepEqual(status.unresolvedLabels, ["status:proposed"]);
    assert.equal(status.status, "conflict");
    assert.deepEqual(report.observations.map((x) => x.label), labels);
  });
}

test("empty complete caller snapshot is distinct from missing completeness or partial evidence", async () => {
  const { catalog, inspect } = await fixture();
  const complete = inspect(catalog, { labels: [], complete: true });
  assertNotAuthority(complete);
  assert.equal(complete.coverage, "caller-declared-complete");
  assert.equal(complete.status, "no-conflict-observed");
  for (const input of [{ labels: [] }, { labels: [], complete: false }, { labels: ["priority/P0"], complete: false }]) {
    const report = inspect(catalog, input);
    assertNotAuthority(report);
    assert.equal(report.coverage, "partial");
    assert.equal(report.status, "indeterminate");
    assert.ok(report.exclusive.every((d) => d.status === "indeterminate"));
  }
});

test("malformed input and contradictory catalog definitions are rejected rather than repaired", async () => {
  const { catalog, inspect } = await fixture();
  const input = { labels: ["priority/P0"], complete: true };
  for (const bad of [null, {}, { labels: null }, { labels: [null] }, { labels: [""] }, { labels: [], complete: "true" }]) assert.throws(() => inspect(catalog, bad), TypeError);
  const cases = [
    (c) => { c.schemaVersion = 2; },
    (c) => { c.status = "approved"; },
    (c) => { c.separator = ":"; },
    (c) => { c.dimensions.priority.values.push("P0"); },
    (c) => { c.dimensions.priority.values.push("invalid/value"); },
    (c) => { c.dimensions.status.exclusive = "true"; },
    (c) => { c.aliases["priority:P99"] = "priority/P99"; },
    (c) => { c.ambiguous.push("priority:P0"); },
  ];
  for (const mutate of cases) { const bad = structuredClone(catalog); mutate(bad); assert.throws(() => inspect(bad, input), TypeError); }
});

test("offline CLI emits the pure report and precise return codes without modifying supplied files", async (t) => {
  const { catalog, inspect } = await fixture();
  const dir = await mkdtemp(join(tmpdir(), "hub-label-qa-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = join(dir, "labels.json"), custom = join(dir, "manifest.json");
  const catBytes = JSON.stringify(catalog);
  await writeFile(custom, catBytes);
  const invoke = (...args) => spawnSync(process.execPath, [cli, ...args], { cwd: dir, encoding: "utf8", env: { HOME: dir, LANG: "C", CI: "true" } });
  for (const [input, code] of [
    [{ labels: ["priority:P0", "priority/P0", "status/待评审", "local-custom"], complete: true }, 0],
    [{ labels: ["priority/P0", "priority/P1"], complete: true }, 1],
    [{ labels: ["status:proposed"], complete: true }, 1],
    [{ labels: [] }, 1],
  ]) {
    const bytes = JSON.stringify(input);
    await writeFile(file, bytes);
    const first = invoke("--input", file), second = invoke("--input", file, "--manifest", custom);
    assert.equal(first.status, code, first.stderr);
    assert.equal(second.status, code, second.stderr);
    assert.deepEqual(JSON.parse(first.stdout), inspect(catalog, input));
    assert.equal(first.stdout, second.stdout);
    assert.equal(first.stderr, "");
    assert.equal(await readFile(file, "utf8"), bytes);
    assert.equal(await readFile(custom, "utf8"), catBytes);
    assert.deepEqual((await readdir(dir)).sort(), ["labels.json", "manifest.json"]);
  }
  for (const args of [[], ["--input", join(dir, "missing.json")], ["--input", file, "--manifest", join(dir, "missing.json")]]) assert.equal(invoke(...args).status, 2);
  await writeFile(file, "{not valid json");
  const invalid = invoke("--input", file);
  assert.equal(invalid.status, 2);
  assert.equal(invalid.stdout, "");
  assert.doesNotMatch(invalid.stderr, /not valid json/);
  await writeFile(file, JSON.stringify({ labels: [null], complete: true }));
  assert.equal(invoke("--input", file).status, 2);
  assert.equal(await readFile(custom, "utf8"), catBytes);
});


test("sparse label arrays are invalid instead of silently reporting an empty complete observation", async () => {
  const { catalog, inspect } = await fixture();
  const gap = new Array(3);
  gap[0] = "priority/P0";
  gap[2] = "priority/P1";
  for (const labels of [new Array(1), gap])
    assert.throws(() => inspect(catalog, { labels, complete: true }), TypeError);
  const empty = inspect(catalog, { labels: [], complete: true });
  assert.equal(empty.status, "no-conflict-observed");
  assert.deepEqual(empty.observations, []);
  assertNotAuthority(empty);
});


for (const [known, suspect] of [
  ["priority/P0", "Priority/P1"],
  ["priority/P0", " priority/P1"],
  ["priority/P0", "priority /P1"],
  ["status/待评审", "STATUS/待开发"],
  ["status/待评审", " status/待开发"],
  ["status/待评审", "status :待开发"],
]) {
  test(`near-managed label is unresolved, not silently unmanaged: ${JSON.stringify(suspect)}`, async () => {
    const { catalog, inspect } = await fixture();
    const dimension = known.split("/")[0];
    const labels = [known, suspect, "team:qa"];
    const input = { labels, complete: true };
    const before = structuredClone(input);
    const report = inspect(catalog, freeze(input));
    assertNotAuthority(report);
    assert.equal(report.coverage, "caller-declared-complete");
    assert.equal(report.status, "indeterminate");
    assert.deepEqual(observed(report, suspect), { label: suspect, classification: "unknown", dimension, canonical: null });
    assert.deepEqual(exclusive(report, dimension), { dimension, canonicalValues: [known], unresolvedLabels: [suspect], status: "indeterminate" });
    assert.deepEqual(report.observations.map((row) => row.label), labels);
    assert.deepEqual(input, before);
  });
}

test("ordinary unmanaged names remain untouched and known conflicts still take precedence", async () => {
  const { catalog, inspect } = await fixture();
  const labels = ["priority/P0", " Team:qa", "team /qa", "custom label"];
  const normal = inspect(catalog, { labels, complete: true });
  assertNotAuthority(normal);
  assert.equal(normal.status, "no-conflict-observed");
  for (const label of labels.slice(1)) assert.deepEqual(observed(normal, label), { label, classification: "unmanaged", dimension: null, canonical: null });
  const conflictLabels = [...labels, "priority/P1", "Priority/P1"];
  const conflict = inspect(catalog, { labels: conflictLabels, complete: true });
  assertNotAuthority(conflict);
  assert.equal(conflict.status, "conflict");
  assert.deepEqual(conflict.observations.map((row) => row.label), conflictLabels);
  assert.deepEqual(exclusive(conflict, "priority").canonicalValues, ["priority/P0", "priority/P1"]);
});

test("offline CLI returns RC1 for complete input containing a near-managed unknown label", async (t) => {
  const { catalog, inspect } = await fixture();
  const dir = await mkdtemp(join(tmpdir(), "hub-label-prefix-qa-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = join(dir, "labels.json");
  const input = { labels: ["priority/P0", " Priority /P1"], complete: true };
  const bytes = JSON.stringify(input);
  await writeFile(file, bytes);
  const result = spawnSync(process.execPath, [cli, "--input", file], { cwd: dir, encoding: "utf8", env: { HOME: dir, LANG: "C", CI: "true" } });
  assert.equal(result.status, 1, result.stderr);
  const report = JSON.parse(result.stdout);
  assert.deepEqual(report, inspect(catalog, input));
  assertNotAuthority(report);
  assert.equal(report.status, "indeterminate");
  assert.deepEqual(observed(report, input.labels[1]), { label: input.labels[1], classification: "unknown", dimension: "priority", canonical: null });
  assert.equal(await readFile(file, "utf8"), bytes);
  assert.deepEqual(await readdir(dir), ["labels.json"]);
});
