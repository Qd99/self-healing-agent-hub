import assert from "node:assert/strict";
import test from "node:test";
import { createTaskController } from "../apps/console/public/task-controller.js";
import { getTaskList } from "../apps/console/public/task-model.js";
import { renderTasks97 } from "../apps/console/public/workspace97-views.js";

const project = { id: "fixture", repo: "example/project" };
const at = (seconds) => new Date(Date.UTC(2025, 1, 1, 0, 0, seconds)).toISOString();

function task(id, status = "completed") {
  return {
    task: {
      id,
      type: "lint-error",
      priority: "high",
      payload: { repo: project.repo, branch: "test" },
      metadata: { createdAt: at(0), triggeredBy: "manual" },
    },
    title: "合成 " + id,
    engineId: "fixture",
    status: { status },
  };
}

function state(tasks, overrides = {}) {
  return {
    view: "tasks", mode: "live", taskSort: "created-desc",
    snapshot: { mode: "live", tasks, project, generatedAt: at(30), capabilities: { retry: true } },
    ...overrides,
  };
}

const ids = (html) => [...html.matchAll(/data-action="ws97-task-open" data-id="([^"]+)"/g)]
  .map((match) => match[1]);
const modes = ["list", "board", "waterfall"];

test("each mode consumes only the filtered, sorted page in the current project", () => {
  const tasks = Array.from({ length: 23 }, (_, i) => task("id-" + String(i).padStart(2, "0")));
  const foreign = task("id-foreign");
  foreign.task.payload.repo = "example/other";
  tasks.push(foreign, task("id-hidden", "running"));
  for (const taskViewMode of modes) {
    const html = renderTasks97(state(tasks, {
      taskHistoryScope: true, taskFilters: { query: "id-", status: "completed" },
      taskPage: 3, taskViewMode, selectedTaskIds: ["id-21", "id-foreign"],
    }));
    assert.deepEqual(ids(html), ["id-20", "id-21", "id-22"]);
    assert.equal((html.match(/data-action="task-view-mode"/g) || []).length, 3);
    assert.match(html, new RegExp('data-mode="' + taskViewMode + '" aria-pressed="true"'));
    assert.match(html, /data-action="task-select" data-id="id-21"[^>]*checked/);
    assert.match(html, /id="task-page-prev"[^>]*data-page="2"/);
    assert.match(html, /id="task-page-next"[^>]*disabled/);
    assert.doesNotMatch(html, /id-foreign|id-hidden/);
    assert.match(html, /当前项目/);
    assert.match(html, /已选 1 项/);
  }
});

test("groups use the review projection and never discard cancelled, skipped or unknown rows", () => {
  const tasks = ["running", "pending", "failed", "completed", "cancelled", "skipped", "future"]
    .map((status) => task(status, status));
  tasks.push({ ...task("approval", "pending"), reviewState: "pending" });
  for (const taskViewMode of ["list", "board"]) {
    const html = renderTasks97(state(tasks, { taskViewMode }));
    assert.deepEqual(ids(html).sort(), tasks.map(t => t.task.id).sort());
    assert.match(html, /data-action="select-approval" data-id="approval"/);
    assert.match(html, /data-action="wb-open-trace" data-id="failed"/);
    assert.match(html, /未知状态/);
    assert.doesNotMatch(html, /draggable|data-action="task-action"/);
    const tag = taskViewMode === "list" ? /<table /g : /class="tp-lane"/g;
    assert.equal((html.match(tag) || []).length, 8);
  }
});

test("waterfall distinguishes zero, missing, reversed and running intervals without using creation time", () => {
  const row = (id, start, end, status = "completed") => ({
    ...task(id), status: { status, startedAt: start, completedAt: end },
  });
  const tasks = [
    row("zero", at(10), at(10)), row("elapsed", at(10), at(20)),
    row("active", at(20), undefined, "running"), row("reversed", at(20), at(5)),
    row("missing", null, at(1)), row("bad", "invalid", at(5)), task("queued", "pending"),
  ];
  const render = (extra = {}) => renderTasks97(state(tasks, { taskViewMode: "waterfall", ...extra }));
  const html = render();
  assert.equal(ids(html).length, tasks.length);
  assert.equal((html.match(/class="tp-bar"/g) || []).length, 3);
  assert.match(html, /0s/);
  assert.match(html, /截至快照/);
  assert.match(html, /时间异常/);
  assert.match(html, /未上报/);
  assert.match(html, /left:50%;width:50%/);
  assert.doesNotMatch(html, /NaN|Infinity|排期/);
  assert.equal((render({ error: "offline" }).match(/class="tp-bar"/g) || []).length, 2);
  const single = renderTasks97(state([tasks[0]], { taskViewMode: "waterfall" }));
  assert.match(single, /0s/);
  assert.doesNotMatch(single, /NaN|Infinity/);
});

test("waterfall shows paired result timings separately and never splices two sources", () => {
  const review = { ...task("review", "pending"), reviewState: "pending",
    result: { timings: { startedAt: at(1), completedAt: at(5), durationMs: 4000 } } };
  const split = { ...task("split"), status: { status: "failed", startedAt: at(2) },
    result: { timings: { completedAt: at(6) } } };
  const expired = { ...task("expired"), status: { status: "running", startedAt: at(3) },
    execution: { leaseExpiresAt: at(10) } };
  const html = renderTasks97(state([review, split, expired], { taskViewMode: "waterfall" }));
  assert.match(html, /结果记录 4s/);
  assert.match(html, /1\/3/);
  assert.equal((html.match(/class="tp-bar"/g) || []).length, 1);
  assert.doesNotMatch(html, /截至快照/);
});

test("cost keeps measured zero, sorts missing last, and escapes worker and task text", () => {
  const tasks = [
    { ...task("a"), cost: -1 },
    { ...task("b"), cost: 9, result: { cost: 0 }, execution: { workerId: "<worker>" } },
    { ...task("c"), cost: 2.75, title: "<b>synthetic</b>" },
  ];
  const sort = "cost-desc";
  assert.deepEqual(getTaskList(tasks, { sort }).items.map(t => t.task.id), ["c", "b", "a"]);
  for (const taskViewMode of ["list", "board"]) {
    const html = renderTasks97(state(tasks, { taskViewMode, taskSort: sort }));
    assert.match(html, /&lt;worker&gt;/);
    assert.match(html, /&lt;b&gt;synthetic&lt;\/b&gt;/);
    if (taskViewMode === "list") assert.match(html, /<td data-label="成本"><span>0<\/span><\/td>/);
    else assert.match(html, /<span>成本 0<\/span>/);
    assert.doesNotMatch(html, /成本(?: 9<|"><span>9<)/);
    assert.match(html, /2\.75/);
    assert.match(html, /未采集/);
    assert.doesNotMatch(html, /<worker>|<b>synthetic|¥|￥/);
  }
});

test("switching modes and folding groups preserve state, permission gates and original events", (t) => {
  class Control {
    constructor(dataset) { this.dataset = dataset; this.tagName = "BUTTON"; }
    closest() { return null; }
  }
  const nodes = new Map();
  for (const [key, value] of Object.entries({
    document: {
      querySelector: key => nodes.get(key), activeElement: null,
      getElementById: id => nodes.get(id), querySelectorAll: () => [],
    },
    Element: Control, HTMLInputElement: class {}, CSS: { escape: String },
    localStorage: { getItem: () => null },
  })) {
    const previous = Object.getOwnPropertyDescriptor(globalThis, key);
    Object.defineProperty(globalThis, key, { configurable: true, value });
    t.after(() => {
      if (previous) Object.defineProperty(globalThis, key, previous);
      else delete globalThis[key];
    });
  }
  const s = state([task("retry", "failed")]);
  const controller = createTaskController({
    state: s, render() {}, bulkDialog: { addEventListener() {} },
  });
  s.selectedTaskIds = ["retry"];
  s.taskFilters.status = "failed";
  s.taskPage = 2;
  const click = (action, extra) => {
    const target = new Control({ action, ...extra });
    return controller.handleClick({ target }, target);
  };
  const snapshot = structuredClone(s.snapshot);
  for (const mode of ["board", "waterfall", "list"]) {
    assert.equal(click("task-view-mode", { mode }), true);
    assert.equal(s.taskViewMode, mode);
    assert.equal(s.taskPage, 2);
    assert.deepEqual(s.selectedTaskIds, ["retry"]);
    assert.equal(s.taskFilters.status, "failed");
    for (const extra of [{ authRequired: true }, { pendingAction: "bulk" }]) {
      assert.match(renderTasks97({ ...s, ...extra }), /data-type="retry"[^>]*disabled/);
    }
    assert.match(renderTasks97(s), /data-type="retry"\s*>/);
    assert.equal(click("ws97-task-open", { id: "retry" }), false);
    assert.equal(click("select-approval", { id: "retry" }), false);
  }
  click("task-view-mode", { mode: "invalid" });
  assert.equal(s.taskViewMode, "list");
  click("task-group-toggle", { status: "failed" });
  assert.deepEqual(ids(renderTasks97(s)), []);
  click("task-group-toggle", { status: "failed" });
  assert.deepEqual(ids(renderTasks97(s)), ["retry"]);
  assert.deepEqual(s.snapshot, snapshot);
  click("task-view-mode", { mode: "board" });
  nodes.set("task-layouts-css", {});
  nodes.set(".tp-board", { scrollLeft: 480 });
  controller.reconcile();
  const board = { scrollLeft: 0 };
  const tabs = { clientWidth: 170, scrollLeft: 0 };
  nodes.set(".tp-board", board);
  nodes.set('.tp-tabs [aria-pressed="true"]', {
    parentElement: tabs, offsetLeft: 360, offsetWidth: 60,
  });
  controller.afterRender();
  assert.equal(board.scrollLeft, 480);
  assert.ok(tabs.scrollLeft <= 360 && tabs.scrollLeft + tabs.clientWidth >= 420);
});

test("empty and filtered-out tasks still expose the view switch and reset without invented rows", () => {
  for (const taskViewMode of modes) {
    for (const tasks of [[], [task("other")]]) {
      const html = renderTasks97(state(tasks, { taskViewMode, taskFilters: { query: "absent" } }));
      assert.deepEqual(ids(html), []);
      assert.match(html, tasks.length ? /没有符合条件的任务/ : /还没有任务记录/);
      assert.match(html, /data-action="task-filter-reset"/);
      assert.match(html, /data-action="task-view-mode"/);
      assert.doesNotMatch(html, /class="tp-bar"|<table /);
    }
  }
});
