import assert from "node:assert/strict";
import test from "node:test";
import { renderTests } from "../apps/console/public/v20/domains/analysis/index.js";

const base = "ab19".repeat(10), tree = "cd28".repeat(10);
const recorded = (id, verdict) => ({
  id, taskId: "task-" + id, jobId: "job-" + id,
  project: "paper", proposalId: "proposal-1", contentHash: "1".repeat(64),
  baseSha: base, treeSha: tree, round: 1, policyDigest: "2".repeat(64),
  profile: "paper-copy", producer: "paper-lab", at: "2026-05-11T01:02:03.000Z",
  baselineDigest: "3".repeat(64), candidateDigest: "4".repeat(64), verdict,
});
const missing = /未知|未提供|未记录|不详|不明|无法判定|不可判定|未识别|不支持|unknown/i;
const historical = /历史|当时|记录|账本|回执|非当前/;
const visible = (s) => s.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
function evidenceRows(items) {
  const html = renderTests({ evidence: { state: "ready", value: { items } } }, 1);
  const tables = [...html.matchAll(/<table\b[^>]*>([\s\S]*?)<\/table>/g)].map((m) => m[1]);
  const found = tables.filter((table) =>
    [...table.matchAll(/<th\b[^>]*>(.*?)<\/th>/gs)].map((m) => visible(m[1])).join("/") === "证据/任务/作业/结果");
  assert.equal(found.length, 1, "exact existing evidence table");
  return [...found[0].matchAll(/<tbody>([\s\S]*?)<\/tbody>/g)][0][1]
    .match(/<tr\b[^>]*>[\s\S]*?<\/tr>/g)
    .map((row) => [...row.matchAll(/<td\b[^>]*>([\s\S]*?)<\/td>/g)].map((m) => m[1]));
}

test("evidence stays in its existing four-column table and does not mutate supplied records", () => {
  const a = recorded("leaf-a", { verdict: "deny", reason: "结果差异。" });
  const b = recorded("leaf-b", { verdict: "unknown", reason: "缺少结束记录。" });
  const rows = [a, b], original = structuredClone(rows);
  assert.deepEqual(evidenceRows(rows).map((r) => [r.length, ...r.slice(0, 3).map(visible)]), [
    [4, "leaf-a", "task-leaf-a", "job-leaf-a"], [4, "leaf-b", "task-leaf-b", "job-leaf-b"],
  ]);
  assert.deepEqual(rows, original);
});

test("the deny row shows its recorded verdict and original ordinary text in the result cell", () => {
  const reason = "纸张 A & B 的份数不同。";
  const raw = evidenceRows([recorded("denied", { verdict: "deny", reason })])[0][3];
  const shown = visible(raw);
  assert.match(shown, /deny|拒绝|不通过|未通过|否决/i);
  assert.match(shown, /纸张 A &amp; B 的份数不同。/);
  assert.doesNotMatch(raw, /纸张 A & B/);
  assert.match(shown, historical);
});

test("pass and unknown belong to separate historical records, not current approvals", () => {
  const output = evidenceRows([
    recorded("past-a", { verdict: "pass", reason: "纸本计数一致。" }),
    recorded("past-b", { verdict: "unknown", reason: "两次观测尚不完整。" }),
  ]).map((r) => visible(r[3]));
  assert.match(output[0], /pass|通过/i);
  assert.ok(output[0].includes("纸本计数一致。"));
  assert.match(output[1], /unknown|未知|无法判定|不可判定/i);
  assert.ok(output[1].includes("两次观测尚不完整。"));
  assert.ok(!output[0].includes("两次观测尚不完整。") && !output[1].includes("纸本计数一致。"));
  for (const value of output) {
    assert.match(value, historical);
    assert.doesNotMatch(value, /当前门禁已通过|当前已放行|已批准发布/);
  }
});

test("the recorded base commit, candidate tree, producer and ledger time stay correctly attributed", () => {
  const entry = recorded("with-origin", { verdict: "unknown", reason: "候选观测不完整。" });
  const partial = { id: "no-origin", taskId: "task-other", jobId: "job-other", verdict: { verdict: "unknown" } };
  const [origin, absent] = evidenceRows([entry, partial]).map((r) => visible(r[3]));
  assert.match(origin, /(?:基线(?:提交)?|base(?:\s*sha)?)[^·;；|]{0,24}ab19ab19/i);
  assert.match(origin, /(?:候选树|树(?:指纹)?|tree(?:\s*sha)?)[^·;；|]{0,24}cd28cd28/i);
  assert.ok(origin.includes("paper-lab"));
  assert.match(origin, /(?:01|09):02:03/);
  assert.doesNotMatch(origin, /候选提交(?: SHA)?[：:\s]+cd28cd28/i);
  for (const marker of ["ab19ab19", "cd28cd28", "paper-lab", "02:03", "候选观测不完整。"]) {
    assert.ok(!absent.includes(marker), marker);
  }
  assert.match(absent, missing);
});

test("legacy scalar remains a record; unsupported evidence never borrows an adjacent verdict, status or reason", () => {
  const rows = [
    { id: "legacy", taskId: "t1", jobId: "j1", status: "archived" },
    { id: "partial", taskId: "t2", jobId: "j2", verdict: { source: "paper" }, status: "passed-ci" },
    { id: "upper", taskId: "t3", jobId: "j3", verdict: { verdict: "PASS" } },
    recorded("neighbor", { verdict: "pass", reason: "唯一相邻理由。" }),
  ];
  const [legacy, partial, upper] = evidenceRows(rows).map((r) => visible(r[3]));
  assert.match(legacy, /archived/);
  assert.match(legacy, historical);
  assert.match(partial, missing);
  assert.doesNotMatch(partial, /passed-ci|唯一相邻理由。/);
  assert.ok(missing.test(upper) || /PASS/.test(upper));
  assert.doesNotMatch(upper, /已核验|当前门禁已通过|已批准发布|唯一相邻理由。/);
});

test("a recorded pass explicitly marks its own blank reason without borrowing another reason", () => {
  const a = recorded("partial-pass", { verdict: "pass", reason: "   " });
  const b = recorded("complete-deny", { verdict: "deny", reason: "乙行数量不一致。" });
  const [first, second] = evidenceRows([a, b]).map((r) => visible(r[3]));
  assert.match(first, historical);
  assert.match(first, /通过|pass/i);
  assert.ok(first.includes("paper-lab"));
  assert.ok(second.includes("乙行数量不一致。") && !first.includes("乙行数量不一致。"));
  assert.match(first, /(?:理由|原因)[：:\s]*(?:本条)?(?:未提供|未记录|缺失|未知)|(?:未提供|未记录|缺少|缺失)(?:本条)?(?:理由|原因)/);
});

test("an object in legacy status is not the verdict or reason issued for this evidence record", () => {
  const items = ["pass", "deny", null].map((state, i) => ({
    id: "object-status-" + i, taskId: "paper", jobId: "sheet-" + i,
    status: { ...(state && { verdict: state }), reason: "状态说明第" + i + "项。" },
  }));
  items.push({ id: "scalar-status", taskId: "paper", jobId: "sheet-3", status: "archived" });
  const results = evidenceRows(items).map((r) => visible(r[3]));
  assert.match(results[3], /archived/);
  assert.match(results[3], historical);
  const projected = results.slice(0, 3).map((s, i) => ({
    missingVerdict: missing.test(s), formalVerdict: /通过|拒绝|否决|\b(?:pass|deny)\b/i.test(s),
    borrowedStatusReason: s.includes(items[i].status.reason),
  }));
  const absent = { missingVerdict: true, formalVerdict: false, borrowedStatusReason: false };
  assert.deepEqual(projected, [absent, absent, absent]);
});
