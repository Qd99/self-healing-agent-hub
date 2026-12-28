import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { renderHealing } from "../apps/console/public/v20/domains/healing/index.js";
import { workspaceRequests } from "../apps/console/public/v20/app/workspace-resources.js";
import { formatTime } from "../apps/console/public/v20/shared/view.js";

const sha = (value) => createHash("sha256").update(value).digest("hex");
const at1 = "2026-02-11T01:02:03.000Z", at2 = "2026-02-13T04:05:06.000Z";
const at3 = "2026-02-15T07:08:09.000Z", unrelated = "2026-03-20T06:00:00.000Z";
const href = (id) => "#tasks?task=" + id;
function entry(id, count, firstSeenAt, lastSeenAt) {
  const generation = "paper-" + id, buildNumber = 17, baseUrl = "https://paper.invalid";
  const sourceId = "paper-source-" + id, eventId = sha(JSON.stringify({ baseUrl, jobSegments: ["paper"], generation, buildNumber }));
  const commitSha = "a".repeat(40), result = "FAILURE";
  const source = { kind: "jenkins", sourceId, eventId, generation, jobName: "paper", buildNumber,
    buildUrl: baseUrl + "/job/paper/17/", repo: "fixture/paper", branch: "main", commitSha, result, observedAt: firstSeenAt };
  const fingerprint = sha(JSON.stringify({ command: "jenkins.failure.v1", payload: { commitSha, eventId, result, sourceId } }));
  return {
    task: { id, type: "ci-failure", payload: { repo: source.repo, branch: source.branch, files: [],
      errorDetails: { message: "不应显示的纸样日志" }, context: { source, commitSha, ciJobUrl: source.buildUrl, retryCount: 0 } } },
    title: "纸样构建", status: { taskId: id, status: "pending", updatedAt: unrelated },
    reconciliation: { status: "required" }, triggerEvent: { count, fingerprint, firstSeenAt, lastSeenAt },
  };
}
const render = (tasks) => renderHealing({ tasks }, { taskHref: href });
function row(html, id) {
  const matches = [...html.matchAll(/<tr\b[^>]*>([\s\S]*?)<\/tr>/g)].filter((m) => m[1].includes('href="' + href(id) + '"'));
  assert.equal(matches.length, 1, "one row for " + id);
  return matches[0][1].replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
}
function count(n) { return new RegExp("本来源已记录\\s*" + n + "\\s*次投递\\s*[（(]含首次[）)]"); }
function noPrivateOrConclusions(html, entries) {
  assert.doesNotMatch(html, /paper\.invalid|不应显示的纸样日志|已复发|故障已恢复|修复已成功/);
  for (const item of entries) if (item.triggerEvent?.fingerprint) assert.ok(!html.includes(item.triggerEvent.fingerprint));
}
const timeShown = (text, iso) => text.includes(iso) || text.includes(formatTime(iso));

test("healing list, order and external status remain read-only and keep the existing hundred-row boundary", (t) => {
  const fetch = t.mock.method(globalThis, "fetch", () => assert.fail("unexpected fetch"));
  const tasks = Array.from({length: 101}, (_, i) => entry("paper-" + i, 1, at1, at1));
  const before = structuredClone(tasks), html = render(tasks);
  for (const label of ["任务", "类型", "当前状态", "外部结果"]) assert.ok(html.includes(">" + label + "</th>"));
  assert.deepEqual([...html.matchAll(/href="#tasks\?task=(paper-\d+)"/g)].map((m) => m[1]), tasks.slice(0, 100).map((x) => x.task.id));
  assert.match(row(html, "paper-0"), /pending.*required/);
  const emptySnapshot = render([]);
  assert.match(emptySnapshot, /没有任务记录|没有已登记任务|暂无任务记录/);
  assert.match(emptySnapshot, /无法核对|未提供.*关联|无法核实|未核验/);
  assert.doesNotMatch(emptySnapshot, /当前项目没有修复任务/);
  assert.deepEqual(workspaceRequests({ page: "healing" }, {}).map((x) => x.action), ["autoloopRead"]);
  assert.deepEqual(tasks, before); assert.equal(fetch.mock.callCount(), 0);
  noPrivateOrConclusions(html, tasks);
});

test("delivery totals count the first observation and are not grouped by the shared build title or number", () => {
  const one = entry("paper-one", 1, at1, at1), three = entry("paper-three", 3, at2, at3);
  const html = render([one, three]), a = row(html, one.task.id), b = row(html, three.task.id);
  assert.match(a, count(1)); assert.match(b, count(3));
  assert.doesNotMatch(a, count(3)); assert.doesNotMatch(b, count(1));
  assert.doesNotMatch(html, /已重复投递\s*3\s*次|已执行\s*3\s*次|复发\s*3\s*次/);
  noPrivateOrConclusions(html, [one, three]);
});

test("first and last source observations are visibly distinguished and belong only to the selected row", () => {
  const a = entry("paper-first", 3, at1, at2), b = entry("paper-later", 1, at3, at3);
  const html = render([a,b]), first = row(html,a.task.id), second = row(html,b.task.id);
  const start = first.replace(/含首次/g, "含首项").indexOf("首次"), finish = first.search(/最近|最后|末次/);
  assert.ok(start >= 0 && finish > start, "distinct first and latest observation labels");
  assert.ok(timeShown(first.slice(start,finish), at1)); assert.ok(timeShown(first.slice(finish), at2));
  assert.ok(!timeShown(first, at3) && !timeShown(first, unrelated));
  assert.ok(timeShown(second, at3) && !timeShown(second, at1) && !timeShown(second, at2));
  noPrivateOrConclusions(html, [a,b]);
});

test("a retry child and another provider never inherit the original Jenkins observation receipt", () => {
  const parent = entry("paper-original", 3, at1, at2);
  const child = structuredClone(parent); child.task.id = "paper-retry"; child.status.taskId = child.task.id;
  child.task.payload.context.retryOf = parent.task.id; child.task.payload.context.retryCount = 1; delete child.triggerEvent;
  const other = entry("paper-manual", 3, at1, at2); other.task.payload.context.source.kind = "manual";
  const html = render([parent, child, other]);
  for (const item of [child,other]) {
    const text = row(html, item.task.id);
    assert.doesNotMatch(text, /本来源已记录\s*\d+\s*次投递/);
    assert.ok(!timeShown(text, at1) && !timeShown(text, at2));
  }
  noPrivateOrConclusions(html, [parent,child,other]);
});

test("older records with no receipt and invalid counts do not become zero, one or the other row's total", () => {
  const known = entry("paper-known", 3, at1, at2);
  for (const value of [undefined, 0, -1, 1.5, "3", Number.MAX_SAFE_INTEGER + 1]) {
    const old = entry("paper-old", 1, at3, at3);
    if (value === undefined) delete old.triggerEvent;
    else old.triggerEvent.count = value;
    const html = render([known,old]), text = row(html,old.task.id);
    assert.doesNotMatch(text, /本来源已记录\s*[-+]?\d+(?:\.\d+)?\s*次投递/);
    assert.ok(!timeShown(text,at1) && !timeShown(text,at2));
    noPrivateOrConclusions(html,[known,old]);
  }
});

test("a contradictory source binding or reversed observation interval is not presented as a valid receipt", () => {
  const good = entry("paper-control", 1, at1, at1);
  const changedSource = entry("paper-changed", 3, at1, at3);
  changedSource.task.payload.context.commitSha = "b".repeat(40);
  const changedFirst = entry("paper-old-first", 3, at1, at3);
  changedFirst.triggerEvent.firstSeenAt = at2;
  const reversed = entry("paper-reversed", 3, at2, at1);
  const rows = [good, changedSource, changedFirst, reversed], html = render(rows);
  assert.match(row(html, good.task.id), count(1));
  for (const item of rows.slice(1)) {
    const text = row(html, item.task.id);
    assert.match(text, /未提供|未知|不能确认|无法确认/);
    assert.doesNotMatch(text, /本来源已记录\s*\d+\s*次投递/);
    for (const t of [at1, at2, at3]) assert.ok(!timeShown(text,t));
  }
  noPrivateOrConclusions(html,rows);
});

test("a real leap day is observed but an impossible latest date cannot roll into March", () => {
  const leap = "2024-02-29T01:00:00.000Z", invalid = "2026-02-30T01:00:00.000Z";
  const good = entry("paper-leap", 1, leap, leap), bad = entry("paper-no-feb30", 3, at1, invalid);
  const html = render([good,bad]), valid = row(html, good.task.id), missing = row(html, bad.task.id);
  assert.match(valid, count(1)); assert.ok(timeShown(valid, leap));
  assert.match(missing, /未提供|未知|不能确认|无法确认/);
  assert.doesNotMatch(missing, /本来源已记录\s*\d+\s*次投递/);
  assert.ok(!timeShown(missing, at1) && !timeShown(missing, "2026-03-02T01:00:00.000Z"));
  assert.ok(!missing.includes(invalid));
});
