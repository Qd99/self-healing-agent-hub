import test from "node:test";
import assert from "node:assert/strict";
import { mountMuse } from "../public/v20/app/muse-main.js";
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

function pendingTask(overrides = {}) {
  return {
    task: { id: "task-409", payload: { title: "并发审批" } },
    title: "并发审批",
    revision: 3,
    reviewState: "pending",
    execution: { phase: "review" },
    approvalFlow: {
      round: 1,
      status: "pending",
      gates: [{ id: "code-review", title: "代码审阅", status: "pending" }],
      history: [],
    },
    ...overrides,
  };
}

function harness({ api, fetchImpl } = {}) {
  const statusBar = { className: "", innerHTML: "" };
  const doc = {
    activeElement: null,
    documentElement: { dataset: {} },
    getElementById: () => null,
  };
  const root = {
    ...eventTarget(),
    innerHTML: "",
    ownerDocument: doc,
    querySelector(selector) {
      if (selector === "[data-sse-status]" && this.innerHTML.includes("data-sse-status"))
        return statusBar;
      return null;
    },
  };
  const host = {
    ...eventTarget(),
    location: { hash: "#approvals", search: "" },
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
    fetch: fetchImpl,
  });
  return { app, root, host, statusBar };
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

test("HTTP 409 renders the conflict banner and one-click refresh reloads status and actor", async () => {
  let reads = 0;
  const api = {
    read: async () => {
      reads += 1;
      if (reads === 1)
        return snapshot({
          capabilities: { approve: true },
          tasks: [pendingTask()],
        });
      return snapshot({
        revision: 4,
        capabilities: { approve: true },
        tasks: [
          pendingTask({
            revision: 4,
            reviewState: "approved",
            execution: { phase: "execute" },
            approvalFlow: {
              round: 1,
              status: "approved",
              gates: [{ id: "code-review", title: "代码审阅", status: "approved", actor: "复核员" }],
              history: [{ actor: "复核员", decision: "approve", comment: "", at: "2027-01-02T06:00:00.000Z", nodeId: "code-review" }],
            },
          }),
        ],
      });
    },
    login: async () => snapshot(),
    logout: async () => {},
    clear() {},
    invalidateReads() {},
    mutateExisting: async () => {
      throw Object.assign(new Error("conflict"), { status: 409 });
    },
  };
  const { app, root } = harness({
    api,
    fetchImpl: async () => ({ ok: false, status: 503, body: null }),
  });
  await app.ready;
  await root.fire("click", action("approval-ask", { id: "task-409", decision: "approve" }));
  await root.fire("click", action("approval-confirm"));
  assert.match(root.innerHTML, /该审批单已在别处更新/);
  assert.match(root.innerHTML, /data-action="approval-refresh"/);
  assert.match(root.innerHTML, /一键刷新/);
  assert.match(root.innerHTML, /最新状态：approved/);
  assert.match(root.innerHTML, /处理人 复核员/);
  await root.fire("click", action("approval-refresh"));
  assert.doesNotMatch(root.innerHTML, /该审批单已在别处更新/);
  assert.match(root.innerHTML, /approved|已完成/);
  app.dispose();
});

test("double-clicking approval confirm sends only one in-flight request", async () => {
  let writes = 0;
  let release;
  const pending = new Promise((resolve) => {
    release = resolve;
  });
  const api = {
    read: async () =>
      snapshot({
        capabilities: { approve: true },
        tasks: [pendingTask()],
      }),
    login: async () => snapshot(),
    logout: async () => {},
    clear() {},
    invalidateReads() {},
    mutateExisting: async () => {
      writes += 1;
      await pending;
      return { snapshot: snapshot({ capabilities: { approve: true }, tasks: [] }) };
    },
  };
  const { app, root } = harness({
    api,
    fetchImpl: async () => ({ ok: false, status: 503, body: null }),
  });
  await app.ready;
  await root.fire("click", action("approval-ask", { id: "task-409", decision: "approve" }));
  const first = root.fire("click", action("approval-confirm"));
  const second = root.fire("click", action("approval-confirm"));
  await Promise.resolve();
  assert.equal(writes, 1);
  release();
  await Promise.all([first, second]);
  assert.equal(writes, 1);
  app.dispose();
});

test("SSE disconnect and reconnect render honest status bar copy", async () => {
  let reads = 0;
  const api = {
    read: async () =>
      snapshot({
        capabilities: { approve: true },
        tasks: [],
        engines: [],
      }),
    login: async () => snapshot(),
    logout: async () => {},
    clear() {},
    invalidateReads() {},
  };
  const fetchImpl = async () => {
    reads += 1;
    if (reads === 1) {
      return {
        ok: true,
        body: {
          getReader() {
            return {
              async read() {
                return { done: true };
              },
              async cancel() {},
            };
          },
        },
      };
    }
    return { ok: false, status: 503, body: null };
  };
  const { app, statusBar } = harness({ api, fetchImpl });
  await app.ready;
  await new Promise((resolve) => setTimeout(resolve, 40));
  assert.match(statusBar.innerHTML, /已断开/);
  assert.match(statusBar.innerHTML, /重连中（第 1 次）/);
  assert.doesNotMatch(statusBar.innerHTML, /已连接/);
  await new Promise((resolve) => setTimeout(resolve, 1100));
  assert.match(statusBar.innerHTML, /已断开/);
  assert.match(statusBar.innerHTML, /重连中（第 [12] 次）/);
  assert.doesNotMatch(statusBar.innerHTML, /已连接/);
  app.dispose();
});
