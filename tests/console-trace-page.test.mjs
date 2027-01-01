import test from "node:test";
import assert from "node:assert/strict";
import { pages, renderShell } from "../apps/console/public/views.js";
import { observationSpans } from "../apps/console/public/workbench-model.js";

const origin = Date.parse("2026-11-29T06:18:00Z");
const observedAt = (offset) => new Date(origin + offset).toISOString();
const event = (stage, state, sequence, offset, extra = {}) => ({
  stage,
  state,
  sequence,
  observedAt: observedAt(offset),
  ...extra,
});
const events = [
  event("cleanup", "error", 3, 8000),
  event("worker", "start", 1, 0),
  event("model", "returned", 2, 2000, { durationMs: 1240 }),
];

function task(id = "c4f83b91-run-1", observations = events) {
  return {
    title: `修复构建 ${id}`,
    task: {
      id,
      metadata: { createdAt: observedAt(0) },
      payload: { context: { commitSha: "a82df1920ce8ebab" } },
    },
    status: {
      status: "failed",
      startedAt: observedAt(0),
      completedAt: observedAt(12000),
    },
    trace: [{ title: "执行验证", status: "completed", durationMs: 2000 }],
    observation: { events: observations },
    diff: [],
  };
}

function render(tasks, state = {}) {
  return renderShell({
    mode: "live",
    view: "trace",
    theme: "light",
    mobileNav: false,
    sidebarCollapsed: false,
    snapshot: {
      project: { id: "fixture", repo: "example/project" },
      tasks,
      activity: [],
    },
    ...state,
  });
}

const count = (html, pattern) => [...html.matchAll(pattern)].length;
function traceInspector(html) {
  const inspectors = html.match(/<aside class="trace-inspector"[^>]*>[\s\S]*?<\/aside>/g);
  assert.equal(inspectors?.length, 1, "expected one complete trace inspector");
  return inspectors[0];
}
const spanButtons = (html) =>
  [...html.matchAll(/<button[^>]*data-action="trace-span"[^>]*>/g)].map(
    ([tag]) => tag,
  );

// Exercise the real route so the red phase catches the existing workbench mapping.
test("the full trace route renders recent run records and one timeline mark per observed span", () => {
  const entry = task();
  const other = task("d31cea02-run-2", []);
  const html = render([entry, other]);
  assert.equal(pages.trace.title, "链路追踪");
  assert.ok(
    html.includes('class="trace-page"'),
    "expected the dedicated 全链路 page",
  );
  assert.ok(html.includes("运行记录"));
  assert.equal(count(html, /data-action="trace-select"/g), 2);
  assert.match(html, /data-id="c4f83b91-run-1" aria-pressed="true"/);
  assert.match(html, /<code[^>]*>c4f83b91<\/code>/);
  assert.match(html, />14:18<\/time>/);
  assert.ok(html.includes("12s"));
  assert.ok(html.includes("基线提交"));
  assert.ok(html.includes("a82df1920ce8"));
  assert.ok(!html.includes("a82df1920ce8ebab"));
  assert.equal(spanButtons(html).length, observationSpans(entry).spans.length);
  assert.equal(
    count(html, /class="trace-mark\b/g),
    observationSpans(entry).spans.length,
  );
  // worker has no reported duration -> gap 2s of an 8s span; model reports 1240ms.
  assert.match(html, /--trace-start: 0%; --trace-width: 25%/);
  assert.match(html, /--trace-start: 25%; --trace-width: 15.5%/);
  assert.match(html, /自报/);
  assert.match(html, /间隔/);
  assert.match(
    html,
    /trace-mark-point[^>]*--trace-start: 100%; --trace-width: 0%/,
  );
  assert.doesNotMatch(html, /undefined|样例事件|业务工作区/);
});

test("run records stop at 20 and retain an explicitly opened older task", () => {
  const tasks = Array.from({ length: 22 }, (_, index) =>
    task(`run-${index}`, []),
  );
  const html = render(tasks, { traceSelected: "run-21" });
  const rails = html.match(new RegExp('<aside class="trace-rail"[^>]*>.*?</aside>', "gs"));
  assert.equal(rails?.length, 1);
  const rail = rails[0];
  assert.equal(count(rail, /data-action="trace-select"/g), 20);
  assert.match(rail, /data-id="run-21" aria-pressed="true"/);
  assert.ok(!rail.includes('data-id="run-20"'));
  assert.deepEqual([...rail.matchAll(/data-action="trace-select" data-id="([^"]+)"/g)].map(([, id]) => id),
    [...tasks.slice(0, 19), tasks[21]].map(({ task }) => task.id));
  const lists = html.match(new RegExp('<div[^>]*aria-label="Trace 列表"[^>]*>.*?</table></div>', "gs"));
  assert.equal(lists?.length, 1);
  assert.deepEqual([...lists[0].matchAll(/data-action="rnd98-run" data-id="([^"]+)"/g)].map(([, id]) => id),
    tasks.map(({ task }) => task.id));
});

test("a snapshot without tasks renders an empty run list", () => {
  const html = render([]);
  assert.ok(html.includes("暂无运行记录"));
  assert.equal(count(html, /data-action="trace-select"/g), 0);
  assert.equal(spanButtons(html).length, 0);
  assert.ok(!html.includes("undefined"));
});

test("execution steps and missing or unusable observations never generate waterfall marks", () => {
  for (const observation of [
    undefined,
    { events: [] },
    { events: [{ stage: "worker", observedAt: "invalid" }] },
  ]) {
    const entry = { ...task(), observation, status: { status: "pending" } };
    delete entry.task.payload.context;
    const html = render([entry]);
    assert.ok(html.includes("该任务没有采集到阶段观测"));
    assert.ok(html.includes("未采集"));
    assert.ok(html.includes("未提供"));
    assert.equal(spanButtons(html).length, 0);
    assert.doesNotMatch(html, /trace-mark|执行验证|undefined/);
  }
});

test("the execution events tab renders the service steps and handles absent steps", () => {
  const entry = task();
  const selected = { traceTab: "events" };
  const html = render([entry], selected);
  assert.match(
    html,
    /data-action="trace-tab" data-tab="events" aria-pressed="true"/,
  );
  assert.ok(html.includes("执行验证"));
  assert.ok(html.includes("已完成"));
  assert.ok(html.includes("2s"));
  assert.equal(spanButtons(html).length, 0);
  assert.ok(
    render([{ ...entry, trace: [] }], selected).includes("暂无执行事件"),
  );
});

test("the raw data tab shows an escaped snapshot projection capped at 100 observation events", () => {
  const observations = Array.from({ length: 101 }, (_, index) =>
    event("worker", "observed", index, index, {
      workerId: `worker-${index} <tag>`,
    }),
  );
  const html = render([task("raw-id", observations)], { traceTab: "raw" });
  assert.ok(html.includes("来自服务端快照"));
  assert.ok(html.includes("100"));
  assert.match(html, /&quot;id&quot;: &quot;raw-id&quot;/);
  assert.match(html, /&quot;status&quot;: &quot;failed&quot;/);
  assert.match(html, /&quot;observation&quot;: \{\s*&quot;events&quot;: \[/);
  assert.equal(count(html, /&quot;workerId&quot;:/g), 100);
  assert.ok(html.includes("&lt;tag&gt;"));
  assert.doesNotMatch(html, /<tag>|&quot;payload&quot;|undefined|trace-mark/);
});

test("selecting a span opens the inspector with the exact event from that attempt", () => {
  const entry = task("attempts", [
    event("model", "start", 1, 0, { attempt: "first", workerId: "worker A" }),
    event("model", "start", 1, 2000, {
      attempt: "second",
      workerId: "worker B",
    }),
    event("model", "returned", 2, 8000, {
      attempt: "second",
      workerId: "worker B",
      durationMs: 1200,
    }),
  ]);
  const ids = spanButtons(render([entry])).map(
    (tag) => /data-id="([^"]+)"/.exec(tag)[1],
  );
  assert.equal(ids.length, 3);
  assert.equal(new Set(ids).size, 3);
  const html = render([entry], {
    traceSelected: entry.task.id,
    traceSpan: ids[1],
  });
  const selected = spanButtons(html).filter((tag) =>
    tag.includes('aria-pressed="true"'),
  );
  assert.equal(selected.length, 1);
  assert.ok(selected[0].includes(`data-id="${ids[1]}"`));
  const inspector = traceInspector(html);
  assert.ok(inspector.includes("模型调用"));
  assert.ok(inspector.includes("起始偏移"));
  assert.match(inspector, /<dd[^>]*>2s<\/dd>/);
  assert.match(inspector, /<dd[^>]*>6s<\/dd>/);
  assert.match(inspector, /&quot;attempt&quot;: &quot;second&quot;/);
  assert.ok(inspector.includes("worker B"));
  assert.doesNotMatch(inspector, /worker A|undefined/);
  assert.ok(
    !render([task("fallback"), entry], {
      traceSelected: "removed",
      traceSpan: ids[1],
    }).includes('class="trace-inspector"'),
  );
});

test("the model inspector binds usage and process samples to the selected attempt", () => {
  const identity = { attempt: "current", workerId: "worker A" };
  const entry = task("with-model", [
    event("worker-resource", "observed", 1, 0, {
      ...identity,
      resource: { rssBytes: 32 * 1048576, cpuMs: 61 },
    }),
    event("model", "start", 2, 1000, identity),
    event("model", "returned", 4, 2000, identity),
    event("model-usage", "observed", 3, 2100, {
      ...identity,
      usage: { input: 589, output: 76, cached: 0, total: 665 },
    }),
    event("worker-resource", "observed", 5, 3000, {
      ...identity,
      resource: { rssBytes: 48 * 1048576, cpuMs: 97 },
    }),
    event("worker-resource", "observed", 1, 4000, {
      attempt: "previous",
      workerId: "worker A",
      resource: { rssBytes: 991 * 1048576, cpuMs: 992 },
    }),
    event("model-usage", "observed", 2, 4100, {
      attempt: "previous",
      workerId: "worker A",
      usage: { total: 993 },
    }),
  ]);
  const html = render([entry], { traceSpan: "current:model:4" });
  const inspector = traceInspector(html);
  assert.match(inspector, /输入 Token<\/dt><dd[^>]*>589/);
  assert.match(inspector, /缓存 Token<\/dt><dd[^>]*>0/);
  assert.match(inspector, /合计 Token<\/dt><dd[^>]*>665/);
  assert.ok(inspector.includes("32 MiB"));
  assert.ok(inspector.includes("48 MiB"));
  assert.ok(inspector.includes("CPU 累计时间"));
  assert.equal(count(inspector, /<polyline\b/g), 2);
  assert.doesNotMatch(inspector, /991 MiB|992 ms|993/);
});

test("a single Worker sample is a point and a missing metric is not drawn as zero", () => {
  const entry = task("single-sample", [
    event("worker-resource", "observed", 1, 1000, {
      attempt: "one",
      workerId: "worker A",
      resource: { rssBytes: 8 * 1048576 },
    }),
  ]);
  const html = render([entry], { traceSpan: "one:worker-resource:1" });
  const inspector = traceInspector(html);
  assert.match(inspector, /RSS 内存.*1 个采样点/);
  assert.equal(count(inspector, /<circle\b/g), 2);
  assert.equal(count(inspector, /<circle class="trace-resource-dot"/g), 1);
  assert.equal(count(inspector, /<circle class="trace-resource-point"/g), 1);
  assert.match(inspector, /cx="120(\.0)?" cy="24(\.0)?"/);
  assert.doesNotMatch(inspector, /<polyline\b|NaN|Infinity|0 ms/);
});

test("model usage aggregation ignores missing fields across multiple calls in one attempt", () => {
  const identity = { attempt: "mixed", workerId: "worker A" };
  const entry = task("partial-usage", [
    event("model", "start", 1, 0, identity),
    event("model-usage", "observed", 2, 1000, {
      ...identity,
      usage: { input: 12, total: 15 },
    }),
    event("model-usage", "observed", 3, 2000, {
      ...identity,
      usage: { total: 5 },
    }),
  ]);
  const html = render([entry], { traceSpan: "mixed:model:1" });
  const inspector = traceInspector(html);
  assert.match(inspector, /本次尝试 2 次调用累计/);
  assert.match(inspector, /输入 Token<\/dt><dd[^>]*>12/);
  assert.match(inspector, /合计 Token<\/dt><dd[^>]*>20/);
  assert.doesNotMatch(inspector, /输出 Token|缓存 Token|NaN|Infinity/);
});

test("waterfall marks use semantic tones and treat an unverified return as neutral", () => {
  const observations = [
    "completed",
    "error",
    "start",
    "warning",
    "returned",
    "observed",
    "other",
  ].map((state, index) => event("worker", state, index, index * 1000));
  const html = render([task("tones", observations)]);
  assert.deepEqual(
    spanButtons(html).map((tag) => /trace-tone-(\w+)/.exec(tag)[1]),
    ["success", "error", "info", "warning", "neutral", "neutral", "neutral"],
  );
});

test("a lone observation renders a point with no fabricated elapsed interval", () => {
  const html = render([task("point", [event("worker", "start", 1, 0)])]);
  assert.equal(spanButtons(html).length, 1);
  assert.match(
    html,
    /trace-mark-point[^>]*--trace-start: 0%; --trace-width: 0%/,
  );
  assert.match(html, /class="trace-ticks"[^>]*>\s*<span[^>]*>0s<\/span>/);
  assert.doesNotMatch(html, /NaN|Infinity/);
});
