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
const spanButtons = (html) =>
  [...html.matchAll(/<button[^>]*data-action="trace-span"[^>]*>/g)].map(
    ([tag]) => tag,
  );

// Exercise the real route so the red phase catches the existing workbench mapping.
test("the full trace route renders recent run records and one timeline mark per observed span", () => {
  const entry = task();
  const other = task("d31cea02-run-2", []);
  const html = render([entry, other]);
  assert.equal(pages.trace.title, "全链路");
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
  assert.equal(count(html, /data-action="trace-select"/g), 20);
  assert.match(html, /data-id="run-21" aria-pressed="true"/);
  assert.ok(!html.includes('data-id="run-20"'));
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
  const inspector = html.slice(html.indexOf('class="trace-inspector"'));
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
