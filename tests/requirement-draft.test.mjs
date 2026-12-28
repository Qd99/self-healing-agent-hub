import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { createIssueDraftStore } from "../apps/healing-hub/src/issue-draft-store.mjs";
import { createIssuePublisher } from "../apps/healing-hub/src/issue-publisher.mjs";

const templateUrl = new URL("../configs/hub-requirement-draft.proposed.json", import.meta.url);
const cli = fileURLToPath(new URL("../scripts/check-requirement-draft.mjs", import.meta.url));
const getInspector = async () => (await import("../packages/contract/src/requirement-draft.mjs")).inspectRequirementDraft;
const metadata = { schemaVersion: 1, kind: "hub-requirement-draft", status: "proposed" };
const textFields = ["goal", "phase", "riskDescription"];
const fields = ["goal", "scope", "nonGoals", "acceptanceCriteria", "evaluationMetrics", "phase", "riskDescription"];
const empty = { ...metadata, goal: "", scope: [], nonGoals: [], acceptanceCriteria: [], evaluationMetrics: [], phase: "", riskDescription: "" };
const complete = () => ({ ...metadata,
  goal: "  Fixture objective ALPHA  ",
  scope: ["Local documentation"],
  nonGoals: ["No remote mutation"],
  acceptanceCriteria: ["One reproducible local observation"],
  evaluationMetrics: ["Record the check result"],
  phase: "Candidate requirement stage", riskDescription: "Human-described uncertainty",
});
const report = (status, states = {}) => ({
  scope: "provided-requirement-draft", status,
  fields: status === "unstructured" ? [] : fields.map((field) => ({ field, state: states[field] ?? "present" })),
  authorizes: false,
});
const missingAll = Object.fromEntries(fields.map((field) => [field, "missing"]));
function freeze(value) {
  if (value && typeof value === "object") {
    Object.values(value).forEach(freeze);
    Object.freeze(value);
  }
  return value;
}

test("existing free-text Issue draft stays intact and an unconfigured publisher cannot send it", async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "hub-req-control-"));
  const store = createIssueDraftStore({ dataDir });
  const project = { id: "qa", repo: "qa/requirements" };
  const body = "## Legacy requirement\n\nOrdinary free text.  \n";
  try {
    const saved = await store.save(project, { number: 39, expectedVersion: 0, baseHash: "a".repeat(64), baseUpdatedAt: "2026-12-01T00:00:00.000Z", body }, "operator");
    assert.equal(saved.draft.body, body);
    const restored = await store.read(project, 39);
    assert.equal(restored.draft.body, body);
    let calls = 0;
    const publisher = createIssuePublisher({ env: {}, drafts: store, workbench: {}, fetchImpl() { calls++; assert.fail("unexpected external write"); } });
    assert.equal(publisher.available(), false);
    await assert.rejects(publisher.publish(project, {}, { number: 39, draftVersion: saved.draft.version, confirm: true }), { code: "ISSUE_EDIT_DISABLED" });
    assert.equal(calls, 0);
  } finally { await store.close(); await rm(dataDir, { recursive: true, force: true }); }
});

test("checked-in proposed requirement template is an empty structural sample, not a completed requirement", async () => {
  const sample = JSON.parse(await readFile(templateUrl, "utf8"));
  assert.deepEqual(sample, empty);
  const inspect = await getInspector();
  assert.deepEqual(inspect(sample), report("incomplete", missingAll));
});

test("all provided structural fields produce deterministic presence-only evidence without copying text or authorizing", async () => {
  const inspect = await getInspector();
  const input = complete(), before = structuredClone(input);
  const actual = inspect(freeze(input));
  assert.deepEqual(actual, report("fields-present"));
  assert.deepEqual(inspect(input), actual);
  assert.deepEqual(input, before);
  for (const value of [input.goal, input.scope[0], input.nonGoals[0], input.acceptanceCriteria[0], input.evaluationMetrics[0], input.phase, input.riskDescription]) assert.ok(!JSON.stringify(actual).includes(value));
});

for (const field of fields) {
  test(`required field ${field}: distinguish not supplied, empty, invalid type and present`, async () => {
    const inspect = await getInspector();
    const absent = complete();
    delete absent[field];
    assert.deepEqual(inspect(absent), report("incomplete", { [field]: "missing" }));
    const blanks = textFields.includes(field) ? ["", "  \t\n  "] : [[]];
    for (const value of blanks) assert.deepEqual(inspect({ ...complete(), [field]: value }), report("incomplete", { [field]: "missing" }));
    const invalid = textFields.includes(field) ? [null, false, 42, ["not text"], { text: "not text" }] : [null, false, 42, "not a list", { text: "not a list" }];
    for (const value of invalid) assert.deepEqual(inspect({ ...complete(), [field]: value }), report("incomplete", { [field]: "invalid" }));
    assert.deepEqual(inspect(complete()), report("fields-present"));
  });
}

test("list fields reject empty entries, nontext entries and sparse arrays without silently deleting them", async () => {
  const inspect = await getInspector();
  const gap = new Array(3); gap[0] = "first"; gap[2] = "third";
  for (const field of fields.filter((name) => !textFields.includes(name))) {
    for (const invalid of [[""], ["valid", "  "], ["valid", false], new Array(1), gap]) {
      const input = { ...complete(), [field]: invalid };
      assert.deepEqual(inspect(input), report("incomplete", { [field]: "invalid" }), field);
    }
  }
});

test("free text and old Issue drafts are unstructured even when their headings resemble required fields", async () => {
  const inspect = await getInspector();
  const markdown = "## Goal\nFixture\n## Scope\nLocal\n## Non-goals\nNo writes\n## Acceptance\nPass\n## Evaluation\nCount\n## Phase\nRequirement\n## Risk\nLow\n";
  const withoutMarker = complete(); delete withoutMarker.kind;
  for (const value of [markdown, { body: markdown, number: 39 }, withoutMarker, { kind: "another-draft", body: markdown }, null, []]) {
    assert.deepEqual(inspect(value), report("unstructured"));
  }
});

test("an explicit new requirement marker with wrong metadata or extraneous authority fields is rejected", async () => {
  const inspect = await getInspector();
  for (const invalid of [
    { ...complete(), schemaVersion: 2 },
    { ...complete(), schemaVersion: "1" },
    { ...complete(), status: "approved" },
    { ...complete(), authorizes: true },
    { ...complete(), approved: true },
    { ...complete(), body: "Do not replace structured fields" },
  ]) assert.throws(() => inspect(invalid), TypeError);
  const missingVersion = complete(); delete missingVersion.schemaVersion;
  const missingStatus = complete(); delete missingStatus.status;
  assert.throws(() => inspect(missingVersion), TypeError);
  assert.throws(() => inspect(missingStatus), TypeError);
});

test("offline CLI: exact structured presence report and return codes, no caller-file modification or text echo", async (t) => {
  const inspect = await getInspector();
  const dir = await mkdtemp(join(tmpdir(), "hub-req-qa-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = join(dir, "requirement.json");
  const invoke = (...args) => spawnSync(process.execPath, [cli, ...args], { cwd: dir, encoding: "utf8", env: { HOME: dir, LANG: "C", CI: "true" } });
  for (const [input, rc] of [
    [complete(), 0], [empty, 1], [{ ...complete(), acceptanceCriteria: [] }, 1], [{ ...complete(), evaluationMetrics: [false] }, 1], ["Legacy free text fixture", 1], [{ body: "Legacy body fixture" }, 1],
  ]) {
    const bytes = JSON.stringify(input);
    await writeFile(file, bytes);
    const result = invoke("--input", file);
    assert.equal(result.status, rc, result.stderr);
    assert.equal(result.stderr, "");
    assert.deepEqual(JSON.parse(result.stdout), inspect(input));
    assert.equal(await readFile(file, "utf8"), bytes);
    assert.deepEqual(await readdir(dir), ["requirement.json"]);
  }
  assert.equal(invoke().status, 2);
  assert.equal(invoke("--input", join(dir, "missing.json")).status, 2);
  for (const bytes of ["{ malformed JSON fixture text", JSON.stringify({ ...complete(), status: "approved", body: "Do not echo fixture content" })]) {
    await writeFile(file, bytes);
    const result = invoke("--input", file);
    assert.equal(result.status, 2);
    assert.equal(result.stdout, "");
    assert.doesNotMatch(result.stderr, /malformed JSON fixture text|Do not echo fixture content|Fixture objective ALPHA/);
    assert.equal(await readFile(file, "utf8"), bytes);
  }
});


for (const [name, contents, rc, bom] of [
  ["valid Chinese text", Buffer.from("中文需求目标"), 0, false],
  ["valid encoded replacement character", Buffer.from("\uFFFD"), 0, false],
  ["invalid single UTF-8 byte", Buffer.from([0xff]), 2, false],
  ["truncated multibyte UTF-8 character", Buffer.from([0xe4, 0xb8]), 2, false],
  ["existing leading BOM rejection", Buffer.from("ordinary goal"), 2, true],
]) {
  test(`offline requirement CLI encoding: ${name}`, async (t) => {
    const dir = await mkdtemp(join(tmpdir(), "hub-req-encoding-"));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const file = join(dir, "requirement.json");
    const marker = Buffer.from("FIXTURE_ENCODING_MARKER");
    const original = Buffer.from(JSON.stringify({ ...complete(), goal: marker.toString("utf8") }));
    const offset = original.indexOf(marker);
    assert.ok(offset >= 0);
    const jsonBytes = Buffer.concat([original.subarray(0, offset), contents, original.subarray(offset + marker.length)]);
    const bytes = bom ? Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), jsonBytes]) : jsonBytes;
    await writeFile(file, bytes);
    const result = spawnSync(process.execPath, [cli, "--input", file], { cwd: dir, encoding: "utf8", env: { HOME: dir, LANG: "C", CI: "true" } });
    assert.deepEqual(await readFile(file), bytes);
    assert.deepEqual(await readdir(dir), ["requirement.json"]);
    assert.equal(result.status, rc, result.stderr);
    if (rc === 0) {
      assert.equal(result.stderr, "");
      assert.deepEqual(JSON.parse(result.stdout), report("fields-present"));
    } else {
      assert.equal(result.stdout, "");
      assert.match(result.stderr, /输入无效或无法读取/);
      assert.doesNotMatch(result.stderr, /FIXTURE_ENCODING_MARKER|ordinary goal|Local documentation|Human-described uncertainty|\uFFFD/);
    }
  });
}
