import test from "node:test";
import assert from "node:assert/strict";
import { createDemoSnapshot } from "../apps/console/public/data.js";
import { initialWorkspace97State } from "../apps/console/public/workspace97-model.js";
import { createWorkspace97Controller } from "../apps/console/public/workspace97-controller.js";
import { renderRequirements97, taskDrawer } from "../apps/console/public/workspace97-views.js";
import { renderApprovalPage } from "../apps/console/public/approval-views.js";

function fixture() {
  return { mode: "demo", snapshot: createDemoSnapshot(), view: "requirements",
    workspace97: initialWorkspace97State(), approvalComment: "", approvalError: "" };
}

test("prototype: new GitHub requirement is unavailable while explicit Hub task creation remains reachable", () => {
  const s = fixture();
  const html = renderRequirements97(s);
  assert.match(html, /<button[^>]*disabled[^>]*>新建需求</);
  assert.match(html, /未提供.*创建.*Issue/);
  assert.match(html, /data-action="ws97-requirement-new"[^>]*>新建 Hub 任务/);
  s.workspace97.newOpen = true;
  assert.match(renderRequirements97(s), /创建 Hub 任务/);
});

test("prototype: task inspector uses its own detail, history, changes and recorded file tabs", () => {
  const s = fixture();
  const task = s.snapshot.tasks[0];
  s.workspace97.drawerTaskId = task.task.id;
  task.diff = [{ path: "src/real.js", additions: 1, deletions: 0,
    lines: [{ type: "add", content: "const real = true;" }] }];
  for (const tab of ["detail", "history", "changes", "files"]) {
    s.workspace97.drawerTab = tab;
    const html = taskDrawer(s);
    assert.match(html, new RegExp(`data-tab="${tab}"[^>]*aria-selected="true"`));
    if (tab === "changes") assert.match(html, /const real = true;/);
    if (tab === "files") {
      assert.ok(html.includes("src/real.js"));
      assert.match(html, /仅展示.*文件/);
    }
  }
});

test("prototype: task tabs reset on another task and reject stale or invalid controls", () => {
  const s = fixture();
  const controller = createWorkspace97Controller({ state: s, render() {}, api: {} });
  const [a, b] = s.snapshot.tasks;
  const click = (action, data = {}, isConnected = true) =>
    controller.handleClick({}, { dataset: { action, ...data }, isConnected });
  click("ws97-task-open", { id: a.task.id });
  click("ws97-task-tab", { id: a.task.id, tab: "files" });
  assert.equal(s.workspace97.drawerTab, "files");
  click("ws97-task-tab", { id: a.task.id, tab: "changes" }, false);
  assert.equal(s.workspace97.drawerTab, "files");
  click("ws97-task-open", { id: b.task.id });
  assert.equal(s.workspace97.drawerTab, "detail");
  click("ws97-task-tab", { id: a.task.id, tab: "history" });
  click("ws97-task-tab", { id: b.task.id, tab: "invalid" });
  assert.equal(s.workspace97.drawerTab, "detail");
});

test("prototype: approval summary reports real statuses and keeps unavailable SLA explicit", () => {
  const html = renderApprovalPage(fixture());
  assert.match(html, /aria-label="审批摘要"/);
  for (const label of ["待处理", "已授权", "已拒绝", "时效未提供"]) assert.ok(html.includes(label));
  assert.doesNotMatch(html, /T4 2h|T3 8h|本会话已处理/);
});

const { renderPool } = await import("../apps/console/public/requirement-pool.js");
const { workbenchScope } = await import("../apps/console/public/workbench-model.js");

test("prototype: requirement update and priority ordering use GitHub records and keep source state unchanged", () => {
  const s = fixture();
  s.mode = "live";
  const items = [
    { number: 1, kind: "issue", title: "较早高优先", state: "open", labels: ["P0"], updatedAt: "2026-12-30T12:00:00Z" },
    { number: 2, kind: "issue", title: "较新低优先", state: "open", labels: ["P3"], updatedAt: "2026-12-31T12:00:00Z" },
    { number: 3, kind: "issue", title: "无效时间", state: "open", labels: [], updatedAt: "invalid" },
  ];
  const w = s.workbench = { view: "requirements", tab: "github-issues", scope: workbenchScope(s),
    data: { source: "github", sync: { sourceInstanceId: "github:" + s.snapshot.project.repo }, items } };
  const controller = createWorkspace97Controller({ state: s, render() {}, api: {} });
  const ids = () => [...renderPool(s, w, "").matchAll(/id="req-open-([0-9]+)"/g)].map(m => Number(m[1]));
  assert.deepEqual(ids(), [2, 1, 3]);
  controller.handleChange({ target: { id: "wb-req-sort", value: "priority-desc" } });
  assert.deepEqual(ids(), [1, 2, 3]);
  assert.deepEqual(items.map(i => i.number), [1, 2, 3]);
  w.scope = "previous-session";
  controller.handleChange({ target: { id: "wb-req-sort", value: "updated-desc" } });
  assert.equal(w.reqSort, "priority-desc");
});

test("prototype: unread requirement inbox does not claim zero personal todos", () => {
  const s = fixture();
  s.view = "approvals";
  s.approvalScope = "requirements";
  assert.match(renderApprovalPage(s), /本页待办.*未读取/);
});
