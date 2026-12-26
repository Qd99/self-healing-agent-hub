import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { setImmediate as settled } from "node:timers/promises";
import test from "node:test";
import { mountConsole } from "../apps/console/public/v20/app/main.js";
import { createV20Client } from "../apps/console/public/v20/api/client.js";
import { deferred, json, memoryStorage, snapshot } from "../apps/console/test/helpers/snapshot.mjs";
import { appendWorkbenchRecord, listWorkbenchRecords } from "../apps/healing-hub/src/workbench-records.mjs";

const project = { id: "qa", repo: "qa/requirements", defaultBranch: "main" };
const at = "2026-12-26T08:00:00.000Z";
const baselineSha = "a".repeat(40);
const oldBaseline = "b".repeat(40);
const digest = (value) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const item = (number = 17, changes = {}) => {
  const row = { number, kind: "issue", title: `Requirement ${number}`, body: "Actual acceptance criteria", state: "open", labels: ["review/已通过", "agent/auto-dev"], baselineSha, bodyTruncated: false, bodyRedacted: false, ...changes };
  return { contractHash: digest([row.title, row.body, row.state]), ...row };
};
const detail = (number, row = item(number)) => ({ item: row, comments: [], page: 1, hasMore: false, source: "github", observedAt: at, sync: { sourceInstanceId: `github:${project.repo}`, scope: "single-page", observedAt: at, rateLimit: null } });
const href = (record) => `#requirements?record=${encodeURIComponent(record)}`;
const fixture = () => {
  const state = { workbenchRecords: [] };
  let sequence = 0;
  const record = (row, role, verdict, note, expectedVersion = 0, proj = project) => appendWorkbenchRecord(state, proj, {
    kind: "review", expectedVersion,
    payload: { issueNumber: row.number, contractHash: row.contractHash, baselineSha: row.baselineSha, role, verdict, note },
  }, "One human operator", new Date(Date.parse(at) + sequence++ * 1000).toISOString()).value.record;
  const staleBody = record(item(17, { body: "An older version" }), "product", "pass", "OLD-BODY-OPINION");
  const staleBase = record(item(17, { baselineSha: oldBaseline }), "testing", "pass", "OLD-BASE-OPINION");
  record(item(), "product", "pass", "SUPERSEDED-OPINION");
  const current = record(item(), "product", "changes-required", "CURRENT-PRODUCT <revision>", 1);
  record(item(), "development", "pass", "CURRENT-DEVELOPMENT");
  record(item(), "testing", "pass", "CURRENT-TESTING");
  const otherIssue = record(item(18), "product", "blocked", "SECOND-ISSUE-OPINION");
  const foreign = record(item(), "product", "pass", "OTHER-PROJECT-OPINION", 0, { ...project, id: "another-project" });
  const otherRepo = record(item(), "product", "pass", "OTHER-REPO-OPINION", 0, { ...project, repo: "qa/other" });
  return { state, record, current, staleBody, staleBase, foreign, otherIssue, otherRepo };
};
const events = () => {
  const handlers = new Map();
  return {
    addEventListener(name, fn) { handlers.set(name, fn); },
    removeEventListener(name) { handlers.delete(name); },
    fire(name, target) { return handlers.get(name)?.({ target, preventDefault() {} }); },
  };
};
async function mounted(t, { route = "issues:open:1:17:1", records = fixture(), readDetail, readLedger, readSnapshot } = {}) {
  const requests = [];
  const snap = snapshot({ project, auth: { required: true, actor: "One human operator" } });
  let snapshotReply = readSnapshot ?? (() => json(snap));
  const root = { ...events(), innerHTML: "", ownerDocument: { activeElement: null, documentElement: { dataset: {} }, getElementById: () => null }, querySelector: () => null, querySelectorAll: () => [], contains: () => false };
  const dialog = { ...events(), innerHTML: "", open: false, showModal() { this.open = true; }, close() { this.open = false; } };
  const host = { ...events(), location: { hash: href(route) }, localStorage: memoryStorage(), matchMedia: () => ({ matches: false }) };
  const api = createV20Client({ fetch: async (path, init) => {
    const { pathname, searchParams } = new URL(path, "http://fixture.invalid");
    const query = Object.fromEntries(searchParams);
    requests.push({ method: init.method, path: pathname, query });
    assert.equal(init.method, "GET", "requirements evidence must be read-only");
    if (pathname.endsWith("/snapshot")) return snapshotReply();
    if (/\/github-(issues|prs)$/.test(pathname)) return json({ items: [], page: 1, hasMore: false });
    if (/\/github-(issue|pr)$/.test(pathname)) {
      const number = Number(query.number);
      const fallback = () => ({ ...detail(number, item(number, pathname.endsWith("/pr") ? { kind: "pr", headSha: baselineSha } : {})), page: Number(query.page || 1) });
      return readDetail ? readDetail(number, fallback) : json(fallback());
    }
    if (pathname.endsWith("/records")) {
      const actual = () => listWorkbenchRecords(records.state.workbenchRecords, project, {
        kind: query.kind, issueNumber: Number(query.issueNumber), history: query.history === "1", page: Number(query.page || 1), pageSize: Number(query.pageSize || 20), ...(query.contractHash ? { contractHash: query.contractHash } : {}), ...(query.baselineSha ? { baselineSha: query.baselineSha } : {}),
      });
      return readLedger ? readLedger(query, actual) : json(actual());
    }
    assert.fail(`unexpected read ${pathname}`);
  } });
  const app = mountConsole({ root, detailDialog: dialog, host, api, storage: memoryStorage() });
  t.after(() => app.dispose());
  const idle = async () => { await settled(); await settled(); };
  await app.ready;
  await idle();
  return {
    requests, snap, idle, html: () => root.innerHTML,
    ledger: () => requests.filter((r) => r.path.endsWith("/records")).map((r) => r.query),
    select: async (next) => { host.location.hash = href(next); host.fire("hashchange"); await idle(); },
    setSnapshot: (next) => { snapshotReply = next; },
    refresh: () => root.fire("click", { closest: (s) => s === "[data-action]" ? { dataset: { action: "refresh" } } : null }),
  };
}
const currentRead = (q) => q.history !== "1";
const noWrites = (h) => assert.ok(h.requests.every((r) => r.method === "GET"));
const text = (html) => html.replace(/<[^>]*>/g, " ").replace(/\s+/g, " ");
const uncertain = /未核验|未核对|暂不可核对|未完整|不完整|无法核对|无法确认|未确认|读取失败|无权读取/;
const currentOpinion = /CURRENT-PRODUCT/;

function evidenceSections(html) {
  const current = html.indexOf("<h2>当前本地角色记录</h2>"), history = html.indexOf("<h2>历史记录</h2>");
  assert.ok(current >= 0 && history > current, "current and historical observations must have distinct labels");
  return { current: text(html.slice(current, history)), history: text(html.slice(history)) };
}

test("control: the mounted workspace accepts ordinary synthetic Issue detail and stays read-only", async (t) => {
  const h = await mounted(t);
  assert.ok(h.requests.some((r) => r.path.endsWith("/github-issue") && r.query.number === "17"));
  assert.match(h.html(), /Requirement 17/);
  assert.match(h.html(), /Actual acceptance criteria/);
  noWrites(h);
});

test("selected Issue reads history, then exact recorded decisions only after detail arrives", async (t) => {
  const pending = deferred();
  t.after(() => pending.resolve(json(detail(17))));
  const h = await mounted(t, { readDetail: () => pending.promise });
  assert.ok(h.ledger().some((q) => q.history === "1" && q.issueNumber === "17" && q.kind === "review"));
  assert.ok(!h.ledger().some(currentRead), "a current read needs the observed Issue version first");
  pending.resolve(json(detail(17)));
  await h.idle();
  assert.ok(h.ledger().some((q) => currentRead(q) && q.kind === "review" && q.issueNumber === "17" && q.contractHash === item().contractHash && q.baselineSha === baselineSha));
  const { current, history } = evidenceSections(h.html());
  assert.match(current, currentOpinion);
  assert.match(current, /要求修改|需修改|changes-required/);
  assert.match(current, /CURRENT-DEVELOPMENT/);
  assert.match(current, /CURRENT-TESTING/);
  assert.doesNotMatch(current, /SUPERSEDED-OPINION|OLD-BODY-OPINION|OLD-BASE-OPINION/);
  for (const note of ["SUPERSEDED-OPINION", "OLD-BODY-OPINION", "OLD-BASE-OPINION"]) assert.ok(history.includes(note), note);
  assert.match(history, /陈旧|过期|旧版本/);
  assert.doesNotMatch(h.html(), /OTHER-PROJECT-OPINION|SECOND-ISSUE-OPINION|<revision>/);
  assert.match(h.html(), /&lt;revision&gt;/);
  assert.match(text(h.html()), /独立评审/);
  assert.match(text(h.html()), /不[^。]{0,40}授权/);
  assert.match(text(h.html()), /同一[^。]{0,40}(?:身份|主体|操作者)/);
  assert.match(text(h.html()), /review\/已通过/);
  assert.match(text(h.html()), /agent\/auto-dev/);
  noWrites(h);
});

test("incomplete or mismatched Issue detail never supplies the arguments for a current review read", async (t) => {
  for (const [name, change] of [
    ["truncated", (d) => { d.item.bodyTruncated = true; }],
    ["redacted", (d) => { d.item.bodyRedacted = true; }],
    ["missing flags", (d) => { delete d.item.bodyTruncated; }],
    ["closed", (d) => { d.item.state = "closed"; }],
    ["missing body hash", (d) => { delete d.item.contractHash; }],
    ["missing baseline", (d) => { d.item.baselineSha = null; }],
    ["other issue", (d) => { d.item.number = 18; }],
    ["other repository", (d) => { d.sync.sourceInstanceId = "github:other/repository"; }],
    ["non-Issue detail", (d) => { d.item.kind = "pr"; }],
  ]) {
    await t.test(name, async (sub) => {
      const h = await mounted(sub, { readDetail(number, fallback) { const d = fallback(); change(d); return json(d); } });
      assert.ok(h.ledger().some((q) => q.history === "1"));
      assert.ok(!h.ledger().some(currentRead), "detail mismatch cannot be current");
      assert.match(text(h.html()), uncertain);
      noWrites(h);
    });
  }
});

test("partial, failed and foreign current-record results are not reported as a complete read or missing roles", async (t) => {
  for (const [name, override] of [
    ["partial page", (_q, actual) => { const data = actual(); return json({ ...data, items: data.items.slice(0, 1), pageSize: 1, pageCount: 3 }); }],
    ["failed read", () => json({ code: "READ_FAILED" }, 503)],
    ["forbidden", () => json({ code: "FORBIDDEN" }, 403)],
    ["other project", (_q, actual, rows) => json({ ...actual(), items: [rows.foreign], total: 1, pageCount: 1 })],
    ["other repo", (_q, actual, rows) => json({ ...actual(), items: [rows.otherRepo], total: 1, pageCount: 1 })],
    ["other issue", (_q, actual, rows) => json({ ...actual(), items: [rows.otherIssue], total: 1, pageCount: 1 })],
    ["old body", (_q, actual, rows) => json({ ...actual(), items: [rows.staleBody], total: 1, pageCount: 1 })],
    ["old baseline", (_q, actual, rows) => json({ ...actual(), items: [rows.staleBase], total: 1, pageCount: 1 })],
  ]) {
    await t.test(name, async (sub) => {
      const records = fixture();
      const h = await mounted(sub, { records, readLedger(q, actual) { return currentRead(q) ? override(q, actual, records) : json(actual()); } });
      assert.ok(h.ledger().some(currentRead), "read attempted with valid selected version");
      const { current } = evidenceSections(h.html());
      assert.match(current, uncertain);
      assert.doesNotMatch(current, /未记录|OTHER-PROJECT-OPINION|OTHER-REPO-OPINION|SECOND-ISSUE-OPINION|OLD-BASE-OPINION|OLD-BODY-OPINION/);
      noWrites(h);
    });
  }
});

test("a genuinely empty complete current record list is distinguishable from an unavailable ledger", async (t) => {
  const h = await mounted(t, { records: { state: { workbenchRecords: [] } } });
  assert.ok(h.ledger().some(currentRead));
  const { current } = evidenceSections(h.html());
  assert.match(current, /未记录|无记录|暂无记录/);
  assert.doesNotMatch(current, /读取失败|无权读取|未完整/);
  noWrites(h);
});

test("a failed snapshot refresh cannot keep the cached opinion labeled current, and a later fresh read restores it", async (t) => {
  const h = await mounted(t);
  assert.match(evidenceSections(h.html()).current, currentOpinion);
  const pending = deferred();
  t.after(() => pending.resolve(json({ code: "READ_FAILED" }, 503)));
  h.setSnapshot(() => pending.promise);
  const refresh = h.refresh();
  await h.idle();
  assert.match(text(h.html()), /会话快照未确认|评审记录暂不可核对/);
  assert.doesNotMatch(h.html(), currentOpinion);
  pending.resolve(json({ code: "READ_FAILED" }, 503));
  await refresh;
  await h.idle();
  assert.match(text(h.html()), /会话快照未确认|评审记录暂不可核对/);
  assert.doesNotMatch(h.html(), currentOpinion);
  h.setSnapshot(() => json(h.snap));
  await h.refresh();
  await h.idle();
  assert.match(evidenceSections(h.html()).current, currentOpinion);
  noWrites(h);
});

test("late selected Issue result is not reused after selecting another Issue or a PR", async (t) => {
  const pending = deferred();
  let finish;
  t.after(() => pending.resolve(json(finish?.() ?? { items: [] })));
  const h = await mounted(t, { readLedger(q, actual) {
    if (q.issueNumber === "17" && currentRead(q)) { finish = actual; return pending.promise; }
    return json(actual());
  } });
  assert.ok(h.ledger().some((q) => q.issueNumber === "17" && currentRead(q)));
  await h.select("issues:open:1:18:1");
  assert.match(evidenceSections(h.html()).current, /SECOND-ISSUE-OPINION/);
  pending.resolve(json(finish()));
  await h.idle();
  assert.doesNotMatch(h.html(), currentOpinion);
  assert.match(h.html(), /SECOND-ISSUE-OPINION/);
  const count = h.ledger().length;
  await h.select("prs:open:1:18:1");
  assert.equal(h.ledger().length, count, "no Issue review reads on PR detail");
  assert.doesNotMatch(h.html(), /SECOND-ISSUE-OPINION|CURRENT-PRODUCT/);
  await h.select("issues:open:1");
  assert.equal(h.ledger().length, count, "no Issue review reads without selection");
  noWrites(h);
});

test("historical review page is separate from exact current records and comment page", async (t) => {
  const records = fixture();
  for (let i = 1; i <= 21; i++) records.record(item(17, { body: `Archived body ${i}` }), "product", "blocked", `ARCHIVED-OPINION-${i}`);
  const h = await mounted(t, { route: "issues:open:1:17:3:2", records });
  assert.ok(h.requests.some((r) => r.path.endsWith("/github-issue") && r.query.number === "17" && r.query.page === "3"));
  assert.ok(h.ledger().some((q) => q.history === "1" && q.page === "2"));
  assert.ok(h.ledger().some((q) => currentRead(q) && q.page === "1" && q.contractHash === item().contractHash));
  assert.match(evidenceSections(h.html()).current, currentOpinion);
  assert.match(evidenceSections(h.html()).history, /OLD-BODY-OPINION/);
  assert.doesNotMatch(evidenceSections(h.html()).current, /ARCHIVED-OPINION/);
  noWrites(h);
});


test("history observed a newer same-key decision or a missing current role: current result needs reconciliation", async (t) => {
  for (const omit of [false, true]) {
    await t.test(omit ? "missing role" : "superseded current read", async (sub) => {
      const records = fixture();
      if (!omit) records.record(item(), "product", "blocked", "NEWER-HISTORY-OPINION", 2);
      const h = await mounted(sub, { records, readLedger(q, actual) {
        const data = actual();
        if (!currentRead(q)) return json(data);
        const others = data.items.filter((row) => row.payload.role !== "product");
        const items = omit ? others : [...others, records.current];
        return json({ ...data, items, total: items.length });
      } });
      assert.ok(h.ledger().some(currentRead));
      const { current } = evidenceSections(h.html());
      assert.match(current, /不一致|刷新后核对|未核验|未确认/);
      assert.doesNotMatch(current, /未记录|CURRENT-PRODUCT/);
      noWrites(h);
    });
  }
});

test("all three pass records from one operator remain local opinions rather than independent approval", async (t) => {
  const records = fixture();
  records.record(item(), "product", "pass", "THIRD-PASS-OPINION", 2);
  const h = await mounted(t, { records });
  const { current } = evidenceSections(h.html());
  for (const note of ["THIRD-PASS-OPINION", "CURRENT-DEVELOPMENT", "CURRENT-TESTING"]) assert.ok(current.includes(note), note);
  assert.match(text(h.html()), /同一[^。]{0,40}(?:身份|主体|操作者)/);
  assert.match(text(h.html()), /不[^。]{0,40}(?:独立评审|开发[^。]{0,10}授权)/);
  assert.doesNotMatch(h.html(), /<(?:button|form)[^>]*(?:data-command|data-action)="(?:review|authorize|register)/i);
  noWrites(h);
});

for (const field of ["role", "verdict", "at"]) {
  test(`malformed JSON review ${field} remains a local read failure`, async (t) => {
    const h = await mounted(t, { readLedger(q, actual) {
      const data = actual();
      if (currentRead(q)) {
        const row = structuredClone(data.items[0]);
        (field === "at" ? row : row.payload)[field] = { toString: null };
        return json({ ...data, items: [row], total: 1 });
      }
      return json(data);
    } });
    assert.ok(h.ledger().some(currentRead));
    const { current } = evidenceSections(h.html());
    assert.match(current, /读取失败/);
    assert.doesNotMatch(current, /未记录|CURRENT-PRODUCT|CURRENT-DEVELOPMENT|CURRENT-TESTING/);
    noWrites(h);
  });
}

for (const [name, labels, expected] of [
  ["absent", undefined, null],
  ["not an array", "unknown", null],
  ["empty array", [], "本次未读到标签"],
  ["blank label", [" "], "本次未读到标签"],
  ["null label", [null], "本次未读到标签"],
  ["mixed valid and blank", [" feature ", null, " ", "review/已通过"], "feature、review/已通过"],
]) {
  test(`observed Issue labels: ${name}`, async (t) => {
    const h = await mounted(t, { readDetail(_number, fallback) {
      const d = fallback();
      if (labels === undefined) delete d.item.labels;
      else d.item.labels = labels;
      return json(d);
    } });
    assert.match(evidenceSections(h.html()).current, currentOpinion);
    const line = h.html().match(/GitHub 标签（仅观察，不具授权效力）：([^<]*)/);
    assert.equal(line?.[1] ?? null, expected);
    noWrites(h);
  });
}

async function dependentReviewRead(t, reply) {
  const { createWorkspaceLoader, workspaceRequests } = await import("../apps/console/public/v20/app/workspace-resources.js");
  const { renderReviewEvidence } = await import("../apps/console/public/v20/domains/analysis/review-evidence.js");
  const reads = [], records = fixture();
  const loader = createWorkspaceLoader({ api: { readExisting(action, { query }) {
    reads.push({ action, query });
    if (action === "githubIssues") return Promise.resolve({ items: [] });
    if (action === "githubIssue") return reply();
    if (action === "recordsRead") return Promise.resolve(listWorkbenchRecords(records.state.workbenchRecords, project, { ...query, history: query.history === 1 }));
    assert.fail(`unexpected read ${action}`);
  } }, onChange() {} });
  t.after(() => loader.dispose());
  loader.change("selected", workspaceRequests({ page: "requirements", record: "issues:open:1:17:1" }, { project }));
  const idle = async () => { await settled(); await settled(); };
  await idle();
  return { idle, state: () => loader.state(), currentReads: () => reads.filter(({ action, query }) => action === "recordsRead" && !query.history), html: () => renderReviewEvidence(loader.state(), { mode: "issues", number: 17 }, project, () => "#requirements", true) };
}

for (const [name, reply, detailState, display] of [
  ["404", () => Promise.reject({ status: 404 }), "missing", /此入口未接入/],
  ["403", () => Promise.reject({ status: 403 }), "forbidden", /无权读取/],
  ["503", () => Promise.reject({ status: 503 }), "error", /读取失败/],
  ["missing detail", () => Promise.resolve(null), "missing", /此入口未接入/],
]) {
  test(`review current settles without a request on prerequisite ${name}`, async (t) => {
    const h = await dependentReviewRead(t, reply);
    assert.equal(h.state().detail.state, detailState);
    assert.equal(h.currentReads().length, 0);
    assert.match(evidenceSections(h.html()).current, display);
    assert.doesNotMatch(evidenceSections(h.html()).current, /正在读取|CURRENT-PRODUCT/);
    assert.equal(h.state().reviewCurrent.state, "missing", "unrequested dependent read is no longer pending");
  });
}

test("review current waits on a pending detail and loads once after its successful resolution", async (t) => {
  const pending = deferred();
  t.after(() => pending.resolve(detail(17)));
  const h = await dependentReviewRead(t, () => pending.promise);
  assert.equal(h.state().detail.state, "loading");
  assert.equal(h.state().reviewCurrent.state, "loading");
  assert.equal(h.currentReads().length, 0);
  pending.resolve(detail(17));
  await h.idle();
  assert.equal(h.state().reviewCurrent.state, "ready");
  assert.equal(h.currentReads().length, 1);
  assert.match(evidenceSections(h.html()).current, currentOpinion);
});
