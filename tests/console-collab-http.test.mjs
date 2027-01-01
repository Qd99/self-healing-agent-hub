import test from "node:test";
import assert from "node:assert/strict";
import { createV20Hub } from "./helpers/v20-hub.mjs";
import { createApiClient } from "../apps/console/public/api-client.js";
import { createCollabController } from "../apps/console/public/collab-controller.js";
import {
  renderAgentsPage,
  renderRoomsPage,
  renderDmPage,
  renderCollabSidebar,
} from "../apps/console/public/collab-views.js";

const base = "/api/healing/superagent";
const keyA = "fixture-model-key-1111",
  keyB = "fixture-model-key-2222";

function install(t, name, value) {
  const old = Object.getOwnPropertyDescriptor(globalThis, name);
  Object.defineProperty(globalThis, name, { configurable: true, value });
  t.after(() =>
    old
      ? Object.defineProperty(globalThis, name, old)
      : delete globalThis[name],
  );
}

async function until(check, label) {
  for (let i = 0; i < 300; i++) {
    if (check()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.fail("等待真实 HTTP 完成超时：" + label);
}

test("collaboration UI uses real session HTTP for pairing, rooms, dispatch, models, budgets and revocation", async (t) => {
  const hub = await createV20Hub(t, {
    integrationsEnv: { SUPERAGENT_MASTER_KEY: "isolated-http-fixture-master" },
  });
  const session = await hub.login();
  const calls = [],
    notices = [];
  const client = createApiClient({
    fetch: async (path, options) => {
      const response = await fetch(hub.base + path, {
        ...options,
        headers: {
          ...options.headers,
          Cookie: session.cookie,
          Origin: hub.base,
        },
      });
      calls.push({
        path,
        method: options.method,
        status: response.status,
        csrf:
          options.method === "GET" ||
          options.headers["X-Heal-CSRF"] === session.csrf,
        noBearer: !options.headers.Authorization,
      });
      return response;
    },
  });
  client.setSnapshot(session.body.snapshot);
  const doc = new EventTarget();
  doc.querySelector = () => ({ value: keyB });
  install(t, "document", doc);
  install(t, "window", { confirm: () => true });
  install(t, "EventSource", undefined);
  install(
    t,
    "FormData",
    class extends Map {
      constructor(form) {
        super(Object.entries(form.values));
      }
    },
  );
  const state = {
    mode: "live",
    view: "agents",
    snapshot: session.body.snapshot,
  };
  let ctrl;
  ctrl = createCollabController({
    state,
    api: client,
    render() {},
    toast: (message) => notices.push(message),
    go(view) {
      state.view = view;
      ctrl.sync();
    },
  });
  t.after(ctrl.reset);
  const click = (action, id, form) =>
    ctrl.handleClick({}, { dataset: { action: "collab-" + action, id }, form });
  const submit = (id, values, dataset = {}) =>
    ctrl.handleSubmit({ preventDefault() {}, target: { id, values, dataset } });
  const idle = () =>
    until(() => !state.collab.busy && !state.collab.loading, "写入与列表刷新");
  const sync = async (view) => {
    if (view) state.view = view;
    ctrl.sync();
    await until(() => state.collab.loaded && !state.collab.loading, "读取协作");
  };
  const raw = async (path, body, expected = 200) => {
    const response = await hub.request(base + path, { method: "POST", body });
    assert.equal(response.status, expected);
    return response.json();
  };
  await sync();
  assert.match(renderAgentsPage(state), /暂无 Agent/);
  const pair = async (name) => {
    click("pairing-create");
    await idle();
    const result = await raw(
      "/register",
      {
        pairingCode: state.collab.pairing.pairingCode,
        agentName: name,
        machineName: name + "-machine",
        os: "fixture-os",
        clis: [{ name: "codex", version: "test" }],
      },
      201,
    );
    await sync();
    assert.match(renderAgentsPage(state), new RegExp(name));
    return result;
  };
  const first = await pair("http-agent-a"),
    second = await pair("http-agent-b");
  assert.equal(state.collab.agents.length, 2);
  assert.ok(
    state.collab.rooms.some((room) =>
      room.memberAgentIds.includes(first.agent.id),
    ),
  );

  await sync("rooms");
  click("room-create-open");
  submit("collab-room-form", {
    type: "task",
    name: "HTTP 任务房间",
    issueNumber: "17",
    prNumber: "",
  });
  await idle();
  const roomId = state.collab.selectedRoom;
  const room = state.collab.rooms.find((r) => r.id === roomId);
  assert.equal(room.issueNumber, 17);
  assert.equal(room.prNumber, null);
  assert.match(renderCollabSidebar(state), /HTTP 任务房间/);
  assert.doesNotMatch(renderRoomsPage(state), /class="collab-rooms"/);
  click("mention", first.agent.id, { dataset: { room: roomId } });
  submit(
    "collab-message-form",
    { text: "真实 HTTP 群聊派活" },
    { room: roomId },
  );
  await idle();
  let runs = (await client.superagentRuns()).runs;
  const groupRun = runs.find((r) => r.task === "真实 HTTP 群聊派活");
  assert.equal(groupRun.agentId, first.agent.id);
  assert.equal(groupRun.roomId, roomId);
  assert.equal(groupRun.status, "queued");
  await raw("/node/claim", { nodeCredential: first.nodeCredential });
  await raw("/node/runs/" + groupRun.id + "/report", {
    nodeCredential: first.nodeCredential,
    status: "running",
    progress: "受控节点正在验证",
  });
  await raw("/node/runs/" + groupRun.id + "/report", {
    nodeCredential: first.nodeCredential,
    status: "completed",
    cost: 0.75,
    progress: "受控节点验证完成",
  });
  await sync();
  click("agent-open", first.agent.id);
  await until(() => state.collab.configLoaded, "开发页配置");
  assert.match(renderRoomsPage(state), /受控节点验证完成|已完成/);
  click("inspector-tab", "history");
  assert.match(renderRoomsPage(state), /真实 HTTP 群聊派活/);

  click("dm-start", second.agent.id);
  await idle();
  const dmId = state.collab.selectedDm;
  assert.equal(state.view, "dm");
  assert.deepEqual(
    state.collab.rooms.find((r) => r.id === dmId).memberAgentIds,
    [second.agent.id],
  );
  const before = calls.length;
  submit(
    "collab-message-form",
    { text: "错误私聊 @" + first.agent.id },
    { room: dmId },
  );
  await idle();
  assert.equal(calls.length, before, "跨成员派活在请求前拒绝");
  click("mention", second.agent.id, { dataset: { room: dmId } });
  submit("collab-message-form", { text: "真实 HTTP 私聊派活" }, { room: dmId });
  await idle();
  runs = (await client.superagentRuns()).runs;
  assert.equal(
    runs.find((r) => r.task === "真实 HTTP 私聊派活").agentId,
    second.agent.id,
  );
  assert.match(renderDmPage(state), /真实 HTTP 私聊派活/);

  await sync("agents");
  click("config-open", first.agent.id);
  await until(() => state.collab.configLoaded, "模型读取");
  const fields = {
    provider: "openai",
    model: "fixture-model",
    temperature: "0.25",
    contextLimit: "16000",
    toolPermissions: "read, git",
    freeTier: "on",
    budgetPerRun: "2",
    budgetDaily: "5",
    apiKey: keyA,
  };
  submit("collab-config-form", fields, { agent: first.agent.id });
  await idle();
  let saved = (await client.superagentModelConfig(first.agent.id)).config;
  assert.equal(saved.keyMasked, "••••1111");
  assert.deepEqual(saved.params, {
    temperature: 0.25,
    contextLimit: 16000,
    toolPermissions: ["read", "git"],
  });
  assert.equal(saved.freeTier, true);
  assert.doesNotMatch(renderAgentsPage(state), /fixture-model-key/);
  submit(
    "collab-config-form",
    { ...fields, model: "fixture-model-updated", apiKey: "", budgetDaily: "" },
    { agent: first.agent.id },
  );
  await idle();
  saved = (await client.superagentModelConfig(first.agent.id)).config;
  assert.equal(saved.budgetDaily, null);
  assert.equal(saved.keyMasked, "••••1111");
  assert.equal(saved.freeTier, true);
  assert.equal(
    (await client.superagentModelConfig(second.agent.id)).config,
    null,
  );

  click("inspector-tab", "detail");
  submit(
    "collab-run-form",
    { task: "预算应拒绝", estimatedCost: "3" },
    { agent: first.agent.id },
  );
  await idle();
  assert.match(state.collab.actionError, /超过单 Run 预算/);
  assert.equal(state.collab.runDrafts.get(first.agent.id).task, "预算应拒绝");
  assert.equal(
    (await client.superagentRuns()).runs.some((r) => r.task === "预算应拒绝"),
    false,
  );
  submit(
    "collab-run-form",
    { task: "预算内直接派活", estimatedCost: "1" },
    { agent: first.agent.id },
  );
  await idle();
  assert.equal(
    (await client.superagentRuns()).runs.find(
      (r) => r.task === "预算内直接派活",
    ).estimatedCost,
    1,
  );

  click("inspector-tab", "model");
  click("key-rotate", first.agent.id);
  await idle();
  assert.match(renderAgentsPage(state), /••••2222/);
  click("key-revoke", first.agent.id);
  await idle();
  assert.equal(state.collab.config.keyStatus, "revoked");
  await assert.rejects(
    client.superagentCreateRun({ agentId: first.agent.id, task: "撤销后禁止" }),
    (error) => error.code === "MODEL_KEY_REVOKED",
  );
  click("revoke", first.runtime.id);
  await idle();
  assert.equal(
    state.collab.agents.find((a) => a.id === first.agent.id).status,
    "offline",
  );
  await raw("/heartbeat", { nodeCredential: first.nodeCredential }, 401);
  assert.equal(
    state.collab.agents.find((a) => a.id === second.agent.id).status,
    "online",
  );
  assert.ok(calls.every((call) => call.csrf && call.noBearer));
  for (const [method, path, code] of [
    ["POST", "/pairing-codes", 201],
    ["POST", "/rooms", 201],
    ["POST", "/rooms/" + roomId + "/messages", 201],
    ["POST", "/rooms/" + dmId + "/messages", 201],
    ["PUT", "/agents/" + first.agent.id + "/model-config", 200],
    ["POST", "/agents/" + first.agent.id + "/key/rotate", 200],
    ["DELETE", "/agents/" + first.agent.id + "/key", 200],
    ["POST", "/runs", 409],
    ["POST", "/runs", 201],
    ["POST", "/runtimes/" + first.runtime.id + "/revoke", 200],
  ])
    assert.ok(
      calls.some(
        (call) =>
          call.method === method &&
          call.path === base + path &&
          call.status === code,
      ),
      method + " " + path,
    );
  const csrfRejected = await hub.request(base + "/rooms", {
    method: "POST",
    headers: { Cookie: session.cookie, Origin: hub.base },
    body: { name: "不得创建", type: "task" },
  });
  assert.equal(csrfRejected.status, 403);
  assert.equal(
    (await client.superagentRooms()).rooms.some((r) => r.name === "不得创建"),
    false,
  );
  assert.ok(notices.includes("Key 已撤销"));
});
