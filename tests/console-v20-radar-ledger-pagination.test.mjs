import assert from "node:assert/strict";
import test from "node:test";
import { createHash } from "node:crypto";
import { renderRadar } from "../apps/console/public/v20/domains/analysis/index.js";
import { parseRoute } from "../apps/console/public/v20/app/routes.js";
import { createWorkspaceLoader, workspaceRequests } from "../apps/console/public/v20/app/workspace-resources.js";
import { formatTime } from "../apps/console/public/v20/shared/view.js";

const hash = (x) => createHash("sha256").update(JSON.stringify(x)).digest("hex");
const items = Array.from({length:21}, (_, i) => {
  const payload = { title: "本地纸样 " + i, sourceUrl: "https://paper.invalid/" + i, sourceVersion: "v1",
    baselineSha: "b".repeat(40), summary: "纸样摘要", decision: "candidate", reason: "仅供校对", issueNumber: null };
  return { key: hash([payload.sourceUrl,payload.sourceVersion]), kind: "radar", project: '["paper","fixture/paper"]',
    version: i === 20 ? 3 : 1, actor: "paper-editor-" + i,
    at: new Date(Date.parse("2026-02-22T02:00:00Z") - i*60000).toISOString(), payload, digest: hash(payload) };
});
const ready = (value) => ({ state:"ready", value });
const first = { items:items.slice(0,20), page:1, pageSize:20, pageCount:2, total:21, history:false };
const last = { ...first, items:items.slice(20), page:2 };
const render = (page, currentPage = 1, sentPage = 1) => renderRadar({
  radar: { ...ready(page), ...(sentPage === null ? {} : { requestedRecordPage: sentPage }) },
}, currentPage);
const plain = (x) => x.replace(/<[^>]*>/g," ").replace(/\s+/g," ").trim();
function links(html) {
  return [...html.matchAll(/<a\b[^>]*\bhref="([^"]+)"[^>]*>([\s\S]*?)<\/a>/g)]
    .map((x) => ({ href:x[1], label:plain(x[2]) }));
}
function readPlan(href) {
  const route = parseRoute(href); assert.equal(route.page,"radar");
  return workspaceRequests(route,{}).map((x) => [x.key,x.action,x.query]);
}
const expectedPlan = (page) => [["radar","recordsRead",{ kind:"radar", page }]];
function cells(html) {
  return [...html.matchAll(/<tr\b[^>]*>([\s\S]*?)<\/tr>/g)].map((x) =>
    [...x[1].matchAll(/<td\b[^>]*>([\s\S]*?)<\/td>/g)].map((m) => plain(m[1]))).filter((r) => r.length);
}
function assertPrevOnly(html) {
  const nav = links(html);
  assert.equal(nav.length,1,"only the previous page is reachable from the last page");
  assert.match(nav[0].label,/上一页/); assert.match(nav[0].href,/^#radar(?:\?record=1)?$/);
  assert.deepEqual(readPlan(nav[0].href),expectedPlan(1));
}

test("ledger metadata, row order, source time and old read-only route are preserved without any fetch", (t) => {
  const fetch=t.mock.method(globalThis,"fetch",()=>assert.fail("unexpected fetch"));
  const before=structuredClone(first), html=render(first);
  for (const h of ["键","版本","操作者","时间"]) assert.ok(html.includes(">"+h+"</th>"));
  assert.deepEqual(cells(html),first.items.map((r) => [r.key,String(r.version),r.actor,formatTime(r.at)]));
  assert.match(plain(html), /第\s*1\s*页\s*\/\s*2\s*·\s*共\s*21\s*项/);
  assert.match(html,/当前只读/); assert.doesNotMatch(html,/全部历史版本|paper\.invalid/);
  assert.deepEqual(readPlan("#radar"),expectedPlan(1)); assert.deepEqual(readPlan("#radar?record=2"),expectedPlan(2));
  assert.equal(fetch.mock.callCount(),0); assert.deepEqual(first,before);
});

test("the first of two server pages offers the existing second-page deep link and no previous link", () => {
  const nav=links(render(first));
  assert.deepEqual(nav.map((x)=>x.href),["#radar?record=2"]);
  assert.match(nav[0].label,/下一页/); assert.deepEqual(readPlan(nav[0].href),expectedPlan(2));
});

test("the last page shows only the remaining current ledger row and links back to the first page", () => {
  const html=render(last, 2, 2), r=items[20];
  assert.deepEqual(cells(html),[[r.key,"3",r.actor,formatTime(r.at)]]);
  assert.ok(!html.includes(items[0].key)); assert.match(plain(html),/第\s*2\s*页\s*\/\s*2\s*·\s*共\s*21\s*项/);
  assertPrevOnly(html);
});

test("a deep link past the end uses the returned canonical page for navigation, not the requested number", () => {
  const href="#radar?record=8", [request] = workspaceRequests(parseRoute(href),{});
  assert.deepEqual(request.query,{kind:"radar",page:8});
  // The real list clamps min(requested, pageCount); its page=2 response, not 8, is authoritative.
  const html=render(last, 8, request.query.page);
  assertPrevOnly(html); assert.doesNotMatch(html,/href="#radar\?record=(?:7|9)"/);
});

test("single-page, empty, loading and unavailable sources have no fictitious paging controls", () => {
  const single={...first,items:[items[0]],total:1,pageCount:1};
  const zero={...single,items:[],total:0};
  assert.match(render(zero),/没有雷达记录/);
  for (const html of [render(single),render(zero),renderRadar({radar:{state:"loading"}}),renderRadar({radar:{state:"error"}})])
    assert.deepEqual(links(html),[]);
  assert.match(renderRadar({radar:{state:"error"}}),/读取失败/);
});

test("the pager needs the currently requested page, the read-time binding and the server's canonical returned page to agree", () => {
  assertPrevOnly(render(last, 8, 8));
  assert.deepEqual(links(render(first, 1, 1)).map((x) => x.href), ["#radar?record=2"]);
  const cases = [
    ["previous first-page resource while route already selects page 2", first, 2, 1],
    ["unbound ready data", last, 2, null],
    ["requested page 8 cannot legitimately normalize to page 1 of 2", first, 8, 8],
    ["unsolicited page 2 of 2 for a first-page request", last, 1, 1],
  ];
  for (const [reason, page, route, sent] of cases) assert.deepEqual(links(render(page, route, sent)), [], reason);
});

test("a current-key ledger with duplicate or absent identities does not invent paging, dedup rows, or declare empty", () => {
  for (const identity of [first.items[0].key, undefined, " ", 17]) {
    const page = structuredClone(first);
    page.items[1].key = identity;
    page.items[1].version = page.items[0].version + 1;
    const html = render(page, 1, 1);
    assert.equal(cells(html).length, 20, "do not silently discard a displayed entry");
    assert.doesNotMatch(html, /没有雷达记录/);
    assert.deepEqual(links(html), [], "current record keys must be unique, nonempty strings");
  }
});

test("each local ready Radar resource records the actual sent page, not the later route or normalized response page", async (t) => {
  const fetch = t.mock.method(globalThis, "fetch", () => assert.fail("unexpected fetch"));
  const sent = [], observed = [], before = [structuredClone(first),structuredClone(last)];
  let notify, release;
  const hold = new Promise((resolve) => { release=resolve; });
  const loader = createWorkspaceLoader({ api: { readExisting: async (action,{query}) => {
    sent.push([action,structuredClone(query)]);
    if (query.page === 8) await hold;
    return query.page === 1 ? first : last;
  } }, onChange: () => notify() });
  t.after(() => { release(); loader.dispose(); });
  const begin = (page) => {
    const route = parseRoute(page === 1 ? "#radar" : "#radar?record=" + page);
    const done = new Promise((resolve) => { notify=resolve; });
    loader.change(page, workspaceRequests(route, {})); return done;
  };
  await begin(1);
  const saved = loader.state().radar; observed.push(saved.requestedRecordPage);
  assert.equal(saved.state, "ready"); assert.deepEqual(saved.value,first);
  const done = begin(8);
  assert.equal(loader.state().radar.state,"loading");
  const oldNavigation = links(renderRadar({radar:saved},8));
  release(); await done;
  const corrected = loader.state().radar; observed.push(corrected.requestedRecordPage);
  assert.equal(corrected.state,"ready"); assert.deepEqual(corrected.value,last);
  assert.deepEqual(sent,[["recordsRead",{kind:"radar",page:1}],["recordsRead",{kind:"radar",page:8}]]);
  assert.equal(fetch.mock.callCount(),0); assert.deepEqual([first,last],before);
  assert.deepEqual({observed, oldNavigation},{observed:[1,8],oldNavigation:[]});
  assertPrevOnly(renderRadar({radar:corrected},8));
});
