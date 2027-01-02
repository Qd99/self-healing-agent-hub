import test from "node:test";
import assert from "node:assert/strict";
import { createV20Hub } from "./helpers/v20-hub.mjs";
import { createApiClient } from "../apps/console/public/api-client.js";
import { createCollabController } from "../apps/console/public/collab-controller.js";
import { renderRoomsPage } from "../apps/console/public/collab-views.js";

const base = "/api/healing/superagent";
async function until(check) {
  for (let i = 0; i < 300; i++) {
    if (check()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.fail("计划 HTTP 操作未在时限内完成");
}

test("real plan HTTP creates a DAG, rejects active replay, retries failure, reassigns and preserves approval gates", async (t) => {
  const hub = await createV20Hub(t);
  const session = await hub.login();
  const requests = [];
  const api = createApiClient({
    fetch: async (path, options) => {
      const result = await fetch(hub.base + path, {
        ...options,
        headers: {
          ...options.headers,
          Cookie: session.cookie,
          Origin: hub.base,
        },
      });
      requests.push({ method: options.method, path, status: result.status });
      return result;
    },
  });
  api.setSnapshot(session.body.snapshot);
  const raw = async (path, body, code = 200) => {
    const response = await hub.request(base + path, { method: "POST", body });
    assert.equal(response.status, code);
    return response.json();
  };
  const register = async (name) => {
    const { pairingCode } = await api.superagentPairingCode({});
    return raw(
      "/register",
      { pairingCode, agentName: name, machineName: name, clis: [] },
      201,
    );
  };
  const a = await register("plan-agent-a"),
    b = await register("plan-agent-b");
  t.mock.method(globalThis, "FormData", function (form) {
    return new Map(Object.entries(form.values));
  });
  const state = {
    mode: "live",
    view: "rooms",
    snapshot: session.body.snapshot,
  };
  const notices = [];
  const ctrl = createCollabController({
    state,
    api,
    render() {},
    toast: (message) => notices.push(message),
  });
  t.after(ctrl.reset);
  const click = (action, id, node) =>
    ctrl.handleClick(
      { preventDefault() {} },
      { dataset: { action: "collab-" + action, id, node } },
    );
  const submit = (id, values, dataset) =>
    ctrl.handleSubmit({ preventDefault() {}, target: { id, values, dataset } });
  const idle = () =>
    until(
      () =>
        !state.collab.busy &&
        !state.collab.loading &&
        !state.collab.plansLoading &&
        !state.collab.planLoading,
    );
  const sync = async () => {
    ctrl.sync();
    await idle();
  };
  await sync();
  click("plans-toggle");
  await idle();
  assert.match(renderRoomsPage(state), /暂无计划/);
  click("plan-create-open");
  click("plan-add-node");
  const roomId = state.collab.selectedRoom;
  const fields = {
    goal: "真实依赖与审批边界",
    mode: "custom",
    "node-0-key": "analyze",
    "node-0-title": "实际分析",
    "node-0-agentId": a.agent.id,
    "node-0-dependsOn": "",
    "node-0-requiredCapabilities": "",
    "node-0-estimatedCost": "0",
    "node-1-key": "publish",
    "node-1-title": "人工发布申请",
    "node-1-dependsOn": "analyze",
    "node-1-requiredCapabilities": "",
    "node-1-estimatedCost": "",
    "node-1-agentId": "",
    "node-1-gated": "on",
  };
  submit(
    "collab-plan-create-form",
    { ...fields, "node-0-dependsOn": "publish" },
    { room: roomId },
  );
  await idle();
  assert.match(state.collab.actionError, /环/);
  assert.equal(
    state.collab.planDrafts.get(roomId).nodes[0].dependsOn,
    "publish",
  );
  assert.equal(state.collab.plans.length, 0);
  submit("collab-plan-create-form", fields, { room: roomId });
  await idle();
  let plan = state.collab.plan;
  assert.equal(plan.goal, fields.goal);
  assert.equal(plan.nodes[0].status, "dispatched");
  assert.equal(plan.nodes[1].status, "pending");
  assert.deepEqual(plan.nodes[1].dependsOn, ["analyze"]);
  assert.equal(plan.nodes[1].gated, true);
  assert.match(renderRoomsPage(state), /计划依赖图/);
  const patches = () => requests.filter((r) => r.method === "PATCH").length;
  click("plan-node-retry", plan.id, "analyze");
  submit(
    "node-form",
    { agentId: b.agent.id },
    { collabForm: "plan-node", plan: plan.id, node: "analyze" },
  );
  await idle();
  assert.equal(patches(), 0, "活动 Run 在客户端即拒绝重复派活");
  const finish = async (node, runId, status) => {
    await raw("/node/claim", { nodeCredential: node.nodeCredential });
    await raw("/node/runs/" + runId + "/report", {
      nodeCredential: node.nodeCredential,
      status: "running",
    });
    await raw("/node/runs/" + runId + "/report", {
      nodeCredential: node.nodeCredential,
      status,
      progress: "真实节点回执",
    });
    await sync();
  };
  const firstRun = plan.nodes[0].runId;
  await finish(a, firstRun, "failed");
  click("plan-node-retry", plan.id, "analyze");
  await idle();
  plan = state.collab.plan;
  assert.notEqual(plan.nodes[0].runId, firstRun);
  assert.equal(plan.nodes[0].status, "dispatched");
  assert.equal(patches(), 1);
  await finish(a, plan.nodes[0].runId, "failed");
  submit(
    "node-form",
    { agentId: b.agent.id },
    { collabForm: "plan-node", plan: plan.id, node: "analyze" },
  );
  await idle();
  plan = state.collab.plan;
  assert.equal(plan.nodes[0].agentId, b.agent.id);
  assert.equal(patches(), 2);
  await finish(b, plan.nodes[0].runId, "completed");
  plan = state.collab.plan;
  assert.equal(plan.nodes[0].status, "completed");
  assert.equal(plan.nodes[1].status, "waiting_approval");
  assert.equal(plan.nodes[1].runId, null);
  assert.deepEqual(state.collab.planProgress, { done: 1, total: 2 });
  click("plan-node-retry", plan.id, "publish");
  click("plan-node-retry", plan.id, "analyze");
  assert.equal(patches(), 2, "审批节点与完成节点保持不变");
  assert.match(renderRoomsPage(state), /审批节点需总控在获准流程中处理/);

  click("plan-create-open");
  submit(
    "collab-plan-create-form",
    { goal: "真实三步模板", mode: "default" },
    { room: roomId },
  );
  await idle();
  assert.deepEqual(
    state.collab.plan.nodes.map((n) => n.key),
    ["analyze", "implement", "verify"],
  );
  const created = state.collab.plan;
  assert.ok(
    requests.some(
      (r) =>
        r.method === "POST" && r.path === base + "/plans" && r.status === 201,
    ),
  );
  assert.ok(
    requests.some(
      (r) => r.method === "GET" && r.path === base + "/plans/" + created.id,
    ),
  );
  assert.ok(
    requests.some((r) => r.method === "GET" && r.path === base + "/plans"),
  );
  assert.ok(
    requests.some(
      (r) =>
        r.method === "PATCH" &&
        r.path === base + "/plans/" + plan.id + "/nodes/analyze" &&
        r.status === 200,
    ),
  );
  const { room: other } = await api.superagentCreateRoom({
    name: "隔离房间",
    type: "task",
  });
  await sync();
  click("room-select", other.id);
  await idle();
  assert.doesNotMatch(
    renderRoomsPage(state),
    /真实依赖与审批边界|真实三步模板|实际分析/,
  );
  const count = requests.filter(
    (r) => r.method === "POST" && r.path.endsWith("/plans"),
  ).length;
  submit(
    "collab-plan-create-form",
    { goal: "旧表单不得跨房间", mode: "default" },
    { room: roomId },
  );
  await idle();
  assert.equal(
    requests.filter((r) => r.method === "POST" && r.path.endsWith("/plans"))
      .length,
    count,
  );
  state.snapshot = { ...state.snapshot, csrfToken: "replacement-session" };
  assert.doesNotMatch(renderRoomsPage(state), /隔离房间|计划依赖图/);
  assert.ok(notices.includes("计划已更新，请查看实际节点状态"));
});
