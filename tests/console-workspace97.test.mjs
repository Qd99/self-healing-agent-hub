import test from "node:test";
import assert from "node:assert/strict";
import { createDemoSnapshot } from "../apps/console/public/data.js";
import {
  checklistSubtasks, decisionSummary, pendingApprovals, priorityQueue,
  requirementPriority, sixRings, initialWorkspace97State,
} from "../apps/console/public/workspace97-model.js";
import {
  renderOverview97, renderTasks97, renderRequirements97,
} from "../apps/console/public/workspace97-views.js";
import { initialCollabState } from "../apps/console/public/collab-model.js";

const NOW = Date.parse("2026-12-28T10:00:00Z");
function state(snapshot = createDemoSnapshot(NOW)) {
  return { mode: "demo", snapshot, collab: initialCollabState(),
    workspace97: initialWorkspace97State(), taskFilters: {}, taskSort: "priority-desc",
    taskPage: 1, taskPageSize: 10, selectedTaskIds: [], pendingAction: "",
    authRequired: false, approvalComment: "", approvalError: "", days: 7,
    overviewTab: "focus", workbench: null, view: "requirements" };
}

test("decision summary counts pending/blocked and six rings", () => {
  const s = state();
  const d = decisionSummary(s.snapshot, s.collab);
  assert.ok(d.pending >= 1);
  assert.ok(d.blocked >= 1);
  assert.equal(d.rings.length, 6);
  assert.ok(d.completeness >= 0 && d.completeness <= 100);
  assert.equal(sixRings(s.snapshot).map((r) => r.name).join(","), "需求,开发,测试,上线,修复,监控");
  assert.ok(priorityQueue(s.snapshot).length >= 1);
  assert.ok(pendingApprovals(s.snapshot).length >= 1);
});

test("overview renders decision line, blocked, rings, activity, legacy details", () => {
  const html = renderOverview97(state());
  for (const text of ["待审批", "阻塞", "预算告警", "六环完整度", "阻塞清单",
    "优先级队列", "成本预算", "最近活动", "完整概览"]) assert.match(html, new RegExp(text));
});

test("pending approval shortcuts open the dedicated approval workspace", () => {
  const overview = renderOverview97(state());
  assert.match(overview, /data-view="approvals">\s*<span>待审批<\/span>/);
  for (const page of [overview, renderTasks97(state())])
    assert.match(page, /data-view="approvals">待审批<\/button>/);
});

test("tasks renders filters, bulk selection and drawer evidence", () => {
  const s = state();
  const first = s.snapshot.tasks[0];
  s.selectedTaskIds = [first.task.id];
  s.workspace97.drawerTaskId = first.task.id;
  const html = renderTasks97(s);
  for (const text of ["task-search", "task-filter-priority", "批量取消", "导出 CSV",
    "修复过程", "证据链", "关联 PR / Issue", "完整详情"]) assert.match(html, new RegExp(text));
  assert.match(renderTasks97({ ...state(), snapshot: { ...s.snapshot, tasks: [] } }),
    /还没有任务记录/);
});

test("requirements renders approval entry, history and empty/demo states", () => {
  const html = renderRequirements97(state());
  for (const text of ["审批入口", "批准", "拒绝", "审批历史", "新建需求",
    "完整需求工作区", "演示模式不读取 GitHub 需求"]) assert.match(html, new RegExp(text));
});

test("requirement priority and checklist tree", () => {
  assert.equal(requirementPriority({ labels: ["P0"] }).label, "P0");
  assert.equal(requirementPriority({ labels: [] }).label, "未标");
  const subs = checklistSubtasks("- [ ] 一\n  - [x] 二\n普通行");
  assert.deepEqual(subs.map((x) => [x.depth, x.done]), [[0, false], [1, true]]);
});

test("mobile thumb bar and fullscreen drawer hooks render on every page", async () => {
  const { readFile } = await import("node:fs/promises");
  const css = await readFile(new URL("../apps/console/public/workspace97.css", import.meta.url), "utf8");
  for (const s of [renderOverview97(state()), renderTasks97(state()), renderRequirements97(state())])
    assert.match(s, /ws97-mobilebar/);
  assert.match(css, /@media \(max-width: 900px\)/);
  assert.match(css, /\.ws97-mobilebar button \{[^}]*min-height: 56px/);
  assert.match(css, /\.ws97-drawer \{ position: fixed; inset: 0/);
  assert.match(css, /\.ws97-inspector-tabs button,[^{]+\{ min-height: 44px/);
});
