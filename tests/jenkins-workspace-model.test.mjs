import assert from "node:assert/strict";
import test from "node:test";
import {
  buildStatus,
  chooseBuild,
  jenkinsAverages,
  jenkinsMatrix,
  visibleBuilds,
} from "../apps/console/public/jenkins-workspace-model.js";

const stage = (id, name, status = "SUCCESS", durationMs = 100) => ({
  id,
  name,
  status,
  durationMs,
});
const build = (number, stages, fields = {}) => ({
  number,
  timestampMs: number * 1000,
  building: false,
  result: "SUCCESS",
  durationMs: 500,
  stages,
  ...fields,
});
const a = build(42, [stage("5", "检出"), stage("7", "检查", "FAILED")], {
  result: "FAILURE",
});
const b = build(41, [stage("3", "检出"), stage("7", "测试", "IN_PROGRESS")], {
  building: true,
  result: null,
});

test("the recent window filters build number and observed status without interpreting SHA", () => {
  const items = [a, b];
  assert.deepEqual(visibleBuilds(items, { query: "#41", status: "running" }), [
    b,
  ]);
  assert.deepEqual(visibleBuilds(items, { query: "检出", status: "all" }), []);
  assert.deepEqual(visibleBuilds(items, { query: "", status: "FAILURE" }), [a]);
  assert.deepEqual(buildStatus(build(43, [], { result: "NOT_BUILT" })), {
    key: "NOT_BUILT",
    label: "未构建",
    tone: "neutral",
    icon: "Minus",
  });
});

test("stage selection prefers active or failed evidence, preserves a pinned build and does not reuse a replaced timestamp", () => {
  const selection = { buildNumber: 41, timestampMs: 41000, stageId: "3" };
  assert.deepEqual(chooseBuild([a, b]), {
    buildNumber: 42,
    timestampMs: 42000,
    stageId: "7",
  });
  assert.deepEqual(chooseBuild([b]), {
    buildNumber: 41,
    timestampMs: 41000,
    stageId: "7",
  });
  assert.deepEqual(chooseBuild([a, b], selection), selection);
  assert.deepEqual(chooseBuild([a, { ...b, timestampMs: 50000 }], selection), {
    buildNumber: 42,
    timestampMs: 42000,
    stageId: "7",
  });
});

test("the matrix leaves missing values empty and keeps ambiguous stage names separate by build", () => {
  const c = build(40, [stage("1", "检查"), stage("2", "检查")]);
  const { columns, rows } = jenkinsMatrix([a, b, c]);
  assert.equal(
    rows[0].cells[columns.findIndex((x) => x.label === "检出")].id,
    "5",
  );
  assert.equal(
    rows[1].cells[columns.findIndex((x) => x.label === "检出")].id,
    "3",
  );
  assert.equal(
    rows[0].cells[columns.findIndex((x) => x.label === "测试")],
    null,
  );
  const ambiguous = columns.flatMap((x, i) =>
    x.label.startsWith("检查") ? [i] : [],
  );
  assert.equal(ambiguous.length, 3);
  assert.equal(ambiguous.filter((i) => rows[2].cells[i]).length, 2);
});

test("averages count only successful, unambiguous samples with measured time", () => {
  const c = build(40, [stage("1", "检出", "SUCCESS", 0)]);
  const d = build(39, [stage("6", "检出", "SUCCESS", 300)]);
  const e = build(38, [stage("9", "检出", "SUCCESS", null)]);
  assert.deepEqual(jenkinsAverages([a, b, c, d, e]), [
    { name: "检出", durationMs: 150, samples: 2 },
  ]);
  assert.deepEqual(jenkinsAverages([a, b, e]), []);
});
