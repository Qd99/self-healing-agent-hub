import assert from "node:assert/strict";
import test from "node:test";
import { renderTrace } from "../apps/console/public/v20/domains/observability/index.js";

const observed = "2026-05-17T01:12:21.000Z";
const row = (cursor, extra = {}) => ({
  cursor, workflow: "paper-copy", task: "paper-copy", sequence: cursor,
  source: "worker", stage: "cleanup", state: "returned", observedAt: observed, ...extra,
});
function render(items, hasMore = false) {
  return renderTrace({ trace: { state: "ready", value: {
    items, cursor: items.at(-1)?.cursor ?? 0, hasMore, durable: true, completeness: "partial",
  } } }, { record: "workflow:paper-copy" });
}
function eventTable(items) {
  const html = render(items);
  const section = html.split("<h2>已采集的执行事件</h2>")[1].split("</section>")[0];
  const [table] = section.match(/<table\b[^>]*>[\s\S]*?<\/table>/g) ?? [];
  assert.ok(table, "event table in the existing collected-events panel");
  return {
    headers: [...table.matchAll(/<th\b[^>]*>([^<]+)<\/th>/g)].map((m) => m[1]),
    cells: [...table.match(/<tbody>([\s\S]*?)<\/tbody>/)[1].matchAll(/<tr>([\s\S]*?)<\/tr>/g)]
      .map((m) => [...m[1].matchAll(/<td>([^<]*)<\/td>/g)].map((c) => c[1])),
  };
}

test("existing Trace controls, row identity, stage, state and pagination remain read-only", (t) => {
  const calls = t.mock.method(globalThis, "fetch", () => assert.fail("renderer must not fetch"));
  const items = [row(41, { receivedAt: "2026-05-17T02:33:44.000Z" })], original = structuredClone(items);
  const { headers, cells } = eventTable(items);
  assert.deepEqual(headers.slice(0, 5), ["游标", "任务", "阶段", "来源", "状态"]);
  assert.deepEqual(cells[0].slice(0, 5), ["41", "paper-copy", "cleanup", "worker", "returned"]);
  assert.equal(cells[0].length, 6);
  assert.ok(render([]).includes("没有已采集事件"));
  assert.ok(render(items, true).includes("还有后续记录"));
  assert.ok(render(items).includes('data-local="trace"'));
  assert.deepEqual(items, original);
  assert.equal(calls.mock.callCount(), 0);
});

test("the event time cell is labelled as Hub receipt and displays receipt time instead of observation time", () => {
  const { headers, cells } = eventTable([row(41, { receivedAt: "2026-05-17T02:33:44.000Z" })]);
  assert.match(cells[0][5], /10:33:44/, "02:33:44Z in the existing Beijing-time display");
  assert.doesNotMatch(cells[0][5], /09:12:21/);
  assert.deepEqual(headers, ["游标", "任务", "阶段", "来源", "状态", "Hub 接收时间"]);
});

test("missing or invalid receivedAt remains unavailable despite a usable observedAt and legacy at", () => {
  const legacy = { at: "2026-05-17T03:54:38.000Z" };
  for (const fields of [{}, { receivedAt: null }, { receivedAt: "未登记" },
    { receivedAt: "2026-02-30T10:00:00.000Z" }]) {
    const { cells } = eventTable([row(42, { ...legacy, ...fields })]);
    assert.equal(cells[0][5], "未提供");
  }
});

test("each cursor keeps its own receipt time and supplied order when stage and source are identical", () => {
  const items = [
    row(43, { receivedAt: "2026-05-17T02:58:21.000Z" }),
    row(44, { receivedAt: "2026-05-17T02:58:36.000Z" }),
  ];
  const { cells } = eventTable(items);
  assert.deepEqual(cells.map((c) => c[0]), ["43", "44"]);
  assert.match(cells[0][5], /10:58:21/);
  assert.match(cells[1][5], /10:58:36/);
  assert.ok(cells.every((c) => c[2] === "cleanup" && c[4] === "returned"));
});

test("a real leap day in UTC works without fractional seconds; a rolled date or date alone is not an instant", () => {
  const { cells } = eventTable([
    row(51, { receivedAt: "2024-02-29T07:16:34Z" }),
    row(52, { receivedAt: "2025-02-29T07:16:34Z" }),
    row(53, { receivedAt: "2024-02-29" }),
  ]);
  assert.match(cells[0][5], /15:16:34/);
  assert.deepEqual(cells.slice(1).map((c) => c[5]), ["未提供", "未提供"]);
});
