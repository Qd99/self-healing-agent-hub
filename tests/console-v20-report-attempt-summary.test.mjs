import assert from "node:assert/strict";
import test from "node:test";
import { renderTests } from "../apps/console/public/v20/domains/analysis/index.js";
import { renderKnowledge } from "../apps/console/public/v20/domains/knowledge/index.js";
import { workspaceRequests } from "../apps/console/public/v20/app/workspace-resources.js";
import { reportSummary } from "../apps/console/public/workbench-model.js";

const attempt = (id, result, n = 1) => ({
  id, name: "纸张计数", result, attempt: n, durationMs: 13, error: "别把纸张分拣备注显示出来",
});
const mixed = [attempt("A", "fail"), attempt("A", "pass", 2), attempt("B", "skip")];
const record = (key, results, overrides = {}) => ({
  project: '["paper","paper/notes"]', kind: "test-run", key, version: 1, actor: "paper-clerk",
  at: "2026-05-08T03:44:58.000Z", digest: "8".repeat(64),
  payload: {
    runId: key, framework: "node:test", commitSha: "a2".repeat(20), environment: "纸张 A & B",
    startedAt: "2026-05-04T01:12:34.000Z", finishedAt: "2026-05-04T01:16:47.000Z",
    dirty: false, exitCode: 0, planRef: "", results, ...overrides,
  },
});
const source = (items) => ({ state: "ready", value: { items, page: 1, pageCount: 1, total: items.length } });
const plain = (s) => s.replace(/<[^>]*>/g, " ").replace(/\s+/g, " ").trim();
function reportPanel(items) {
  const html = renderTests({ reports: source(items) }, 1);
  return html.split("<h2>测试报告</h2>")[1].split("<h2>禅道用例</h2>")[0];
}
function summaries(items) {
  const parts = [...reportPanel(items).matchAll(/<details\b([^>]*)>([\s\S]*?)<\/details>/g)];
  assert.equal(parts.length, items.length, "one inline attempt disclosure per current report");
  return parts.map(([, attrs, body]) => {
    assert.doesNotMatch(attrs, /\bopen\b/);
    assert.match(body, /<summary\b[^>]*>[\s\S]+?<\/summary>/);
    return plain(body);
  });
}
const labels = {
  attempts: "总尝试(?:数)?|尝试(?:总数|次数|数)?|attempts", distinct: "不同用例(?:数)?|去重用例(?:数)?|不同 ID(?: 数)?|distinct",
  mixed: "同 ID 混合(?:结果)?(?:数)?|混合(?:结果)?(?:用例)?(?:数)?|疑似不稳定(?:用例)?(?:数)?|flaky",
  pass: "pass|通过", fail: "fail|失败", skip: "skip|跳过", error: "error|错误|异常",
  timeout: "timeout|超时", cancelled: "cancelled|取消|已取消", unknown: "unknown|未知",
};
function counts(shown, expected) {
  for (const [key, n] of Object.entries(expected)) {
    assert.match(shown, new RegExp("(?:" + labels[key] + ")[：:\\s·]*" + n + "(?!\\d)", "i"), key + " = " + n + " in " + shown);
  }
}

test("existing report semantics count attempt rows, exact IDs and mixed pass plus failure independently", () => {
  assert.deepEqual(reportSummary(mixed), { total: 3, distinct: 2, flaky: 1,
    counts: { pass: 1, fail: 1, skip: 1, error: 0, timeout: 0, cancelled: 0, unknown: 0 } });
});

test("the original report ledger labels and page request remain, other record kinds gain no report controls", (t) => {
  const calls = t.mock.method(globalThis, "fetch", () => assert.fail("render must not fetch"));
  const rows = [record("paper-1", mixed)], original = structuredClone(rows);
  const panel = reportPanel(rows);
  assert.deepEqual([...panel.matchAll(/<th\b[^>]*>(.*?)<\/th>/g)].map((m) => m[1]).slice(0, 4), ["键", "版本", "操作者", "时间"]);
  for (const text of ["paper-1", "paper-clerk", "44:58", "第 1 页", "共 1 项"]) assert.ok(panel.includes(text), text);
  const requests = workspaceRequests({ page: "tests", record: "2" }, {});
  assert.deepEqual(requests.map((r) => r.action), ["jobsRead", "evidenceRead", "effectsRead", "zentaoRead", "recordsRead"]);
  assert.deepEqual(requests.at(-1).query, { kind: "test-run", page: 2 });
  const other = renderKnowledge({ knowledge: source([{ key: "knowledge-1", actor: "paper-clerk", version: 1, at: rows[0].at }]) });
  assert.ok(other.includes("knowledge-1") && !other.includes("<details"));
  assert.deepEqual(rows, original);
  assert.equal(calls.mock.callCount(), 0);
});

test("each report counts its own retries without combining different IDs that share a display name", () => {
  const [a, b] = summaries([record("paper-first", mixed),
    record("paper-next", [attempt("A", "pass"), attempt("C", "fail")])]);
  counts(a, { attempts: 3, distinct: 2, mixed: 1, pass: 1, fail: 1, skip: 1 });
  counts(b, { attempts: 2, distinct: 2, mixed: 0, pass: 1, fail: 1 });
});

test("all seven recorded outcomes remain separate; pass plus skip alone is not a mixed failure", () => {
  const rows = [attempt("A", "pass"), attempt("A", "skip", 2), attempt("B", "pass"), attempt("B", "timeout", 2),
    attempt("C", "error"), attempt("D", "cancelled"), attempt("E", "unknown"), attempt("F", "fail")];
  const [s] = summaries([record("paper-all", rows)]);
  counts(s, { attempts: 8, distinct: 6, mixed: 1, pass: 2, fail: 1, skip: 1, timeout: 1, error: 1, cancelled: 1, unknown: 1 });
});

test("reported framework, revision, environment and run times are not ledger time or a current gate", () => {
  const a = record("paper-meta", mixed);
  const [s] = summaries([a]);
  for (const token of ["node:test", a.payload.commitSha, "纸张 A &amp; B", "12:34", "16:47"]) assert.ok(s.includes(token), token);
  assert.match(s, /(?:退出码|exitCode)[：:\s]*0\b/i);
  assert.doesNotMatch(s, /别把纸张分拣备注显示出来|纸张 A & B|\[object Object\]|当前门禁已通过|已验证真实环境/);
  assert.match(plain(reportPanel([a])), /不.{0,28}(?:门禁|放行|证明|独立核验|真实环境)|非.{0,12}(?:门禁|独立)/);
});

test("an explicit empty report is not an unreadable report; neither constitutes a pass", () => {
  const absent = record("paper-no-data", []); delete absent.payload.results;
  const malformed = record("paper-partial", [{ id: "paper-no-result" }]);
  const [empty, missing, partial] = summaries([record("paper-empty", []), absent, malformed]);
  assert.match(empty, /没有记录尝试/);
  for (const value of [missing, partial]) {
    assert.match(value, /未知|未提供|无法统计|不可统计|不完整|无法解析/);
    assert.doesNotMatch(value, /没有记录尝试/);
  }
  for (const value of [empty, missing, partial]) assert.doesNotMatch(value, /全部通过|当前门禁已通过/);
});

test("node reporter bookkeeping warns about incomplete collection without adding a business attempt", () => {
  const metadata = [
    ["hub-runner:incomplete", "Runner / reporter incomplete", "error", "incomplete-reporter"],
    ["hub-runner:incomplete", "Runner / reporter incomplete", "error", "output-limit"],
    ["hub-runner:incomplete", "Runner / reporter incomplete", "timeout", "timeout"],
    ["hub-runner:incomplete", "Runner / reporter incomplete", "cancelled", "cancelled"],
    ["hub-runner:report-limit", "Report capacity exceeded", "error", "report-limit"],
  ];
  for (const [id, name, result, error] of metadata) {
    const marker = { id, name, result, error, durationMs: null, attempt: 1 };
    const [retained, onlyMarker] = summaries([record("paper-keep", [attempt("A", "pass"), marker]),
      record("paper-marker-only", [marker])]);
    counts(retained, { attempts: 1, distinct: 1, pass: 1, error: 0, timeout: 0, cancelled: 0 });
    for (const text of [retained, onlyMarker]) {
      assert.match(text, /报告.{0,12}(?:不完整|截断)/);
      assert.ok(!text.includes(id) && !text.includes(name) && !text.includes(error), "no raw reporter fields");
    }
    assert.match(onlyMarker, /没有记录尝试|总尝试[：:\s]*0/);
  }
});

test("same-name real results and another framework's results stay in the business distribution", () => {
  const template = { id: "hub-runner:incomplete", name: "Runner / reporter incomplete",
    result: "error", error: "incomplete-reporter", durationMs: null, attempt: 1 };
  for (const [framework, ordinary] of [
    ["node:test", { ...template, id: "paper-real" }],
    ["node:test", { ...template, error: "ordinary-paper-error" }],
    ["node:test", { ...template, durationMs: 13 }],
    ["pytest", template],
  ]) {
    const [s] = summaries([record("paper-ordinary", [ordinary], { framework })]);
    counts(s, { attempts: 1, distinct: 1, error: 1 });
    assert.doesNotMatch(s, /报告.{0,12}(?:不完整|截断)|ordinary-paper-error|incomplete-reporter/);
  }
});
