import assert from "node:assert/strict";
import test from "node:test";
import { renderDelivery } from "../apps/console/public/v20/domains/operations/delivery-views.js";

const repo = "paper/notes", project = { id: "paper", repo, defaultBranch: "main" };
const at = "2026-05-17T08:15:00.000Z";
const raw = (id) => ({ context: "paper/check", state: "success", updatedAt: at, id });
const task = (key, status, statuses) => ({
  title: key, task: { id: key, metadata: { createdAt: at },
    payload: { repo, context: { source: { kind: "jenkins", jobName: "paper", buildNumber: 284 } } } },
  result: { changes: { pr: 73 } }, deliveryBinding: { projectScope: JSON.stringify(["paper", repo]), policyHash: null },
  verification: { schemaVersion: 1, provider: "github", status, checkedAt: at, statuses },
});
function render(tasks, options = {}) {
  return renderDelivery({ project, generatedAt: at, tasks }, { taskHref: (id) => "#tasks?task=" + id, ...options });
}
const plain = (s) => s.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
function record(html, key) {
  const r = [...html.matchAll(/<details\b([^>]*)>([\s\S]*?)<\/details>/g)]
    .find(([, attrs]) => attrs.includes('data-delivery-id="' + key + '"'));
  assert.ok(r, "selected task detail: " + key);
  return r[2];
}
function statusTable(detail) {
  const tables = [...detail.matchAll(/<table\b[^>]*>([\s\S]*?)<\/table>/g)].map((m) => m[1]);
  const found = tables.filter((s) => /<th\b[^>]*>CI context<\/th>/.test(s));
  assert.equal(found.length, 1, "raw per-context table");
  const table = found[0];
  const headers = [...table.matchAll(/<th\b[^>]*>(.*?)<\/th>/g)].map((m) => plain(m[1]));
  const rows = [...table.match(/<tbody>([\s\S]*?)<\/tbody>/)[1].matchAll(/<tr>([\s\S]*?)<\/tr>/g)]
    .map((m) => [...m[1].matchAll(/<td\b[^>]*>([\s\S]*?)<\/td>/g)].map((cell) => cell[1]));
  return { headers, rows };
}
const idLabel = "GitHub 状态记录 ID";
function idCells(detail) {
  const { headers, rows } = statusTable(detail);
  assert.equal(headers.filter((h) => h === idLabel).length, 1, "one labelled upstream status ID, not a PR or build");
  return rows.map((r) => r[headers.indexOf(idLabel)]);
}

test("raw context, upstream state, timestamp and existing delivery headings stay visible without reading anything", (t) => {
  const fetch = t.mock.method(globalThis, "fetch", () => assert.fail("render is read-only"));
  const rows = [task("paper-A", "stale", [raw(901)])], copy = structuredClone(rows);
  const html = render(rows), detail = record(html, "paper-A");
  const { headers, rows: cells } = statusTable(detail);
  for (const [label, value] of [["CI context", "paper/check"], ["上游状态", "success"], ["更新时间", at]]) {
    assert.equal(plain(cells[0][headers.indexOf(label)]), value);
  }
  assert.deepEqual([...detail.matchAll(/<h3>(.*?)<\/h3>/g)].map((m) => m[1]), ["需求", "开发", "独立 QA / Review", "CI", "制品", "发布"]);
  assert.ok(html.includes("PR 与 CI 核验记录") && html.includes('data-local="delivery"'));
  assert.deepEqual(rows, copy);
  assert.equal(fetch.mock.callCount(), 0);
});

test("normal stored status IDs stay with their receipt even for identical context and timestamp, without inventing links", () => {
  const html = render([task("paper-A", "stale", [raw(901)]), task("paper-B", "mismatch", [raw(902)])]);
  for (const [key, id] of [["paper-A", "901"], ["paper-B", "902"]]) {
    const detail = record(html, key);
    const cells = idCells(detail);
    assert.deepEqual(cells.map(plain), [id]);
    assert.doesNotMatch(cells[0], /<a\b|href=/i);
    assert.ok(!detail.split("</summary>")[0].includes(id), "ID belongs to raw details, not the list summary");
  }
});

test("missing and nonpositive or inexact numeric IDs remain unavailable, not inferred from PR or build numbers", () => {
  const { id: omitted, ...oldStatus } = raw(901);
  assert.equal(omitted, 901);
  for (const status of [oldStatus, raw(0), raw(-1), raw(1.5), raw(Number.MAX_SAFE_INTEGER + 1), raw("901")]) {
    const detail = record(render([task("paper-legacy", "stale", [status])]), "paper-legacy");
    assert.ok(detail.includes("73") && detail.includes("284"), "other numbers really are present");
    assert.deepEqual(idCells(detail).map(plain), ["本条未提供"]);
  }
  assert.deepEqual(idCells(record(render([task("paper-last", "stale", [raw(Number.MAX_SAFE_INTEGER)])]), "paper-last")).map(plain),
    [String(Number.MAX_SAFE_INTEGER)]);
});

test("an upstream success and its ID do not change stale or mismatched current CI, filtered rows, or empty states", () => {
  const rows = [task("paper-A", "stale", [raw(901)]), task("paper-B", "mismatch", [raw(902)])];
  for (const [key, state, label] of [["paper-A", "stale", "回执已过期"], ["paper-B", "mismatch", "核验不匹配"]]) {
    const html = render(rows, { deliveryStatus: state });
    assert.equal((html.match(/data-delivery-id=/g) ?? []).length, 1);
    const detail = record(html, key);
    assert.ok(detail.split("</summary>")[0].includes(label));
    assert.match(plain(detail), new RegExp("当前 CI " + label));
    assert.ok(!detail.includes("CI 通过"));
  }
  assert.ok(render([]).includes("当前项目暂无交付记录"));
  assert.ok(record(render([task("paper-empty", "stale", [])]), "paper-empty").includes("未提供 CI context 记录"));
});

test("a numeric record from another provider or an unknown schema is not attributed to GitHub", () => {
  for (const [provider, version] of [["paper-ci", 1], ["github", 2]]) {
    const entry = task("paper-origin", "stale", [raw(905)]);
    entry.verification.provider = provider;
    entry.verification.schemaVersion = version;
    const detail = record(render([entry]), "paper-origin");
    const { headers, rows } = statusTable(detail);
    assert.equal(plain(rows[0][headers.indexOf("CI context")]), "paper/check");
    assert.equal(plain(rows[0][headers.indexOf("上游状态")]), "success");
    assert.equal(plain(rows[0][headers.indexOf("更新时间")]), at);
    const column = headers.indexOf(idLabel);
    if (column !== -1) assert.equal(plain(rows[0][column]), "本条未提供");
    assert.match(plain(detail), /当前 CI 未核验/);
    assert.ok(!detail.includes("CI 通过"));
  }
});
