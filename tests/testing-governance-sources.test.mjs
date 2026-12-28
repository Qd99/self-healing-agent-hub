import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { buildSourceLedger } from "../apps/healing-hub/src/testing-governance-sources.mjs";

// These records represent an ordinary in-memory catalogue. No file discovery,
// reads, calls to trackers or execution of the discovered tests are performed.
const sha = (s) => createHash("sha256").update(s, "utf8").digest("hex");
const bytes = (s) => Buffer.byteLength(s, "utf8");
const req = {
  projectId: "fixture-phone", repo: "example/phone", requirementRef: "REQ-1",
  revision: "2", contractHash: sha("copy contract"), baselineSha: "b".repeat(40),
  treeSha: "c".repeat(40), title: "复制设置", asOf: "2026-12-27",
  ruleVersion: "1", allowedPaths: ["docs/", "tests/"],
  budget: { perFileBytes: 512, totalReadBytes: 4096, contextBytes: 2048 },
};
const defs = [
  [2, "index", "full", "docs/index.md", "索引见业务契约"],
  [3, "story", "full", "docs/story.md", "用户复制后可以单独编辑副本"],
  [4, "contract", "section", "docs/contract.md", "总则\n复制值不变\n补充"],
  [5, "decision", "full", "docs/decision.md", "复制开关值"],
  [6, "test-meta", "metadata", "tests/copy.test.mjs", "ordinary copy fixture"],
  [7, "local-history", "full", "docs/history.md", "曾出现副本未继承初值"],
];
const plan = defs.map(([step, key, mode]) => ({
  step, key, required: true, priority: step, mode, template: "copied-setting",
}));
function catalog(request = req) {
  return defs.map(([step, key, mode, path, content]) => ({
    projectId: request.projectId, repo: request.repo, baselineSha: request.baselineSha,
    treeSha: request.treeSha, key, path, version: 1, date: "2026-12-01",
    contentDigest: sha(content), byteLength: bytes(content), status: step === 5 ? "approved" : "available",
    ...(mode === "full" ? { content } : mode === "section"
      ? { section: { startLine: 2, endLine: 2, text: "复制值不变" } } : {}),
  }));
}
const ledger = (r = req, p = plan, c = catalog(r)) => buildSourceLedger(r, p, c);
const step = (l, n) => l.steps.find((s) => s.step === n);
const items = (l, n) => step(l, n).items;
const item = (l, n) => { const result = items(l, n); assert.equal(result.length, 1); return result[0]; };
const selected = (l) => items(l, 5).filter((e) => e.decision === "adopted").map((e) => e.version);
const gap = (l, key) => l.gaps.some((g) => g.key === key);
const externalKeys = ["github-pr-issues", "grafana", "zentao-closed-bugs"];
const budget = (r, b) => ({ ...r, budget: { ...r.budget, ...b } });
function withHistory(str) {
  return catalog().map((s) => s.key === "local-history"
    ? { ...s, content: str, byteLength: bytes(str), contentDigest: sha(str) } : s);
}
function decision(rows, content, extras) {
  return { ...rows.find((s) => s.key === "decision"), content,
    byteLength: bytes(content), contentDigest: sha(content), ...extras };
}

test("eight steps keep retrieval between frozen request and summary", () => {
  const l = ledger();
  assert.deepEqual(l.steps.map((s) => s.step), [1,2,3,4,5,6,7,8]);
  assert.deepEqual(items(l, 1), []);
  for (const [n, key] of defs) assert.equal(item(l, n).key, key);
  assert.deepEqual(items(l, 8), []);
  const summary = step(l, 8);
  assert.equal(summary.asOf, req.asOf);
  for (const [, key] of defs) {
    const adoption = summary.adoptions.find((e) => e.key === key);
    assert.ok(adoption && typeof adoption.reason === "string" && adoption.reason.trim());
  }
  assert.deepEqual(l.gaps, []);
  assert.equal(l.readiness, "ready");
  assert.match(l.sourceDigest, /^[0-9a-f]{64}$/);
  assert.match(l.ledgerDigest, /^[0-9a-f]{64}$/);
});

test("missing local history is not filled by an unconfigured tracker", () => {
  const hit = ledger(), miss = ledger(req, plan, catalog().filter((s) => s.key !== "local-history"));
  assert.equal(gap(miss, "local-history"), true);
  assert.equal(miss.readiness, "needs-input");
  assert.equal(gap(hit, "local-history"), false);
  for (const l of [miss, hit]) {
    const external = step(l, 7).externalSources;
    assert.deepEqual(external.map((s) => s.key).sort(), externalKeys);
    assert.ok(external.every((s) => s.status === "not-configured"));
  }
});

test("omitting the history retrieval plan cannot silently make it optional", () => {
  const l = ledger(req, plan.filter((p) => p.step !== 7), catalog());
  assert.deepEqual(l.steps.map((s) => s.step), [1,2,3,4,5,6,7,8]);
  assert.ok(l.gaps.some((g) => g.step === 7));
  assert.equal(l.readiness, "needs-input");
});

test("required UTF-8 file fits at the exact per-file byte limit, not one byte less", () => {
  const content = "甲乙丙".repeat(10), n = bytes(content), rows = withHistory(content);
  const ok = ledger(budget(req, { perFileBytes: n }), plan, rows);
  assert.equal(item(ok, 7).readState, "full");
  assert.equal(item(ok, 7).readBytes, n);
  const short = ledger(budget(req, { perFileBytes: n - 1 }), plan, rows);
  assert.equal(short.readiness, "needs-input");
  assert.equal(gap(short, "local-history"), true);
  assert.equal(items(short, 7).some((e) => e.readState === "full"), false);
});

test("aggregate read limit cannot be exceeded by individually small full reads", () => {
  const prior = ledger(), total = prior.steps.flatMap((s) => s.items)
    .reduce((n, e) => n + e.readBytes, 0);
  assert.ok(total > 1);
  assert.equal(ledger(budget(req, { totalReadBytes: total })).readiness, "ready");
  const short = ledger(budget(req, { totalReadBytes: total - 1 }));
  assert.equal(short.readiness, "needs-input");
  assert.equal(gap(short, "local-history"), true);
});

test("a full read is distinct from bounded UTF-8 context injection", () => {
  const l = ledger(budget(req, { contextBytes: 7 }));
  const first = item(l, 2);
  assert.equal(first.readState, "full");
  assert.equal(first.readBytes, bytes(defs[0][4]));
  assert.ok(first.injectedBytes > 0 && first.injectedBytes < first.readBytes);
  assert.equal(first.injectedBytes % 3, 0, "whole characters for this all-Chinese fixture");
  assert.ok(l.steps.flatMap((s) => s.items).reduce((a, e) => a + e.injectedBytes, 0) <= 7);
});

test("a section cites its exact lines and is never a full read", () => {
  const e = item(ledger(), 4);
  assert.equal(e.path, "docs/contract.md");
  assert.equal(e.readState, "section");
  assert.equal(e.readBytes, bytes("复制值不变"));
  assert.deepEqual([e.startLine, e.endLine], [2, 2]);
});

test("existing test metadata is discovery only, not a run", () => {
  const e = item(ledger(), 6);
  assert.equal(e.path, "tests/copy.test.mjs");
  assert.equal(e.readState, "metadata");
  assert.equal(e.readBytes, 0);
  assert.equal(e.executionState, "not-run");
});

test("a newer draft and future approval cannot displace an applicable approved decision", () => {
  const rows = catalog();
  rows.push(decision(rows, "第二版候选", { status: "draft", version: 2, date: "2026-12-20" }),
    decision(rows, "下一年度规则", { version: 3, date: "2027-01-01", supersedes: [1] }));
  assert.deepEqual(selected(ledger(req, plan, rows)), [1]);
});

test("an explicit effective successor replaces only its named version", () => {
  const rows = catalog();
  rows.push(decision(rows, "副本采用默认值", { version: 2, date: "2026-12-20", supersedes: [1] }));
  assert.deepEqual(selected(ledger(req, plan, rows)), [2]);
});

test("equally applicable conflicting decisions with no succession remain unknown", () => {
  const rows = catalog();
  rows.push(decision(rows, "副本不复制配置", { version: 2, date: "2026-12-01" }));
  const l = ledger(req, plan, rows);
  assert.deepEqual(selected(l), []);
  assert.ok(gap(l, "decision"));
  assert.notEqual(l.readiness, "ready");
});

test("catalogue, plan and JSON property order do not change deterministic digests", () => {
  const reorder = (o) => Object.fromEntries(Object.entries(o).reverse());
  const a = ledger();
  const b = ledger(reorder({ ...req, budget: reorder(req.budget) }), [...plan].reverse().map(reorder),
    catalog().reverse().map(reorder));
  assert.equal(b.sourceDigest, a.sourceDigest);
  assert.equal(b.ledgerDigest, a.ledgerDigest);
});

test("same template works for a second project; missing sources stay missing", () => {
  const other = { ...req, projectId: "fixture-notes", repo: "example/notes" };
  const rows = catalog(other);
  const local = ledger(other, plan, rows);
  assert.equal(local.readiness, "ready");
  assert.equal(item(local, 3).key, "story");
  const mixed = ledger(other, plan, [...rows.filter((s) => s.key !== "story"), ...catalog()]);
  assert.equal(mixed.readiness, "needs-input");
  assert.ok(gap(mixed, "story"));
  assert.equal(items(mixed, 3).some((s) => s.readState === "full"), false);
});

test("content changes alter the source and ledger digests; frozen inputs bind the ledger", () => {
  const a = ledger(), b = ledger(req, plan, withHistory("更新本地回归记录"));
  assert.notEqual(a.sourceDigest, b.sourceDigest);
  assert.notEqual(a.ledgerDigest, b.ledgerDigest);
  for (const request of [
    { ...req, asOf: "2026-12-28" }, { ...req, ruleVersion: "2" },
    { ...req, revision: "3" }, { ...req, contractHash: sha("revised contract") },
    budget(req, { contextBytes: req.budget.contextBytes - 1 }),
  ]) assert.notEqual(ledger(request).ledgerDigest, a.ledgerDigest);
});
