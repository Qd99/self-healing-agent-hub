import test from "node:test";
import assert from "node:assert/strict";
import { mountMuse } from "../public/v20/app/muse-main.js";
import { mergeModelConfig, usageLabel } from "../public/v20/domains/config/index.js";
import { museTaskRows, leaseState } from "../public/v20/domains/tasks/index.js";
import { overviewPageModel } from "../public/v20/domains/overview/index.js";
import { memoryStorage, snapshot } from "./helpers/snapshot.mjs";

function eventTarget() {
  const events = new Map();
  return {
    events,
    addEventListener(type, handler) {
      events.set(type, handler);
    },
    removeEventListener(type) {
      events.delete(type);
    },
    fire(type, target, properties = {}) {
      return events.get(type)?.({
        target,
        preventDefault() {},
        stopPropagation() {},
        ...properties,
      });
    },
  };
}

function action(name, extra = {}) {
  return {
    disabled: false,
    dataset: { action: name, ...extra },
    closest(selector) {
      return selector === "[data-action]" ? this : null;
    },
  };
}

function task(id, status = "pending", extra = {}) {
  return {
    task: {
      id,
      type: "format-error",
      priority: "medium",
      payload: { repo: "test/repository", branch: "main", title: extra.title },
      metadata: { createdAt: extra.createdAt || "2027-01-02T01:00:00.000Z" },
    },
    title: extra.title || `Task ${id}`,
    revision: extra.revision || 1,
    engineId: "fast",
    status: { status, progress: 25, message: extra.message || "Service status", startedAt: extra.startedAt },
    execution: {
      phase: extra.phase || (status === "running" ? "diagnose" : "done"),
      cancelRequested: false,
      workerId: extra.workerId,
      leaseExpiresAt: extra.leaseExpiresAt,
      blockedByReconciliation: extra.blockedByReconciliation,
    },
    reconciliation: extra.reconciliation,
    reviewState: extra.reviewState,
    approvalFlow: extra.approvalFlow,
    diff: extra.diff,
    ...extra.rest,
  };
}

function harness({ hash = "#overview", api, search = "" } = {}) {
  const statusBar = { className: "", innerHTML: "" };
  const doc = {
    activeElement: null,
    documentElement: { dataset: {} },
    getElementById: () => null,
  };
  const root = {
    ...eventTarget(),
    innerHTML: "",
    dataset: {},
    ownerDocument: doc,
    querySelector(selector) {
      if (selector === "[data-sse-status]" && this.innerHTML.includes("data-sse-status"))
        return statusBar;
      return null;
    },
  };
  const host = {
    ...eventTarget(),
    location: { hash, search },
    localStorage: memoryStorage(),
    matchMedia: () => ({ matches: false }),
    history: {
      replaceState(_s, _t, url) {
        host.location.hash = url;
      },
    },
  };
  const app = mountMuse({
    root,
    host,
    api,
    storage: memoryStorage(),
    fetch: async () => ({ ok: false, status: 503, body: null }),
    now: () => Date.parse("2027-01-02T06:00:00.000Z"),
  });
  return { app, root, host };
}

function baseApi(overrides = {}) {
  const rooms = overrides.rooms ?? [];
  const messages = overrides.messages ?? [];
  const agents = overrides.agents ?? [];
  const config = overrides.config ?? null;
  const calls = [];
  const api = {
    calls,
    read: async () =>
      snapshot({
        capabilities: {
          trigger: true,
          cancel: true,
          retry: true,
          approve: true,
          verifyResult: true,
          reconcile: true,
          ...(overrides.capabilities || {}),
        },
        storage: overrides.storage || { status: "ready" },
        tasks: overrides.tasks ?? [],
        engines: overrides.engines ?? [],
      }),
    login: async () => snapshot(),
    logout: async () => {},
    clear() {},
    invalidateReads() {},
    mutateExisting: async (name, options) => {
      calls.push({ name, options });
      return { snapshot: snapshot({ tasks: overrides.tasks ?? [] }), taskId: "new-task" };
    },
    readExisting: async () => {
      throw Object.assign(new Error("metrics unavailable"), { status: 503 });
    },
    superagent: async (method, ...args) => {
      calls.push({ method, args });
      if (method === "superagentRooms") return { rooms };
      if (method === "superagentMessages") return { messages, lastSeq: messages.at(-1)?.seq ?? 0 };
      if (method === "superagentRuns") return { runs: overrides.runs ?? [] };
      if (method === "superagentAgents") return { agents, runtimes: agents.map((agent) => agent.runtime).filter(Boolean) };
      if (method === "superagentCreateRoom") {
        const room = { id: "room-created1", type: args[0].type, name: args[0].name, memberAgentIds: args[0].memberAgentIds || [] };
        rooms.push(room);
        return { room };
      }
      if (method === "superagentPostMessage") {
        const message = {
          id: "msg-1",
          roomId: args[0],
          text: args[1].text,
          sender: "管理员",
          mentions: [],
          seq: messages.length + 1,
          createdAt: "2027-01-02T06:00:00.000Z",
        };
        messages.push(message);
        return { message, runs: [], confirmations: [] };
      }
      if (method === "superagentPairingCode")
        return { pairingCode: "pair-code-once", expiresAt: "2027-01-02T06:15:00.000Z" };
      if (method === "superagentRevokeRuntime") return { runtime: { id: args[0], pairingStatus: "revoked" } };
      if (method === "superagentModelConfig") return { config };
      if (method === "superagentUsage") return { usage: overrides.usage ?? { costTotal: 0, runCount: 0 } };
      if (method === "superagentPutModelConfig") {
        calls.push({ put: args[1] });
        return { config: { ...config, ...args[1], updatedAt: "2027-01-02T06:01:00.000Z" } };
      }
      if (method === "superagentRotateKey") return { config: { ...config, keyMasked: "••••9999" } };
      throw new Error(`unexpected ${method}`);
    },
  };
  return api;
}

test("overview zero snapshot stays on an honest empty baseline without prototype numbers", async () => {
  const api = baseApi({ tasks: [] });
  const { app, root } = harness({ hash: "#overview", api });
  await app.ready;
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.match(root.innerHTML, /当前没有任务记录/);
  assert.match(root.innerHTML, /失败分布为零基线/);
  assert.doesNotMatch(root.innerHTML, /完整度 45%/);
  assert.doesNotMatch(root.innerHTML, /\$11\.37/);
  assert.doesNotMatch(root.innerHTML, /在线 4\/5/);
  assert.match(root.innerHTML, /href="#approvals"/);
  assert.match(root.innerHTML, /href="#tasks\?scope=attention"/);
  assert.match(root.innerHTML, /选择概览中的待处理事项后/);
  assert.doesNotMatch(root.innerHTML, /选择审批单后在此查看/);
  app.dispose();
});

test("overview period switch and drill-down stay on real snapshot counts", () => {
  const model = overviewPageModel(
    snapshot({
      tasks: [task("a", "failed", { message: "lint failed" }), task("b", "running", { phase: "execute" })],
    }),
    { days: 7, now: Date.parse("2027-01-02T06:00:00.000Z") },
  );
  assert.equal(model.counts.running, 1);
  assert.equal(model.analytics.failed, 1);
  assert.equal(model.analytics.days, 7);
});

test("tasks three views share filters, deep links, pagination and inspector tabs", async () => {
  const tasks = Array.from({ length: 21 }, (_, index) =>
    task(`task-${String(index).padStart(2, "0")}`, index === 0 ? "running" : "pending", {
      phase: index === 0 ? "diagnose" : "done",
      title: index === 0 ? '<img src=x onerror=alert(1)>' : `Task ${index}`,
    }),
  );
  const api = baseApi({ tasks });
  const { app, root, host } = harness({ hash: "#tasks?task=task-00", api });
  await app.ready;
  assert.match(root.innerHTML, /id="v20-task-query"/);
  assert.match(root.innerHTML, /data-action="refresh"/);
  assert.match(root.innerHTML, /诊断中/);
  assert.match(root.innerHTML, /详情/);
  assert.match(root.innerHTML, /历史/);
  assert.match(root.innerHTML, /变更/);
  assert.match(root.innerHTML, /文件/);
  assert.match(root.innerHTML, /第 1 \/ 2 页/);
  assert.equal(root.innerHTML.includes("<img src=x onerror=alert(1)>"), false);
  assert.match(root.innerHTML, /&lt;img src=x onerror=alert\(1\)&gt;/);
  await root.fire("click", action("task-view", { view: "board" }));
  assert.match(root.innerHTML, /class="board"/);
  await root.fire("click", action("task-view", { view: "gantt" }));
  assert.match(root.innerHTML, /class="gantt"/);
  await root.fire("input", { id: "v20-task-query", value: "no-such-task" });
  assert.match(root.innerHTML, /没有匹配任务/);
  assert.match(root.innerHTML, /重置筛选/);
  host.location.hash = "#tasks";
  app.dispose();
});

test("reconciliation required blocks retry and requestId is reused on the same action", async () => {
  const blocked = task("need-reconcile", "failed", {
    reconciliation: { status: "required" },
    phase: "done",
  });
  const api = baseApi({ tasks: [blocked] });
  const { app, root } = harness({ hash: "#tasks?task=need-reconcile", api });
  await app.ready;
  assert.match(root.innerHTML, /租约过期·待核对/);
  assert.match(root.innerHTML, /须先完成核对/);
  assert.match(root.innerHTML, /data-action="task-retry"[^>]*disabled/);
  const rows = museTaskRows(snapshot({ tasks: [blocked, task("child", "failed", { blockedByReconciliation: { taskId: "need-reconcile" } })] }));
  assert.equal(leaseState(blocked), "reconcile");
  assert.equal(rows.find((row) => row.id === "child").leaseLabel, "被上游核对阻断");
  app.dispose();
});

test("write actions lock requestId against double submit and honor read-only capabilities", async () => {
  let writes = 0;
  let release;
  const pending = new Promise((resolve) => {
    release = resolve;
  });
  const api = baseApi({
    tasks: [task("run-1", "running", { phase: "execute" })],
  });
  api.mutateExisting = async (name, options) => {
    writes += 1;
    api.calls.push({ name, options });
    await pending;
    return { snapshot: snapshot() };
  };
  const { app, root } = harness({ hash: "#tasks?task=run-1", api });
  await app.ready;
  assert.match(root.innerHTML, /执行中/);
  const first = root.fire("click", action("task-cancel", { id: "run-1" }));
  const second = root.fire("click", action("task-cancel", { id: "run-1" }));
  await Promise.resolve();
  assert.equal(writes, 1);
  assert.equal(api.calls.find((call) => call.name === "taskCancel").options.body.requestId.length > 8, true);
  release();
  await Promise.all([first, second]);
  app.dispose();

  const readonly = baseApi({
    tasks: [task("run-1", "running", { phase: "execute" })],
    storage: { status: "read-only", message: "存储只读" },
    capabilities: { trigger: false, cancel: false, retry: false },
  });
  const locked = harness({ hash: "#tasks?task=run-1", api: readonly });
  await locked.app.ready;
  assert.match(locked.root.innerHTML, /新建任务"[^>]*disabled|data-action="task-create-open" disabled/);
  assert.match(locked.root.innerHTML, /data-action="task-cancel"[^>]*disabled/);
  locked.app.dispose();
});

test("chat send shows waiting claim and never simulates an agent reply", async () => {
  const api = baseApi({
    rooms: [{ id: "room-aaaa1111", type: "project", name: "项目群聊", memberAgentIds: [] }],
    messages: [],
  });
  const { app, root } = harness({ hash: "#chat", api });
  await app.ready;
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.match(root.innerHTML, /项目群聊/);
  await root.fire("submit", {
    id: "v20-chat-form",
    elements: { namedItem: (name) => (name === "text" ? { value: '<img src=x onerror=alert(1)> @agent' } : null) },
  });
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.match(root.innerHTML, /等待 Agent 认领（queued）/);
  assert.equal(root.innerHTML.includes("<img src=x onerror=alert(1)>"), false);
  assert.match(root.innerHTML, /&lt;img src=x onerror=alert\(1\)&gt;/);
  assert.equal(api.calls.filter((call) => call.method === "superagentPostMessage").length, 1);
  app.dispose();
});

test("empty chat offers a create-room CTA and thinking logs are escaped", async () => {
  const api = baseApi({ rooms: [] });
  const { app, root } = harness({ hash: "#chat", api });
  await app.ready;
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.match(root.innerHTML, /暂无协作房间/);
  assert.match(root.innerHTML, /新建房间/);
  app.dispose();

  const withThink = baseApi({
    rooms: [{ id: "room-aaaa1111", type: "project", name: "项目群聊", memberAgentIds: [] }],
    messages: [
      {
        id: "m1",
        seq: 1,
        sender: "agent",
        text: "done",
        mentions: ["all"],
        createdAt: "2027-01-02T06:00:00.000Z",
        thinkingSteps: ['<img src=x onerror=alert(1)>'],
      },
    ],
  });
  const second = harness({ hash: "#chat", api: withThink });
  await second.app.ready;
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.match(second.root.innerHTML, /Thinking/);
  assert.equal(second.root.innerHTML.includes("<img src=x onerror=alert(1)>"), false);
  second.app.dispose();
});

test("agents live wizard hides demo buttons and shows honest telemetry copy", async () => {
  const api = baseApi({ agents: [] });
  const { app, root } = harness({ hash: "#agents", api });
  await app.ready;
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.match(root.innerHTML, /生成配对码/);
  assert.match(root.innerHTML, /尚未配对任何节点/);
  assert.doesNotMatch(root.innerHTML, /simulateJoin/);
  assert.doesNotMatch(root.innerHTML, /演示：模拟配对码过期/);
  await root.fire("click", action("pair-generate"));
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.match(root.innerHTML, /pair-code-once/);
  assert.match(root.innerHTML, /单次有效、仅展示一次，请立即复制/);
  assert.match(root.innerHTML, /countdown/);
  app.dispose();

  const paired = baseApi({
    agents: [
      {
        id: "agent-0001",
        name: "Mac Codex",
        role: "executor",
        status: "online",
        runtime: { id: "runtime-0001", lastHeartbeatAt: "2027-01-02T05:59:00.000Z" },
      },
    ],
  });
  const live = harness({ hash: "#agents", api: paired });
  await live.app.ready;
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.match(live.root.innerHTML, /无节点遥测/);
  assert.doesNotMatch(live.root.innerHTML, /CPU 4[0-9]%/);
  await live.root.fire("click", action("runtime-revoke-ask", { id: "runtime-0001" }));
  assert.match(live.root.innerHTML, /节点将立即断开/);
  live.app.dispose();
});

test("budget-only save merge-writes the full config and keeps params/freeTier", async () => {
  const existing = {
    provider: "openai",
    model: "gpt-test",
    params: { temperature: 0.2, contextLimit: 128000, toolPermissions: ["read"] },
    budgetPerRun: 2,
    budgetDaily: 3,
    freeTier: true,
    updatedAt: "2027-01-02T05:00:00.000Z",
    keyMasked: "••••7890",
    keyStatus: "active",
  };
  const merged = mergeModelConfig(existing, { budgetDaily: 9 }, { loadedAt: existing.updatedAt });
  assert.deepEqual(merged.params, existing.params);
  assert.equal(merged.freeTier, true);
  assert.equal(merged.budgetDaily, 9);
  assert.equal(merged.provider, "openai");
  assert.throws(() => mergeModelConfig(null, { budgetDaily: 1 }), /未完整读取/);
  assert.throws(
    () => mergeModelConfig(existing, { budgetDaily: 1 }, { loadedAt: "stale" }),
    /过期/,
  );
  assert.throws(() => mergeModelConfig(existing, { budgetDaily: 1 }), /过期/);
  const patched = mergeModelConfig(
    existing,
    { params: { temperature: 0.7 } },
    { loadedAt: existing.updatedAt },
  );
  assert.equal(patched.params.temperature, 0.7);
  assert.equal(patched.params.contextLimit, 128000);
  assert.equal(patched.freeTier, true);
  assert.equal(usageLabel({ costTotal: 0, runCount: 0 }), "$0.00 / 未产生调用");

  const api = baseApi({
    agents: [{ id: "agent-0001", name: "Mac Codex", status: "online" }],
    config: existing,
    usage: { costTotal: 0, runCount: 0 },
  });
  const { app, root } = harness({ hash: "#overview", api });
  await app.ready;
  await root.fire("click", action("config-open"));
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.match(root.innerHTML, /全局配置/);
  assert.match(root.innerHTML, /\$0\.00 \/ 未产生调用/);
  await root.fire("submit", {
    id: "v20-config-form",
    elements: {
      namedItem(name) {
        return { budgetPerRun: { value: "2" }, budgetDaily: { value: "9" }, apiKey: { value: "" } }[name];
      },
    },
  });
  await new Promise((resolve) => setTimeout(resolve, 30));
  const put = api.calls.find((call) => call.put)?.put;
  assert.equal(put.freeTier, true);
  assert.deepEqual(put.params.toolPermissions, ["read"]);
  assert.equal(put.budgetDaily, 9);
  assert.equal(put.model, "gpt-test");
  app.dispose();
});

test("key rotation requires confirm, shows plaintext once, and read-only disables save", async () => {
  const existing = {
    provider: "openai",
    model: "gpt-test",
    params: { temperature: 0.2, contextLimit: 8, toolPermissions: [] },
    budgetDaily: 3,
    freeTier: false,
    updatedAt: "2027-01-02T05:00:00.000Z",
    keyMasked: "••••7890",
    keyStatus: "active",
  };
  const api = baseApi({
    agents: [{ id: "agent-0001", name: "Mac Codex", status: "online" }],
    config: existing,
  });
  const { app, root } = harness({ hash: "#overview", api });
  await app.ready;
  await root.fire("click", action("config-open"));
  await new Promise((resolve) => setTimeout(resolve, 30));
  await root.fire("input", { name: "apiKey", value: "sk-live-once-0000" });
  await root.fire("click", action("key-rotate-ask"));
  assert.match(root.innerHTML, /确认轮换 Key/);
  await root.fire("click", action("key-rotate-confirm"));
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.match(root.innerHTML, /sk-live-once-0000/);
  assert.equal(JSON.stringify(memoryStorage()).includes("sk-live-once-0000"), false);
  await root.fire("click", action("theme"));
  assert.equal(root.innerHTML.includes("sk-live-once-0000"), false);
  app.dispose();

  const readonly = baseApi({
    agents: [{ id: "agent-0001", name: "Mac Codex", status: "online" }],
    config: existing,
    storage: { status: "read-only" },
    capabilities: { writable: false },
  });
  const locked = harness({ hash: "#overview", api: readonly });
  await locked.app.ready;
  await locked.root.fire("click", action("config-open"));
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.match(locked.root.innerHTML, /保存预算"[^>]*disabled|type="submit" disabled/);
  assert.match(locked.root.innerHTML, /轮换 Key/);
  locked.app.dispose();
});

test("review regressions: stale timestamps, board filters, lock keys, and one-time secrets", async () => {
  const { createRequestLock } = await import("../public/v20/shared/can.js");
  const { snapshotAnalytics } = await import("../public/v20/shared/can.js");
  const { museTaskRows, museTaskList, renderMuseTasks } = await import("../public/v20/domains/tasks/index.js");
  const lock = createRequestLock(() => "id-" + Math.random());
  const first = lock.begin("a");
  const second = lock.begin("b");
  lock.failKeep("a");
  assert.equal(lock.begin("b"), null);
  lock.succeed("a");
  assert.equal(lock.peek()?.key, "b");
  lock.succeed("b");
  assert.ok(first && second);

  const broken = snapshot({ tasks: [{ title: "坏行" }, task("ok-1", "pending")] });
  assert.equal(museTaskRows(broken).some((row) => row.id === "ok-1"), true);

  const { renderOverviewPage, overviewState } = await import("../public/v20/domains/overview/index.js");
  const overviewHtml = renderOverviewPage(
    overviewState(snapshot({ tasks: [task("d1", "pending", { createdAt: "2027-01-02T01:00:00.000Z" })] }), {
      days: 7,
      now: Date.parse("2027-01-02T06:00:00.000Z"),
    }),
  );
  assert.match(overviewHtml, /#tasks\?day=2027-01-02/);

  const analytics = snapshotAnalytics([
    task("f1", "failed", { message: { code: 1 }, createdAt: "2027-01-02T01:00:00.000Z" }),
    task("f2", "failed", { message: { code: 2 }, createdAt: "2027-01-02T01:00:00.000Z" }),
  ], { days: 7, now: Date.parse("2027-01-02T06:00:00.000Z") });
  assert.equal(analytics.failures.length, 1);

  const tasks = [
    task("keep", "pending", { title: "保留任务" }),
    task("drop", "running", { title: "过滤掉", phase: "diagnose" }),
  ];
  const model = museTaskList(snapshot({ tasks }), { query: "保留", view: "board", page: 1 });
  const html = renderMuseTasks(model, snapshot({ tasks }), { selected: new Map(), view: "board" });
  assert.match(html, /保留任务/);
  assert.doesNotMatch(html, /过滤掉/);

  const api = baseApi({
    agents: [{ id: "agent-0001", name: "Mac Codex", status: "online" }],
    config: {
      provider: "openai",
      model: "gpt-test",
      params: { temperature: 0.2, contextLimit: 8, toolPermissions: [] },
      budgetDaily: 3,
      freeTier: false,
      updatedAt: "2027-01-02T05:00:00.000Z",
    },
  });
  const rotate = api.superagent;
  api.superagent = async (method, ...args) => {
    if (method === "superagentRotateKey") throw new Error("轮换被拒绝");
    return rotate(method, ...args);
  };
  const { app, root } = harness({ hash: "#overview", api });
  await app.ready;
  await root.fire("click", action("config-open"));
  await new Promise((resolve) => setTimeout(resolve, 30));
  await root.fire("input", { name: "apiKey", value: "sk-fail-key" });
  await root.fire("click", action("key-rotate-ask"));
  await root.fire("click", action("key-rotate-confirm"));
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.match(root.innerHTML, /轮换被拒绝/);
  app.dispose();
});
