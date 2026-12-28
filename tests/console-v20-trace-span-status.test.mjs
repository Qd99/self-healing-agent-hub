import assert from "node:assert/strict";
import test from "node:test";
import { renderTrace } from "../apps/console/public/v20/domains/observability/index.js";
import { workspaceRequests } from "../apps/console/public/v20/app/workspace-resources.js";

const ready = (value) => ({ state: "ready", value });
const base = (cursor, source) => ({
  cursor, source, workflow: "paper-workflow", task: "paper-task", stage: "paper-stage",
  receivedAt: "2026-02-12T03:04:05.000Z",
});
function span(cursor, status) {
  const traceId = "a".repeat(32), spanId = cursor.toString(16).padStart(16, "0");
  const event = { ...base(cursor, "otlp"), id: "otel:" + traceId + ":" + spanId, traceId, spanId,
    parentSpanId: null, links: [], agent: "paper-service", startMs: 400, endMs: 450, partial: true };
  return status === undefined ? event : { ...event, status };
}
function render(items, hasMore = false) {
  const cursor = items.at(-1)?.cursor ?? 0;
  return renderTrace({
    jobs: ready({ items: [] }), profiles: ready({ enabled: false, profiles: [] }),
    trace: ready({ items, cursor, latest: cursor, visibleLatest: cursor, hasMore, completeness: "partial", durable: true }),
  }, { record: "workflow:paper-workflow" });
}
const plain = (markup) => markup.replace(/<[^>]+>/g, "").trim();
function rows(html) {
  return [...html.matchAll(/<tr\b[^>]*>([\s\S]*?)<\/tr>/g)]
    .map((r) => [...r[1].matchAll(/<td\b[^>]*>([\s\S]*?)<\/td>/g)].map((cell) => plain(cell[1])))
    .filter((r) => r.length && r[1] === "paper-task");
}
const normalized = (label) => label.replace(/\s+/g, "").replace(/[:()]/g, (char) => ({ ":": "：", "(": "（", ")": "）" })[char]);
function labels(html) { return rows(html).map((r) => normalized(r[4])); }

test("trace table order and controls stay read-only with the existing partial-page and empty messages", (t) => {
  const fetch = t.mock.method(globalThis, "fetch", () => assert.fail("unexpected fetch"));
  const items = [span(7, 1), { ...base(8, "worker"), state: "observed" }, span(9, 2)], before = structuredClone(items);
  const html = render(items, true), result = rows(html);
  assert.ok(result.every((r) => r.length === 6));
  assert.deepEqual(result.map((r) => r.slice(0, 4)), items.map((x) => [String(x.cursor), x.task, x.stage, x.source]));
  assert.match(html, /只显示首批事件，还有后续记录/); assert.match(html, /只显示已收到的记录，不推断额外 span/);
  assert.match(render([]), /没有已采集事件/); assert.match(render(items), /已到查询末尾/);
  assert.deepEqual(workspaceRequests({ page: "trace", record: "workflow:paper-workflow" }, {}).map((x) => [x.action, x.query]),
    [["autoloopRead", undefined], ["profilesRead", undefined], ["jobsRead", undefined], ["traceRead", { workflow: "paper-workflow" }]]);
  assert.equal(fetch.mock.callCount(), 0); assert.deepEqual(items, before);
});

test("status cells for the three stored numeric span codes use OTLP semantics, not task outcomes", () => {
  const html = render([span(31, 2), span(32, 1), span(33, 0)]);
  assert.deepEqual(labels(html), ["Span：错误（ERROR）", "Span：正常（OK）", "Span：未设置（UNSET）"]);
  assert.doesNotMatch(html, /任务已成功|任务已失败|已通过质量门禁/);
});

test("unset is distinct from absent and malformed span codes; neither adjacent events nor state supplies a code", () => {
  const inputs = [0, undefined, null, "1", 3, -1, { code: 1 }];
  const events = inputs.map((status, i) => ({ ...span(50 + i, status), state: "paper-old-state" }));
  const html = render(events);
  assert.deepEqual(labels(html), ["Span：未设置（UNSET）", ...inputs.slice(1).map(() => "Span：未知")]);
  assert.doesNotMatch(html, /paper-old-state|\[object Object\]/);
});

test("worker and Hub events retain their own states even if other rows have the same task and stage", () => {
  const events = [{ ...base(81, "worker"), state: "observed", status: 2 }, { ...base(82, "hub"), state: "selected", status: 1 },
    { ...base(83, "worker"), status: 0 }];
  assert.deepEqual(labels(render(events)), ["observed", "selected", "未提供"]);
});

test("a mixed page binds each result to its own source and cursor, not the shared stage name", () => {
  const events = [span(91, 1), { ...base(92, "hub"), state: "selected" }, span(93), span(94, 2)];
  const visible = rows(render(events));
  assert.deepEqual(visible.map((cells) => [cells[0], cells[3], normalized(cells[4])]), [
    ["91", "otlp", "Span：正常（OK）"], ["92", "hub", "selected"], ["93", "otlp", "Span：未知"], ["94", "otlp", "Span：错误（ERROR）"],
  ]);
});
