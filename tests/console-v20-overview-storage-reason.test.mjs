import assert from "node:assert/strict";
import test from "node:test";
import { overviewModel } from "../apps/console/public/v20/domains/tasks/model.js";
import { renderOverview } from "../apps/console/public/v20/domains/tasks/views.js";
import { workspaceRequests } from "../apps/console/public/v20/app/workspace-resources.js";

const fixture = (storage) => ({
  project: { id: "paper", repo: "paper/notes" }, generatedAt: "2026-05-17T02:13:49.000Z",
  tasks: [], engines: [], storage,
});
const modelAndView = (data) => renderOverview(overviewModel(data));
function card(storage) {
  const html = modelAndView(fixture(storage));
  const section = html.split("<h2>数据来源</h2>")[1]?.split("</section>")[0];
  assert.ok(section, "existing source card must remain present");
  return section.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
}
const marker = "纸张夹具内部消息";
const readonly = (reason) => ({ status: "read-only", reason, message: marker,
  usage: { tasks: { used: 73197, limit: 73197 }, events: { used: 35287, limit: 61849 } },
});
const noInternals = (s) => assert.doesNotMatch(s, /纸张夹具内部消息|73197|35287|61849/);

test("the overview source card, other sections, actions and request plan stay read-only and unchanged", (t) => {
  const calls = t.mock.method(globalThis, "fetch", () => assert.fail("unexpected fetch"));
  const original = fixture(readonly("STORE_FULL")), copy = structuredClone(original);
  const baseView = modelAndView(fixture({ status: "ready" })), actual = modelAndView(original);
  const controls = (html) => [...html.matchAll(/<(?:button|a)\b[^>]*>/g)].map((m) => m[0]);
  assert.deepEqual(controls(actual), controls(baseView));
  assert.deepEqual([...actual.matchAll(/<h2>([^<]+)<\/h2>/g)].map((m) => m[1]), ["执行态势", "最近执行", "需要处理", "数据来源", "执行引擎"]);
  assert.match(card(original.storage), /快照时间\s+05\/17\s+10:13:49/);
  assert.deepEqual(workspaceRequests({ page: "overview" }, original).map((r) => r.action), ["autoloopRead"]);
  assert.equal(calls.mock.callCount(), 0);
  assert.deepEqual(original, copy);
});

test("capacity means a configured limit, not the disk or this project's usage", () => {
  const s = card(readonly("STORE_FULL"));
  assert.match(s, /持久化.{0,12}只读/);
  assert.match(s, /达到.{0,6}配置.{0,4}容量上限/);
  assert.doesNotMatch(s, /磁盘已满|本项目.{0,6}(?:用尽|已满)|保存失败/);
  noInternals(s);
});

test("a recorded write error describes the local change, with no invented save instant or hardware cause", () => {
  const s = card(readonly("STORE_WRITE_ERROR"));
  assert.match(s, /只读/);
  assert.match(s, /最近一次保存失败/);
  assert.match(s, /该次变更未写入本地状态/);
  assert.doesNotMatch(s, /磁盘故障|硬件故障|容量上限|最后保存时间|最近成功保存时间/);
  noInternals(s);
});

test("missing and unrecognized read-only reasons stay explicitly unknown without interpreting raw fields", () => {
  for (const reason of [undefined, null, "", "PAPER_MAINTENANCE"]) {
    const storage = readonly(reason);
    if (reason === undefined) delete storage.reason;
    const s = card(storage);
    assert.match(s, /只读/);
    assert.match(s, /原因未提供/);
    assert.doesNotMatch(s, /PAPER_MAINTENANCE|保存失败|容量上限/);
    noInternals(s);
  }
});

test("ready is just available even if an old reason remains; no backup or saved-time promise appears", () => {
  const s = card({ ...readonly("STORE_WRITE_ERROR"), status: "ready" });
  assert.match(s, /持久化\s+可用/);
  assert.doesNotMatch(s, /只读|原因未提供|保存失败|已备份|最近成功保存时间|最后保存时间/);
  noInternals(s);
});

test("a missing or unrecognized storage status cannot be inferred from a recognized reason", () => {
  for (const storage of [undefined, {}, { reason: "STORE_FULL" },
    { ...readonly("STORE_WRITE_ERROR"), status: "pending" }]) {
    const s = card(storage);
    assert.match(s, /持久化\s+(?:未提供|未知)/);
    assert.doesNotMatch(s, /只读|可用|容量上限|保存失败|原因未提供/);
    noInternals(s);
  }
});

test("first-write and later-revision snapshots describe the local unsaved change without implying a prior save", () => {
  const values = [
    { ...fixture(readonly("STORE_WRITE_ERROR")), revision: 0, generatedAt: "2026-05-08T01:01:11.000Z" },
    { ...fixture(readonly("STORE_WRITE_ERROR")), revision: 17, generatedAt: "2026-05-09T01:02:22.000Z" },
  ];
  const observed = values.map((data) => {
    const html = modelAndView(data);
    const match = html.match(/<dt>持久化<\/dt>\s*<dd>([\s\S]*?)<\/dd>/);
    assert.ok(match, "existing persistence field");
    return match[1].replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
  });
  assert.equal(observed[0], observed[1], "different snapshot metadata is not persistence history");
  for (const persistence of observed) {
    assert.doesNotMatch(persistence, /成功保存的状态|已回滚|已撤销|外部操作未发生/);
    assert.match(persistence, /最近一次保存失败；该次变更未写入本地状态/);
  }
});
