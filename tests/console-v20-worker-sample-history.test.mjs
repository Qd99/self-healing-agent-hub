import assert from "node:assert/strict";
import test from "node:test";
import { renderWorkers } from "../apps/console/public/v20/domains/operations/index.js";
import { workspaceRequests } from "../apps/console/public/v20/app/workspace-resources.js";

const ready = (value) => ({ state: "ready", value });
const snapshot = { engines: [{ id: "paper-engine", name: "Paper engine", status: "ready" }] };
const sampled = "2026-05-17T03:24:51.000Z", observed = "2026-05-17T03:23:42.000Z";
const sample = (workers, at = sampled) => ({
  project: '["paper","paper/notes"]', at, workers,
  hub: { rssBytes: 992117, cpuMs: 883319 }, jenkins: { configured: false }, queue: { pending: 0, running: 0 },
});
function render(rows) {
  return renderWorkers(snapshot, { samples: ready({ items: rows, page: 1, pageSize: 20, total: rows.length }) });
}
const panel = (rows) => render(rows).split("<h2>已采集样本</h2>")[1];
const shown = (s) => s.replace(/<[^>]*>/g, " ").replace(/(?<=\d),(?=\d{3}(?:\D|$))/g, "").replace(/\s+/g, " ").trim();
const noWorker = /该次未采(?:集)?到\s*Worker\s*资源/i;
const missing = /未提供|未采集|未知|无法(?:读取|确认)/;
const clock = (tail) => new RegExp(tail);

test("the existing read plan, roster limits, empty list and input remain unchanged", (t) => {
  const fetch = t.mock.method(globalThis, "fetch", () => assert.fail("history display attempted a fetch"));
  const source = [sample([])], before = structuredClone(source), html = render(source);
  for (const label of ["Hub 执行引擎", "Paper engine", "Autoloop 执行器名册与心跳", "已采集样本", "独立 Worker 名册、连接历史和资源槽未有现役完整读取契约"]) {
    assert.ok(html.includes(label), label);
  }
  assert.ok(panel([]).includes("尚无执行器采集样本"));
  assert.deepEqual(workspaceRequests({ page: "workers", record: "2" }, snapshot).map(({ action, query }) => [action, query]), [
    ["autoloopRead", undefined], ["samplesRead", { page: 2 }], ["runnerRead", undefined],
  ]);
  assert.deepEqual(source, before);
  assert.equal(fetch.mock.callCount(), 0);
});

test("a sample distinguishes its own Hub timestamp and worker observation and displays process metric units", () => {
  const text = shown(panel([sample([{ agent: "paper-bindery", at: observed, rssBytes: 7419, cpuMs: 321 }])]));
  assert.match(text, /paper-bindery/);
  assert.match(text, clock("11:24:51"));
  assert.match(text, clock("11:23:42"));
  assert.match(text, /RSS/i);
  assert.match(text, /字节|bytes|\bB\b/i);
  assert.match(text, /累计.{0,12}CPU|CPU.{0,12}累计/i);
  assert.match(text, /毫秒|\bms\b/i);
  assert.match(text, /\b7419\b/);
  assert.match(text, /\b321\b/);
  assert.doesNotMatch(text, /321\s*%|当前资源槽已核验|采样证明隔离/);
});

test("a real zero in one field does not fill an absent or invalid reading in another", () => {
  for (const worker of [
    { agent: "paper-zero", at: observed, rssBytes: 0 },
    { agent: "paper-zero", at: observed, cpuMs: 0, rssBytes: -7 },
    { agent: "paper-zero", at: observed, rssBytes: 0, cpuMs: "12" },
  ]) {
    const text = shown(panel([sample([worker])]));
    assert.ok(text.includes("paper-zero"));
    assert.match(text, /(?:^|[\s：:])0(?:[\s·；，]|$)/);
    assert.match(text, missing);
    assert.doesNotMatch(text, /\b992117\b|\b883319\b|-7(?:\s|$)|\b12\b/);
  }
});

test("historical entries for the same agent remain separate and do not borrow a neighboring metric or time", () => {
  const rows = [
    sample([{ agent: "paper-mill", at: observed, rssBytes: 3491, cpuMs: 123 }]),
    sample([{ agent: "paper-mill", at: "2026-05-17T04:35:19.000Z", rssBytes: 9722, cpuMs: 244 }], "2026-05-17T04:35:54.000Z"),
  ];
  const text = shown(panel(rows));
  assert.equal((text.match(/paper-mill/g) ?? []).length, 2);
  const order = (a, b) => assert.ok(text.includes(a) && text.indexOf(a) < text.indexOf(b), a + " before " + b);
  order("11:24:51", "12:35:54"); order("11:23:42", "12:35:19");
  order("3491", "9722"); order("123", "244");
  const first = shown(panel([rows[0]])), second = shown(panel([rows[1]]));
  assert.doesNotMatch(first, /9722|12:35:19/);
  assert.doesNotMatch(second, /3491|11:23:42/);
});

test("a real sample with zero worker observations says so, without implying that workers were offline", () => {
  const text = shown(panel([sample([])]));
  assert.match(text, /11:24:51/);
  assert.match(text, noWorker);
  assert.doesNotMatch(text, /Worker.{0,6}离线|没有在线执行器|尚无执行器采集样本/);
});

test("a long sample shows fifty observations and its recorded total, without dropping the following sample", () => {
  const workers = Array.from({ length: 51 }, (_, n) => ({
    agent: "paper-row-" + String(n + 1).padStart(3, "0"), at: observed, cpuMs: n,
  }));
  const html = panel([sample(workers), sample([{ agent: "paper-next", at: observed }])]);
  const [first] = [...html.matchAll(/<details\b([^>]*)>\s*<summary>([\s\S]*?)<\/summary>/g)];
  assert.ok(first, "compact per-sample disclosure");
  assert.doesNotMatch(first[1], /\bopen\b/);
  assert.match(shown(first[2]), /50.*51/);
  assert.deepEqual(html.match(/paper-row-\d{3}/g), workers.slice(0, 50).map((w) => w.agent));
  assert.ok(html.includes("paper-next"));
});

test("missing worker list differs from an empty list; upper boundary and invalid numerics stay distinct from zero", () => {
  const absent = sample([]); delete absent.workers;
  const unknown = shown(panel([absent])).split("独立 Worker 名册")[0];
  assert.match(unknown, /Worker.{0,12}(?:未提供|未知|未采集)/);
  assert.doesNotMatch(unknown, noWorker);
  assert.match(shown(panel([sample([])])), noWorker);
  const rows = [{ agent: "paper-limit", at: observed, rssBytes: 1e15, cpuMs: 0 },
    { agent: "paper-beyond", at: observed, rssBytes: 1e15 + 1, cpuMs: 0 }];
  for (const [w, expected] of [[rows[0], "1000000000000000"], [rows[1], "未提供"]]) {
    const html = panel([sample([w])]);
    const line = [...html.matchAll(/<tr><td>([^<]+)<\/td>([\s\S]*?)<\/tr>/g)].find((m) => m[1] === w.agent)
      ?? html.match(new RegExp("<tr><td>" + w.agent + "</td>([\\s\\S]*?)</tr>"));
    assert.ok(line);
    const cells = [...line[0].matchAll(/<td>([^<]*)<\/td>/g)].map((m) => m[1].replaceAll(",", ""));
    assert.deepEqual(cells.slice(-2), [expected, "0"]);
  }
});
