import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { renderKnowledge } from "../apps/console/public/v20/domains/knowledge/index.js";
import { workspaceRequests } from "../apps/console/public/v20/app/workspace-resources.js";
import { evaluationSummary } from "../apps/console/public/workbench-model.js";

const sha = (value) => createHash("sha256").update(value).digest("hex");
const sample = (caseId, trial, baseline, candidate) => ({
  caseId, trial, baseline, candidate, baselineLatencyMs: null, candidateLatencyMs: null,
});
const mixed = [
  sample("纸样-甲", 1, "pass", "fail"), sample("纸样-甲", 2, "fail", "pass"),
  sample("纸样-乙", 1, "pass", "unknown"), sample("纸样-丙", 1, "pass", "pass"),
];
const record = (key, version, samples) => {
  const payload = { title: "纸本对照", note: "不在摘要显示的纸样备注", samples };
  for (const field of ["datasetDigest", "policyDigest", "baselineConfig", "candidateConfig"])
    payload[field] = sha([key, version, field].join("/"));
  return {
    kind: "evaluation", project: JSON.stringify(["paper", "fixture/paper"]), key, version,
    at: "2026-01-02T03:04:05.000Z", actor: "paper-editor", digest: sha(JSON.stringify(payload)), payload,
  };
};
const ready = (items) => ({ state: "ready", value: {
  items, page: 1, pageSize: 20, total: items.length, pageCount: 1, history: false,
} });
const htmlFor = (...items) => renderKnowledge({ knowledge: ready([]), evaluation: ready(items) });
const plain = (markup) => markup.replace(/<[^>]*>/g, " ").replace(/\s+/g, " ").trim();
function rowFor(markup, key) {
  const rows = [...markup.matchAll(/<tr\b[^>]*>([\s\S]*?)<\/tr>/g)]
    .map((m) => m[1]).filter((s) => s.includes(">" + key + "<"));
  assert.equal(rows.length, 1, "one ledger row for " + key);
  return plain(rows[0]);
}
function count(text, label, n) {
  assert.match(text, new RegExp("(?<!不)(?:" + label + ")\\s*(?:[：:=]\\s*)?" + n + "(?!\\d)"));
}
function noClaims(markup) {
  assert.doesNotMatch(markup, /不在摘要显示的纸样备注|纸样-[甲乙丙]|模型已晋级|推广门禁已通过|独立质量已验证|运行费用已核实/);
}

test("the canonical comparison counts all four imported trials, only three paired, including opposite trials on one case", () => {
  assert.deepEqual(evaluationSummary(mixed), {
    total: 4, baselinePass: 3, candidatePass: 2, regressions: 1, improvements: 1, unknown: 1, paired: 3,
  });
});

test("the existing ledger, operator, version, empty states and knowledge read plan remain read-only", (t) => {
  const fetch = t.mock.method(globalThis, "fetch", () => assert.fail("unexpected fetch"));
  const stored = record("paper-ledger", 7, mixed), before = structuredClone(stored);
  const html = htmlFor(stored), row = rowFor(html, stored.key);
  for (const label of ["键", "版本", "操作者", "时间"]) assert.ok(html.includes(">" + label + "</th>"));
  assert.match(row, /paper-ledger\s+7\s+paper-editor/);
  for (const label of ["知识记录", "没有已登记知识", "评估记录", "没有评估记录"])
    assert.ok(htmlFor().includes(label));
  assert.deepEqual(workspaceRequests({ page: "knowledge", record: "2" }, {}).map((r) => [r.key, r.action, r.query]),
    ["knowledge", "evaluation"].map((kind) => [kind, "recordsRead", { kind, page: 2 }]));
  assert.equal(fetch.mock.callCount(), 0); assert.deepEqual(stored, before); noClaims(html);
});

test("each imported A/B ledger row gives the trial denominator, changes and original configuration identities", () => {
  const stored = record("paper-mixed", 1, mixed), html = htmlFor(stored), row = rowFor(html, stored.key);
  assert.match(plain(html), /操作[者员]导入|人工导入|手工导入/);
  count(row, "试次(?:总数)?|样本总数|总试次", 4);
  count(row, "可比较(?:试次|样本|对)?|可比(?:试次|样本|对)?", 3);
  count(row, "不可比较(?:试次|样本|对)?|不可比(?:试次|样本|对)?", 1);
  count(row, "改善|改进", 1); count(row, "退化|退步", 1);
  const details = html.match(/<details\b[^>]*>([\s\S]*?)<\/details>/);
  assert.ok(details, "the imported record has expandable configuration evidence");
  for (const key of ["datasetDigest", "policyDigest", "baselineConfig", "candidateConfig"]) {
    assert.ok(row.includes(stored.payload[key]), key + " belongs to this import");
    assert.ok(plain(details[1]).includes(stored.payload[key]), key + " is available inside the evidence details");
  }
  noClaims(html);
});

test("a full import with only unpaired outcomes is explicitly incomparable rather than a score", () => {
  const stored = record("paper-unpaired", 1, [sample("纸样-甲", 1, "skip", "unknown"), sample("纸样-乙", 1, "unknown", "fail")]);
  const html = htmlFor(stored), row = rowFor(html, stored.key);
  assert.match(row, /不可比较/); count(row, "试次(?:总数)?|样本总数|总试次", 2);
  count(row, "可比较(?:试次|样本|对)?|可比(?:试次|样本|对)?", 0);
  assert.doesNotMatch(row, /\d(?:\.\d+)?\s*%|胜出|全部通过/); noClaims(html);
});

test("missing or malformed trial lists remain unknown, not a valid zero or a partly counted import", () => {
  for (const input of [undefined, [], "本地旧格式", [mixed[0], mixed[0]], [mixed[0], null]]) {
    const stored = record("paper-incomplete", 1, input), html = htmlFor(stored), row = rowFor(html, stored.key);
    assert.match(row, /未提供|无法统计|未知|不完整|格式无效/);
    assert.doesNotMatch(row, /(?:可比较|改善|退化|试次总数)\s*[：:]?\s*\d+|\d+\s*%/); noClaims(html);
  }
});

test("same trial coordinates never carry improvement across keys or across versions of a key", () => {
  const first = record("paper-first", 1, [sample("纸样-甲", 1, "fail", "pass")]);
  const second = record("paper-second", 1, [sample("纸样-甲", 1, "pass", "fail")]);
  const updated = record("paper-first", 2, [sample("纸样-甲", 1, "pass", "pass")]);
  for (const [html, item, up, down] of [
    [htmlFor(first, second), first, 1, 0], [htmlFor(first, second), second, 0, 1],
    [htmlFor(updated), updated, 0, 0],
  ]) {
    const row = rowFor(html, item.key);
    count(row, "改善|改进", up); count(row, "退化|退步", down);
    count(row, "可比较(?:试次|样本|对)?|可比(?:试次|样本|对)?", 1);
    for (const key of ["datasetDigest", "policyDigest", "baselineConfig", "candidateConfig"]) {
      const other = item === first ? second : first;
      assert.ok(!row.includes(other.payload[key]));
    }
    noClaims(html);
  }
});

test("the deferred notice distinguishes unavailable individual trial details from the available import summary", () => {
  const html = htmlFor(record("paper-explanation", 1, mixed));
  const notice = html.match(/<p\b[^>]*class="[^"]*\bv-deferred\b[^"]*"[^>]*>([\s\S]*?)<\/p>/);
  assert.ok(notice, "existing knowledge-page capability notice");
  assert.match(plain(notice[1]), /逐条样本明细对比/);
  assert.doesNotMatch(plain(notice[1]), /(?:、|，)评估样本对比/);
});
