import assert from "node:assert/strict";
import test from "node:test";
import { renderTrace } from "../apps/console/public/v20/domains/observability/index.js";
import { createWorkspaceLoader, workspaceRequests } from "../apps/console/public/v20/app/workspace-resources.js";

const workflow = "paper-bind", selected = "workflow:" + workflow, ready = (value) => ({ state: "ready", value });
const traceId = "b".repeat(32);
const spanId = (n) => n.toString(16).padStart(16, "0");
const key = (n) => traceId + ":" + spanId(n);
function span(n) {
  return { id: "otel:" + key(n), cursor: n, traceId, spanId: spanId(n), parentSpanId: null, links: [],
    project: '["paper","fixture/paper"]', workflow, task: "paper-task", agent: "paper-agent",
    source: "otlp", stage: "paper-span", status: 0, startMs: 400, endMs: 410, partial: true };
}
function graph(first = 2) {
  const a = span(first), b = span(first + 1), c = span(first + 2), other = first + 101;
  b.parentSpanId = a.spanId; c.parentSpanId = spanId(other);
  c.links = [{ traceId, spanId: b.spanId }];
  return { nodes: [a,b,c], parents: [{ from: key(first), to: key(first + 1), kind: "parent" }],
    links: [{ from: key(first + 1), to: key(first + 2), kind: "link" }],
    missing: [{ from: key(other), to: key(first + 2), kind: "parent" }],
    cycle: false, order: [key(first),key(first + 2),key(first + 1)], completeness: "partial" };
}
const emptyGraph = () => ({ nodes: [], parents: [], links: [], missing: [], order: [], cycle: false, completeness: "partial" });
const event = (cursor) => ({ cursor, workflow, task: "paper-task", source: "worker", stage: "paper-step", state: "observed" });
function data(g, items, latest = items.at(-1)?.cursor ?? 0) {
  const cursor = items.at(-1)?.cursor ?? 0;
  return { items, graph: g, cursor, latest, visibleLatest: latest, hasMore: latest > cursor,
    graphTruncated: latest > 500, completeness: "partial", durable: true };
}
function render(d, record = selected, state = "ready", queryWorkflow = workflow) {
  return renderTrace({ trace: state === "ready" ? { ...ready(d), ...(queryWorkflow === null ? {} : { queryWorkflow }) } : { state }, profiles: ready({ enabled: false, profiles: [] }), jobs: ready({ items: [] }) }, { record });
}
const plain = (html) => html.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
const heading = /已采集\s*Span\s*关系\s*[（(]部分[）)]/i;
const limit = /(?:最近|最新|末尾|最后)[^。；]{0,24}500\s*(?:条|个)?[^。；]{0,9}事件/;
function count(text, label, n) {
  assert.match(text, new RegExp("(?:" + label + ")\\s*[：:]?\\s*" + n + "(?!\\d)", "i"));
}

test("the existing Trace event order, pagination, partial notice and read plan are unchanged", (t) => {
  const fetch = t.mock.method(globalThis, "fetch", () => assert.fail("unexpected fetch"));
  const g = graph(), d = data(g, [event(1), ...g.nodes]), copy = structuredClone(d), html = render(d);
  const cells = [...html.matchAll(/<tr\b[^>]*>([\s\S]*?)<\/tr>/g)].map((r) =>
    [...r[1].matchAll(/<td\b[^>]*>([\s\S]*?)<\/td>/g)].map((v) => plain(v[1]))).filter((r) => r[1] === "paper-task");
  assert.deepEqual(cells.map((r) => [r[0],r[2],r[3]]), d.items.map((x) => [String(x.cursor),x.stage,x.source]));
  assert.ok(cells.every((r) => r.length === 6)); assert.match(html, /已到查询末尾/);
  assert.match(html, /只显示已收到的记录，不推断额外 span/);
  assert.deepEqual(workspaceRequests({ page: "trace", record: selected }, {}).map((x) => [x.action,x.query]),
    [["autoloopRead",undefined], ["profilesRead",undefined], ["jobsRead",undefined], ["traceRead",{workflow}]]);
  assert.equal(fetch.mock.callCount(), 0); assert.deepEqual(d,copy);
});

test("a filtered partial graph reports its three span nodes and three different relationship totals, not four event rows", () => {
  const g = graph(), text = plain(render(data(g, [event(1),...g.nodes])));
  assert.match(text, heading);
  count(text, "Span\\s*节点|节点", 3); count(text, "(?:已解析)?父(?:关系|子关系|边)", 1);
  count(text, "(?:Span\\s*)?(?:链接|关联链接)|Span\\s*Link", 1);
  count(text, "未解析(?:关系|引用|边)?|缺失引用", 1);
  assert.doesNotMatch(text, /已确定根因|关键路径已确认|任务已成功|回放完成|完整因果图/);
});

test("the graph window covers recent observed events, independently of whether the event page has more", () => {
  const page = Array.from({length:200}, (_, i) => event(i + 1));
  const truncated = plain(render(data(graph(500), page, 502)));
  const inWindow = plain(render(data(graph(201), page, 203)));
  for (const text of [truncated,inWindow]) { assert.match(text, heading); assert.match(text, /只显示首批事件，还有后续记录/); count(text, "节点", 3); }
  assert.match(truncated, limit); assert.doesNotMatch(inWindow, /图[^。；]{0,12}(?:已截断|已裁剪)/);
});

test("an empty graph for an explicit filter and a missing or malformed graph are visibly different", () => {
  const empty = plain(render(data(emptyGraph(), [event(1)])));
  assert.match(empty, /本图未记录\s*Span/i);
  for (const bad of [undefined, null, { ...emptyGraph(), parents: null }, { ...emptyGraph(), links: {} }]) {
    const text = plain(render(data(bad, [event(1)])));
    assert.match(text, /(?:关系|图)[^。；]{0,20}(?:未提供|未知|不完整|无法统计)|(?:未提供|未知|无法统计)[^。；]{0,20}(?:图|关系)/);
    assert.doesNotMatch(text, /本图未记录\s*Span|节点\s*[：:]?\s*0/);
  }
});

test("an unfiltered, job or unusable filter does not present a current workflow graph or a graph of zero nodes", () => {
  const d = data(emptyGraph(), [event(1)]);
  for (const record of [null,"job:paper-job","workflow:","workflow:paper file"]) {
    const text = plain(render(d,record));
    assert.doesNotMatch(text, heading); assert.doesNotMatch(text, /本图未记录\s*Span|节点\s*[：:]?\s*0/);
  }
  for (const state of ["loading","error"]) assert.doesNotMatch(plain(render(d,selected,state)), /本图未记录\s*Span|节点\s*[：:]?\s*0/);
});

test("a graph returned by a task filter is usable, but a different ordinary workflow is not attributed to the current filter", () => {
  const g = graph(), d = data(g,[event(1),...g.nodes]);
  const byTask = plain(render(d,"workflow:paper-task","ready","paper-task"));
  assert.match(byTask, heading); count(byTask, "节点", 3);
  const stale = plain(render(d,"workflow:paper-later"));
  assert.doesNotMatch(stale, /节点\s*[：:]?\s*3|本图未记录\s*Span/);
});

test("a parent reported as resolved with an absent source node is inconsistent rather than a verified parent count", () => {
  const g = graph(), d = data(g,[event(1),...g.nodes]);
  g.parents[0] = { ...g.parents[0], from: key(97) };
  const text = plain(render(d));
  assert.match(text, /(?:关系|图)[^。；]{0,20}(?:未提供|未知|不完整|无法统计)|(?:未提供|未知|无法统计)[^。；]{0,20}(?:图|关系)/);
  assert.doesNotMatch(text, /已解析父关系\s*[：:]?\s*1|本图未记录\s*Span/);
});

test("only a ready resource bound to the current sent filter may call its empty graph empty", () => {
  const d = data(emptyGraph(), []), b = "paper-next", target = "workflow:" + b;
  const empty = /本图未记录\s*Span|节点\s*[：:]?\s*0/;
  assert.match(plain(render(d, target, "ready", b)), /本图未记录\s*Span/);
  const stale = plain(render(d, target, "ready", workflow));
  const unbound = plain(render(d, target, "ready", null));
  assert.deepEqual([empty.test(stale),empty.test(unbound)], [false,false]);
});

test("the local trace loader binds the actual query workflow, without a server echo or another read", async (t) => {
  const sent = [], response = data(emptyGraph(), []), before = structuredClone(response);
  let notify;
  const loader = createWorkspaceLoader({ api: { readExisting: async (action, options) => {
    sent.push([action, structuredClone(options.query)]);
    return response;
  } }, onChange: () => notify() });
  t.after(() => loader.dispose());
  const fetch = t.mock.method(globalThis, "fetch", () => assert.fail("unexpected fetch"));
  const bindings = [];
  for (const name of [workflow, "paper-next"]) {
    const actual = workspaceRequests({ page: "trace", record: "workflow:" + name }, {}).filter((r) => r.key === "trace");
    const completed = new Promise((resolve) => { notify = resolve; });
    loader.change(name, actual);
    assert.equal(loader.state().trace.state, "loading");
    await completed;
    const result = loader.state().trace;
    assert.equal(result.state, "ready"); assert.deepEqual(result.value, response);
    bindings.push(result.queryWorkflow);
  }
  assert.deepEqual(sent, [["traceRead",{workflow}], ["traceRead",{workflow:"paper-next"}]]);
  assert.equal(fetch.mock.callCount(), 0); assert.deepEqual(response, before);
  assert.deepEqual(bindings, [workflow,"paper-next"]);
});

test("resolved links and unresolved references require endpoint membership consistent with the returned nodes", () => {
  for (const [array, side, replacement] of [
    ["links","from",key(97)], ["links","to",key(97)], ["parents","to",key(97)],
    ["missing","to",key(97)], ["missing","from",key(2)],
  ]) {
    const g = graph(); g[array][0] = { ...g[array][0], [side]: replacement };
    const text = plain(render(data(g, [event(1),...g.nodes])));
    assert.match(text, /(?:关系|图)[^。；]{0,20}(?:未提供|未知|不完整|无法统计)|(?:未提供|未知|无法统计)[^。；]{0,20}(?:图|关系)/);
    assert.doesNotMatch(text, /已解析父关系\s*[：:]?\s*\d|本图未记录\s*Span/);
  }
});
