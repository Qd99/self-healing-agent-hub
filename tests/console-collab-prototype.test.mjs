import test from "node:test";
import assert from "node:assert/strict";
import { deferred } from "../apps/console/test/helpers/snapshot.mjs";
import { createCollabController } from "../apps/console/public/collab-controller.js";
import * as views from "../apps/console/public/collab-views.js";

const tick = () => new Promise((resolve) => setImmediate(resolve));
const agent = {
  id: "agent-0001",
  name: "实际 Agent",
  status: "online",
  runtime: {
    id: "runtime-01",
    machineName: "测试机",
    clis: [{ name: "codex", version: "1" }],
  },
};
const config = {
  agentId: agent.id,
  provider: "openai",
  model: "real-model",
  params: {
    temperature: 0.4,
    contextLimit: 32000,
    toolPermissions: ["read", "git"],
  },
  freeTier: true,
  budgetPerRun: 2,
  budgetDaily: 5,
  keyStatus: "active",
  keyMasked: "••••1111",
};

async function fixture(t, overrides = {}) {
  t.mock.method(globalThis, "setInterval", () => 1);
  t.mock.method(globalThis, "FormData", function (form) {
    return new Map(Object.entries(form.values));
  });
  const doc = new EventTarget();
  doc.querySelector = () => null;
  const previous = Object.getOwnPropertyDescriptor(globalThis, "document");
  Object.defineProperty(globalThis, "document", {
    configurable: true,
    value: doc,
  });
  t.after(() =>
    previous
      ? Object.defineProperty(globalThis, "document", previous)
      : delete globalThis.document,
  );
  const state = {
    mode: "live",
    view: "agents",
    snapshot: { project: { id: "p", repo: "a/p" }, csrfToken: "session-a" },
  };
  let saved = structuredClone(config);
  const writes = [],
    notices = [];
  const api = {
    superagentRooms: async () => ({ rooms: [] }),
    superagentAgents: async () => ({ agents: [agent] }),
    superagentRuns: async () => ({ runs: [] }),
    superagentModelConfig: async () => ({ config: saved }),
    superagentUsage: async () => ({
      usage: { agentId: agent.id, dailySpend: 1, costTotal: 3, runCount: 2 },
    }),
    superagentPutModelConfig: async (id, body) => {
      writes.push([id, body]);
      saved = { ...saved, ...body };
      return { config: saved };
    },
    superagentRotateKey: async () => ({
      config: (saved = { ...saved, keyMasked: "••••2222" }),
    }),
    ...overrides,
  };
  const ctrl = createCollabController({
    state,
    api,
    render() {},
    toast: (message) => notices.push(message),
  });
  const click = (action, id = agent.id) =>
    ctrl.handleClick({}, { dataset: { action: "collab-" + action, id } });
  const submit = (id, values, dataset = {}) =>
    ctrl.handleSubmit({
      preventDefault() {},
      target: { id, dataset: { agent: agent.id, ...dataset }, values },
    });
  const html = () => views.renderAgentsPage(state);
  ctrl.sync();
  await tick();
  t.after(ctrl.reset);
  return { state, api, ctrl, click, submit, html, writes, notices, doc };
}

test("saving a loaded model config keeps its real parameters and free-tier setting", async (t) => {
  const f = await fixture(t);
  f.click("config-open");
  await tick();
  f.submit("collab-config-form", {
    provider: "openai",
    model: "real-model",
    budgetPerRun: "2",
    budgetDaily: "5",
    temperature: "0.4",
    contextLimit: "32000",
    toolPermissions: "read, git",
    freeTier: "on",
    apiKey: "",
  });
  await tick();
  assert.deepEqual(f.writes[0][1].params, config.params);
  assert.equal(f.writes[0][1].freeTier, true);
  assert.equal(Object.hasOwn(f.writes[0][1], "apiKey"), false);
});

test("a failed config read cannot submit an empty replacement; retry restores the real form", async (t) => {
  const f = await fixture(t, {
    superagentModelConfig: async () => {
      throw Error("配置服务失败");
    },
  });
  f.click("config-open");
  await tick();
  assert.match(f.html(), /配置服务失败/);
  assert.doesNotMatch(f.html(), /id="collab-config-form"/);
  f.submit("collab-config-form", { provider: "overwrite", model: "wrong" });
  await tick();
  assert.deepEqual(f.writes, []);
  f.api.superagentModelConfig = async () => ({ config });
  f.click("config-retry");
  await tick();
  assert.match(f.html(), /value="real-model"/);
});

test("a successful key rotation updates the mask from the response", async (t) => {
  const f = await fixture(t);
  f.click("config-open");
  await tick();
  f.doc.querySelector = () => ({ value: "fixture-new-key" });
  f.click("key-rotate");
  await tick();
  assert.match(f.html(), /••••2222/);
  assert.doesNotMatch(f.html(), /••••1111|fixture-new-key/);
});

test("late config reads for the same agent cannot replace a reopened form or a new session", async (t) => {
  const old = deferred();
  const f = await fixture(t, { superagentModelConfig: () => old.promise });
  f.click("config-open");
  f.click("config-close");
  f.api.superagentModelConfig = async () => ({
    config: { ...config, model: "new-model" },
  });
  f.click("config-open");
  await tick();
  old.resolve({ config });
  await tick();
  assert.match(f.html(), /value="new-model"/);
  assert.doesNotMatch(f.html(), /value="real-model"/);
  f.state.snapshot = { ...f.state.snapshot, csrfToken: "session-b" };
  assert.doesNotMatch(f.html(), /new-model|实际 Agent/);
});

test("the sidebar fragment, mobile pane controls and model inspector respect their current owner", async (t) => {
  const f = await fixture(t);
  const c = f.state.collab;
  const room = { id: "room-0001", type: "project", name: "实际房间" };
  c.rooms = [room];
  c.selectedRoom = room.id;
  f.state.view = "rooms";
  const side = views.renderCollabSidebar(f.state);
  assert.match(side, /实际房间/);
  assert.doesNotMatch(views.renderRoomsPage(f.state), /class="collab-rooms"/);
  assert.match(views.renderRoomsPage(f.state), /data-action="open-nav">房间/);
  assert.match(
    views.renderRoomsPage(f.state),
    /data-id=""[^>]*disabled>开发页/,
  );
  f.click("agent-open");
  await tick();
  assert.match(views.renderRoomsPage(f.state), /实际 Agent/);
  f.click("inspector-tab", "model");
  const otherAgent = { ...agent, id: "agent-0002", name: "另一个 Agent" };
  c.agents.push(otherAgent);
  c.selectedAgent = otherAgent.id; // Same entry used by the global search.
  assert.doesNotMatch(views.renderRoomsPage(f.state), /value="real-model"/);
  assert.doesNotMatch(
    views.renderRoomsPage(f.state),
    /data-agent="agent-0002"[^]*value="real-model"/,
  );
  f.state.snapshot = { ...f.state.snapshot, csrfToken: "session-b" };
  assert.equal(views.renderCollabSidebar(f.state), "");
});

test("the direct Run editor keeps its disclosure and draft through a live refresh", async (t) => {
  const f = await fixture(t);
  f.click("agent-open");
  await tick();
  const panel = {
    classList: { contains: (name) => name === "collab-dispatch" },
    dataset: { agent: agent.id },
    open: true,
  };
  const toggle = () => {
    const event = new Event("toggle");
    Object.defineProperty(event, "target", { value: panel });
    f.doc.dispatchEvent(event);
  };
  toggle();
  f.ctrl.handleInput({
    target: {
      id: "collab-run-task",
      name: "task",
      value: "正在编辑的实际任务",
      form: { id: "collab-run-form", dataset: { agent: agent.id } },
    },
  });
  f.ctrl.sync();
  await tick();
  assert.match(f.html(), /class="collab-dispatch"[^>]* open>/);
  assert.match(f.html(), /正在编辑的实际任务/);
  panel.open = false;
  toggle();
  assert.doesNotMatch(f.html(), /class="collab-dispatch"[^>]* open>/);
  f.ctrl.reset();
  assert.equal(f.state.collab.dispatchOpen.size, 0);
});

const room = { id: "room-0001", type: "project", name: "计划房间" };
const otherRoom = { id: "room-0002", type: "task", name: "其他房间" };
const plan = {
  id: "plan-0001",
  goal: "受控真实契约",
  roomId: room.id,
  status: "blocked",
  nodes: [
    {
      key: "one",
      title: "待指派节点",
      dependsOn: [],
      status: "unassigned",
      runId: null,
    },
  ],
};

async function plansFixture(t, overrides = {}) {
  const f = await fixture(t, {
    superagentRooms: async () => ({ rooms: [room, otherRoom] }),
    superagentMessages: async () => ({ messages: [] }),
    superagentPlans: async () => ({ plans: [plan] }),
    superagentPlan: async () => ({ plan, progress: { done: 0, total: 1 } }),
    ...overrides,
  });
  f.state.view = "rooms";
  f.ctrl.sync();
  await tick();
  f.click("plans-toggle");
  await tick();
  f.roomsHtml = () => views.renderRoomsPage(f.state);
  return f;
}

test("plan discovery errors and malformed lists stay retryable instead of looking empty", async (t) => {
  const f = await plansFixture(t, {
    superagentPlans: async () => ({ plans: [null] }),
  });
  assert.match(f.roomsHtml(), /计划列表响应格式无效/);
  assert.doesNotMatch(f.roomsHtml(), /暂无计划/);
  f.api.superagentPlans = async () => ({ plans: [] });
  f.click("plans-retry");
  await tick();
  assert.match(f.roomsHtml(), /暂无计划/);
});

test("late plan detail reads cannot replace a newer read, another room or a new session", async (t) => {
  const first = deferred();
  const f = await plansFixture(t, { superagentPlan: () => first.promise });
  f.api.superagentPlan = async () => ({
    plan: { ...plan, goal: "较新计划详情" },
    progress: { done: 0, total: 1 },
  });
  f.click("plan-select", plan.id);
  await tick();
  first.resolve({ plan, progress: { done: 0, total: 1 } });
  await tick();
  assert.equal(f.state.collab.plan.goal, "较新计划详情");
  const late = deferred();
  f.api.superagentPlan = () => late.promise;
  f.click("plan-select", plan.id);
  f.click("room-select", otherRoom.id);
  await tick();
  late.resolve({ plan, progress: { done: 0, total: 1 } });
  await tick();
  assert.doesNotMatch(f.roomsHtml(), /待指派节点|较新计划详情|受控真实契约/);
  f.state.snapshot = { ...f.state.snapshot, csrfToken: "replacement" };
  assert.doesNotMatch(f.roomsHtml(), /其他房间/);
});
