import assert from "node:assert/strict";
import test from "node:test";
import { workspaceRequests } from "../apps/console/public/v20/app/workspace-resources.js";
import { renderTrace } from "../apps/console/public/v20/domains/observability/index.js";

const ready = (value) => ({ state: "ready", value });
const baseline = {
  sha: "a".repeat(40), tree: "b".repeat(40), startedAt: "2026-05-01T01:12:34.000Z",
  finishedAt: "2026-05-01T01:14:38.000Z", suiteDigest: "3".repeat(64),
  environmentDigest: "4".repeat(64), harnessDigest: "5".repeat(64),
  clean: true, complete: true, exitCode: 1,
  results: [{ id: "paper-copy", result: "fail", assertion: true, attempt: 1, durationMs: 28 }],
};
const candidate = {
  sha: "c".repeat(40), tree: "d".repeat(40), startedAt: "2026-05-02T02:26:43.000Z",
  finishedAt: "2026-05-02T02:28:47.000Z", suiteDigest: "6".repeat(64),
  environmentDigest: "7".repeat(64), harnessDigest: "8".repeat(64),
  clean: false, complete: false, exitCode: 2,
  results: [{ id: "paper-copy", result: "fail", assertion: true, attempt: 1, durationMs: 35 }],
};
const job = (result, extra = {}) => ({
  id: "paper-rg", kind: "red-green", state: "failed", profile: "paper-profile",
  createdAt: "2026-05-01T00:00:00.000Z", ...extra, result,
});
const show = (value, record = "job:paper-rg") => renderTrace({ job: ready(value) }, { record });
const plain = (s) => s.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
function halves(html) {
  const detail = html.match(/<h2>作业详情<\/h2>([\s\S]*?)<\/section>/)?.[1] ?? "";
  const runs = [...detail.matchAll(/<details\b([^>]*)>([\s\S]*?)<\/details>/g)]
    .filter(([, , body]) => body.includes("基线运行") && body.includes("候选运行"));
  assert.equal(runs.length, 1, "one run disclosure inside the selected job detail");
  const [, attributes, body] = runs[0];
  assert.doesNotMatch(attributes, /\bopen\b/);
  assert.match(body, /<summary\b[^>]*>[\s\S]+?<\/summary>/);
  const content = plain(body.replace(/<summary\b[^>]*>[\s\S]*?<\/summary>/, ""));
  const sections = content.match(/基线运行(.*?)候选运行(.*)/);
  assert.ok(sections, "baseline and candidate records must be distinguishable when expanded");
  return sections.slice(1);
}

test("selected Trace requests remain the existing list and a single exact job detail; rendering is read-only", (t) => {
  const calls = t.mock.method(globalThis, "fetch", () => assert.fail("render started a request"));
  const r = { job: ready(job({ baseline, candidate })) }, before = structuredClone(r);
  const plan = workspaceRequests({ page: "trace", record: "job:paper-rg" }, {});
  assert.deepEqual(plan.map((v) => v.action), ["autoloopRead", "profilesRead", "jobsRead", "traceRead", "jobRead"]);
  assert.deepEqual(plan.at(-1).query, { id: "paper-rg" });
  const html = renderTrace(r, { record: "job:paper-rg" });
  for (const label of ["作业详情", "paper-profile", "failed", "收起详情", "已采集的执行事件"]) assert.ok(html.includes(label), label);
  assert.equal(calls.mock.callCount(), 0);
  assert.deepEqual(r, before);
});

test("selected failed red-green job discloses both reported revisions, fingerprints and run times separately", () => {
  const html = show(job({ baseline, candidate, verdict: { verdict: "deny", reason: "用例未通过。" } }));
  const [a, b] = halves(html);
  for (const [side, data, other, times] of [[a, baseline, candidate, ["12:34", "14:38"]], [b, candidate, baseline, ["26:43", "28:47"]]]) {
    for (const field of ["sha", "tree", "suiteDigest", "environmentDigest", "harnessDigest"]) {
      assert.ok(side.includes(data[field]), field + " must retain the full reported value on its own side");
      assert.ok(!side.includes(other[field]), "must not display the opposite side's " + field);
    }
    for (const time of times) assert.ok(side.includes(time), time);
  }
  assert.match(a, /(?:退出(?:状态)?码|exitCode)[：:\s]*1\b/i);
  assert.match(b, /(?:退出(?:状态)?码|exitCode)[：:\s]*2\b/i);
  assert.match(a, /(?:干净|洁净|clean)[：:\s]*(?:是|true)/i);
  assert.match(b, /(?:干净|洁净|clean)[：:\s]*(?:否|false)/i);
  assert.match(a, /(?:完整|complete)[：:\s]*(?:是|true)/i);
  assert.match(b, /(?:完整|complete)[：:\s]*(?:否|false)/i);
  assert.doesNotMatch(html, /当前门禁已通过|已批准发布|paper-copy|\[object Object\]/);
});

test("a missing run is explicitly missing on that side and never reconstructed from its counterpart", () => {
  for (const [result, missingIndex, present] of [[{ baseline }, 1, baseline], [{ candidate }, 0, candidate]]) {
    const sides = halves(show(job(result)));
    assert.match(sides[missingIndex], /本次未提供/);
    assert.ok(!sides[missingIndex].includes(present.sha) && !sides[missingIndex].includes(present.tree));
    assert.ok(sides[1 - missingIndex].includes(present.sha) && sides[1 - missingIndex].includes(present.tree));
  }
});

test("a partial candidate retains its observed exit zero and labels missing values rather than borrowing plan defaults", () => {
  const partial = { sha: candidate.sha, exitCode: 0, note: "纸张分拣备注勿展开" };
  const html = show(job({ baseline, candidate: partial }, {
    binding: { treeSha: "e".repeat(40) }, policy: { harnessDigest: "f".repeat(64) },
  }));
  const [, side] = halves(html);
  assert.ok(side.includes(candidate.sha));
  assert.match(side, /(?:退出(?:状态)?码|exitCode)[：:\s]*0\b/i);
  assert.match(side, /本次未提供/);
  for (const value of [baseline.tree, baseline.harnessDigest, "e".repeat(40), "f".repeat(64), partial.note]) {
    assert.ok(!side.includes(value));
  }
  assert.doesNotMatch(side, /当前门禁已通过|已批准发布/);
});

test("different job, ordinary job, list and unavailable detail do not project stale run records", () => {
  const data = job({ baseline, candidate });
  for (const html of [show(data, "job:paper-next"), show({ ...data, kind: "test" }), show(data, null),
    renderTrace({ job: { state: "loading" } }, { record: "job:paper-rg" })]) {
    assert.doesNotMatch(html, /基线运行|候选运行/);
    assert.ok(!html.includes(baseline.sha) && !html.includes(candidate.tree));
  }
});

test("historical zero placeholders are missing evidence, but a real identifier and exit zero remain visible", () => {
  const validTree = "0".repeat(39) + "9";
  const oldRun = { ...candidate, sha: "0".repeat(40), tree: validTree, suiteDigest: "0".repeat(64), exitCode: 0 };
  const [base, shown] = halves(show(job({ baseline, candidate: oldRun })));
  assert.ok(base.includes(baseline.sha) && shown.includes(validTree) && shown.includes(candidate.environmentDigest));
  assert.match(shown, /(?:退出(?:状态)?码|exitCode)[：:\s]*0\b/i);
  assert.doesNotMatch(shown, /\b0{40}\b|\b0{64}\b/);
  assert.match(shown, /提交 SHA[：:\s]*本次未提供/i);
  assert.match(shown, /测试套件摘要[：:\s]*本次未提供/);
});
