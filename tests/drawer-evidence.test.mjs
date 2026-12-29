import test from "node:test";
import assert from "node:assert/strict";
import { createDemoSnapshot } from "../apps/console/public/data.js";
import { renderShell } from "../apps/console/public/views.js";
import { taskDrawer } from "../apps/console/public/workspace97-views.js";

function fixture() {
  const snapshot = createDemoSnapshot(Date.now());
  const item = snapshot.tasks[0];
  item.proposal = { id: "proposal-one" };
  item.evidence = { checksPass: ["proposal-good"], checksFail: [] };
  const state = {
    snapshot, mode: "demo", view: "overview", days: 7,
    workspace97: { drawerTaskId: item.task.id },
  };
  return { item, state };
}

test("the drawer keeps execution failure distinct from successful proposal checks", () => {
  const { item, state } = fixture();
  item.result = {
    action: "failed", success: false,
    evidence: { checksPass: [], checksFail: ["execution-red"] },
  };
  const html = taskDrawer(state);
  assert.match(html, /候选方案验证证据[\s\S]*proposal-good[\s\S]*执行结果证据[\s\S]*execution-red/);
  assert.doesNotMatch(html, /执行结果尚未回传/);
  delete item.result;
  assert.match(taskDrawer(state), /proposal-good[\s\S]*执行结果尚未回传/);
  assert.doesNotMatch(taskDrawer(state), /execution-red/);
});

test("a read-only wall shows the queue size without claiming the viewer may approve", () => {
  const { state } = fixture();
  state.snapshot.capabilities = { approve: false };
  const html = renderShell({ ...state, reportScreen: true });
  assert.match(html, /待审批任务数/);
  assert.doesNotMatch(html, /当前可审批节点/);
});
