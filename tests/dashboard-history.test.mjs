import assert from "node:assert/strict";
import test from "node:test";
import { renderStudioDashboard } from "../apps/console/public/dashboard.js";
import { renderTaskPage } from "../apps/console/public/task-views.js";
import { escapeHtml } from "../apps/console/public/model.js";
import { publicTask } from "../apps/healing-hub/src/console-domain.mjs";
import { projectOf } from "../apps/healing-hub/src/workbench-records.mjs";

const now = Date.parse("2026-12-25T10:00:00Z");
const ago = (days) => new Date(now - days * 86400000).toISOString();
const project = { id: "a", repo: "org/a" };

function task(id, age, status = "completed") {
  const createdAt = ago(age);
  return publicTask({
    projectScope: projectOf(project),
    task: {
      id,
      type: "lint-error",
      payload: {
        repo: project.repo,
        files: [],
        errorDetails: { message: "" },
        context: { retryCount: 0 },
      },
      metadata: { createdAt },
    },
    title: `任务 ${id}`,
    status: {
      status,
      ...(status === "pending" ? {} : { startedAt: createdAt }),
    },
    trace: [],
    diff: [],
  });
}

function render(tasks, options = {}) {
  return renderStudioDashboard({
    mode: "live",
    snapshot: { project, tasks, generatedAt: ago(0) },
    days: 7,
    overviewTab: "focus",
    ...options,
  });
}

test.beforeEach((t) => t.mock.method(Date, "now", () => now));

test("zero in seven days shows actual history and read-only destinations in both layouts", () => {
  const tasks = Array.from({ length: 14 }, (_, i) => task(`old-${i}`, 30 - i));
  tasks[0].status.startedAt = ago(10);
  tasks[1].status.status = "failed";
  const original = structuredClone(tasks);
  for (const presentation of ["legacy", "v20"]) {
    const html = render(tasks, { presentation });
    assert.match(html, /近 7 天[^<]*没有新任务/);
    assert.match(html, /全部历史任务[^]*?<strong>14<\/strong>/);
    assert.match(html, /最近一次运行[^]*?2026\/12\/15 18:00/);
    assert.match(html, /data-action="open-task" data-id="old-0"/);
    assert.match(html, /需要处理[^]*?data-action="open-task" data-id="old-1"/);
    assert.match(html, /data-action="open-task" data-id="old-13"/);
    assert.equal(html.match(/class="home-task-row"/g)?.length, 4);
    for (const view of ["tasks", "jenkins", "trace", "activity"])
      assert.match(
        html,
        new RegExp(`data-action="navigate"[^>]*data-view="${view}"`),
      );
    assert.doesNotMatch(
      html,
      /report-(trend|status|types|engines)|dashboard-filter/,
    );
    const actions = [...html.matchAll(/data-action="([^"]+)"/g)].map(
      ([, action]) => action,
    );
    assert.equal(
      actions.filter((action) => action === "dashboard-period").length,
      1,
    );
    assert.match(
      html,
      /<button [^>]*data-action="dashboard-period"[^>]*data-period="30"/,
    );
    for (const action of actions)
      assert.ok(
        ["open-task", "navigate", "overview-tab", "dashboard-period"].includes(
          action,
        ),
        action,
      );
  }
  assert.deepEqual(tasks, original);
});

test("period charts keep their own cohort and drill-downs beside all-time history", () => {
  const before = task("before", 7, "failed");
  const inside = task("inside", 6);
  const html = render([before, inside]);
  assert.match(html, /全部历史任务[^]*?<strong>2<\/strong>/);
  assert.match(html, /近 7 天创建的 1 项任务：已完成 1 项，失败 0 项/);
  assert.match(html, /data-dimension="status" data-value="completed"/);
  assert.doesNotMatch(html, /data-dimension="status" data-value="failed"/);
  assert.match(html, /需要处理[^]*?data-id="before"/);
  assert.match(
    render([before, inside], { days: 30 }),
    /近 30 天创建的 2 项任务/,
  );
  assert.match(render([before, inside], { days: 1 }), /今天没有新任务/);
});

test("ignore other projects, other repositories, future and malformed tasks, and global storage totals", () => {
  const wrongProject = task("foreign-scope", 1, "failed");
  wrongProject.deliveryBinding.projectScope = projectOf({
    ...project,
    id: "b",
  });
  const wrongRepo = task("foreign-repo", 2);
  wrongRepo.task.payload.repo = "org/b";
  const invalid = task("invalid", 2);
  invalid.task.metadata.createdAt = "not a date";
  const noMetadata = task("no-metadata",1);
  noMetadata.status.startedAt=ago(0);
  delete noMetadata.task.metadata;
  assert.doesNotMatch(render([noMetadata]), /no-metadata/);
  const legacy = task("legacy", 40);
  legacy.deliveryBinding.projectScope = null;
  const tasks = [wrongProject, wrongRepo, invalid, task("future", -1), legacy];
  const html = render(tasks, {
    snapshot: { project, tasks, storage: { usage: { tasks: { used: 999 } } } },
  });
  assert.doesNotMatch(html, /foreign-|invalid|future|>999<|report-trend/);
  assert.match(html, /全部历史任务[^]*?<strong>1<\/strong>/);
  assert.match(html, /data-id="legacy"/);
  const detail = renderTaskPage({
    mode: "live",
    snapshot: { project, tasks, capabilities: {} },
    taskHistoryScope: true,
    selectedTaskIds: [],
  });
  assert.match(detail, /data-id="legacy"/);
  assert.doesNotMatch(detail, /foreign-scope|foreign-repo/);
});

test("a queue time does not stand in for a run and pending approvals remain reachable", () => {
  const review = task("review", 15, "pending");
  review.reviewState = "pending";
  review.approvalFlow = { status: "pending" };
  const queued = task("queued", 11, "pending");
  const future = task("future-start", 12, "running");
  future.status.startedAt = ago(-1);
  const html = render([queued, review, future]);
  assert.match(html, /暂无运行记录/);
  assert.match(html, /data-action="select-approval" data-id="review"/);
  assert.match(html, /data-action="open-task" data-id="queued"/);
  assert.doesNotMatch(html, /无需处理|NaN|Invalid Date/);
});

test("empty history has a single clear explanation and no invented task", () => {
  const html = render([]);
  assert.match(html, /暂无历史任务/);
  assert.doesNotMatch(
    html,
    /data-action="(open-task|select-approval)"|report-trend/,
  );
});

test("history escapes snapshot titles and identifiers even outside the selected period", () => {
  const unsafe = '"><img src=x>';
  const html = render([task(unsafe, 12, "failed")]);
  assert.ok(html.includes(escapeHtml(unsafe)));
  assert.ok(!html.includes("<img"));
});
