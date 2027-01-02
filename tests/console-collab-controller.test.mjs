import test from "node:test";
import assert from "node:assert/strict";
import { deferred as pending, json, memoryStorage, snapshot } from "../apps/console/test/helpers/snapshot.mjs";
import { createApiClient } from "../apps/console/public/api-client.js";
import { createCollabController } from "../apps/console/public/collab-controller.js";
import { renderRoomsPage, renderDmPage, renderAgentsPage } from "../apps/console/public/collab-views.js";

const tick = () => new Promise((resolve) => setImmediate(resolve));
const group = { id: "g", type: "project", name: "项目群" };
const other = { id: "h", type: "task", name: "任务群" };
const dm = { id: "d", type: "dm", name: "与乙私聊", memberAgentIds: ["agent002"] };
const agents = [
  { id: "agent001", name: "甲", status: "online" },
  { id: "agent002", name: "乙", status: "online" },
];
const pages = { rooms: renderRoomsPage, dm: renderDmPage, agents: renderAgentsPage };

function dispatch(doc, type, target) {
  const event = new Event(type);
  Object.defineProperty(event, "target", { value: target });
  doc.dispatchEvent(event);
}

class FormValues extends Map {
  constructor(form) { super([["text", form.value]]); }
}

function install(t, name, value) {
  const previous = Object.getOwnPropertyDescriptor(globalThis, name);
  Object.defineProperty(globalThis, name, { value, configurable: true });
  t.after(() => {
    if (previous) Object.defineProperty(globalThis, name, previous);
    else delete globalThis[name];
  });
}

async function fixture(t, overrides = {}) {
  const state = { mode: "live", view: "rooms", snapshot: { project: { id: "p", repo: "a/p" } } };
  const posts = [], notices = [], streams = [];
  const api = {
    superagentRooms: async () => ({ rooms: [group, other, dm] }),
    superagentAgents: async () => ({ agents }),
    superagentRuns: async () => ({ runs: [] }),
    superagentMessages: async () => ({ messages: [] }),
    superagentPostMessage: async (room, body) => { posts.push([room, body]); },
    ...overrides,
  };
  install(t, "EventSource", class extends EventTarget {
    constructor() { super(); streams.push(this); }
    close() { this.closed = true; }
    notify(seq) { this.dispatchEvent(new MessageEvent("room.message", { data: JSON.stringify({ seq }) })); }
  });
  install(t, "FormData", FormValues);
  const doc = new EventTarget();
  install(t, "document", doc);
  const html = () => pages[state.view](state);
  const render = t.mock.fn(html);
  const expire = t.mock.fn(() => { state.authRequired = true; });
  const ctrl = createCollabController({
    state, api, render, toast: (message) => notices.push(message), requireAuthentication: expire,
  });
  const roomId = () => state.view === "rooms" ? state.collab.selectedRoom : state.collab.selectedDm;
  const form = (room = roomId()) => ({ id: "collab-message-form", dataset: { room } });
  const click = (action, id, parent = form()) =>
    ctrl.handleClick({}, { dataset: { action: "collab-" + action, id }, form: parent, closest: () => parent });
  const submit = (value, room) => ctrl.handleSubmit({ target: { ...form(room), value }, preventDefault() {} });
  const type = (value, room) => dispatch(doc, "input", { id: "collab-draft", form: form(room), value });
  const sync = async (view = state.view) => {
    state.view = view;
    ctrl.sync();
    await tick();
  };
  await sync();
  t.after(() => { state.view = "overview"; ctrl.sync(); });
  return { state, api, posts, notices, streams, doc, ctrl, html, render, expire, click, submit, type, sync };
}

test("a group selection never dispatches in DM, another group or the reverse direction", async (t) => {
  const { click, html, posts, submit, sync } = await fixture(t);
  click("mention", "agent001");
  await sync("dm");
  submit("给乙");
  assert.deepEqual(posts, [["d", { text: "给乙", mentions: [] }]]);
  await tick();
  click("mention", "agent002");
  await sync("rooms");
  click("room-select", "h");
  await tick();
  assert.doesNotMatch(html(), /aria-pressed="true"/);
  submit("任务群消息");
  await tick();
  click("room-select", "g");
  await tick();
  assert.match(html(), /aria-pressed="true">@甲/);
  submit("群任务");
  await tick();
  await sync("dm");
  assert.match(html(), /aria-pressed="true">@乙/);
  submit("私聊任务");
  await tick();
  assert.deepEqual(posts.slice(1), [
    ["h", { text: "任务群消息", mentions: [] }],
    ["g", { text: "群任务", mentions: ["agent001"] }],
    ["d", { text: "私聊任务", mentions: ["agent002"] }],
  ]);
  assert.doesNotMatch(html(), /aria-pressed="true"|value="私聊任务"/);
});

test("DM offers only its member and rejects stale forms, foreign chips and inline dispatch", async (t) => {
  const { click, html, posts, submit, notices, sync } = await fixture(t);
  await sync("dm");
  assert.doesNotMatch(html(), /data-action="collab-mention" data-id="agent001"/);
  assert.match(html(), /data-action="collab-mention" data-id="agent002"/);
  click("mention", "agent001");
  submit("原群", "g");
  submit("不要派给 @agent001");
  await tick();
  assert.equal(posts.length, 0);
  assert.ok(notices.length);
  assert.match(html(), /value="不要派给 @agent001"/);
  submit("请 @agent002 核对");
  await tick();
  assert.deepEqual(posts, [["d", { text: "请 @agent002 核对", mentions: [] }]]);
});

test("typed text survives toggles, named SSE refresh, switching groups and switching to DM", async (t) => {
  const { type, click, html, streams, sync, api } = await fixture(t);
  type('  草稿 "<甲>&  ');
  click("mention", "agent001");
  const draft = /value=" {2}草稿 &quot;&lt;甲&gt;&amp; {2}"/;
  assert.match(html(), draft);
  click("mention", "agent001");
  assert.match(html(), draft);
  assert.doesNotMatch(html(), /aria-pressed="true"/);
  api.superagentMessages = async (id) => ({
    messages: [{ id: "m-" + id, sender: "system", type: "text", seq: 8, text: "新消息" }],
  });
  streams[0].notify(8);
  await tick();
  assert.match(html(), /新消息/);
  assert.match(html(), draft);
  click("room-select", "h");
  await tick();
  assert.doesNotMatch(html(), draft);
  type("另一群");
  await sync("dm");
  assert.doesNotMatch(html(), /草稿|另一群/);
  type("私聊草稿");
  await sync("rooms");
  assert.match(html(), /value="另一群"/);
  click("room-select", "g");
  await tick();
  assert.match(html(), draft);
  await sync("dm");
  assert.match(html(), /value="私聊草稿"/);
});

test("a rejected send keeps the exact draft and selection for retry", async (t) => {
  const { click, submit, html, notices, api, posts } = await fixture(t);
  const post = api.superagentPostMessage;
  api.superagentPostMessage = async () => { throw new Error("发送失败"); };
  click("mention", "agent001");
  submit("  未送达  ");
  await tick();
  assert.deepEqual(notices, ["发送失败"]);
  assert.match(html(), /value=" {2}未送达 {2}"/);
  assert.match(html(), /aria-pressed="true">@甲/);
  api.superagentPostMessage = post;
  submit("  未送达  ");
  await tick();
  assert.deepEqual(posts, [["g", { text: "未送达", mentions: ["agent001"] }]]);
  assert.doesNotMatch(html(), /未送达|aria-pressed="true"/);
});

test("late POST success cannot erase subsequent edits or selections in either room", async (t) => {
  const ack = pending();
  const { type, click, submit, sync, html, state, api } = await fixture(t, { superagentPostMessage: () => ack.promise });
  click("mention", "agent001");
  submit("已发");
  type("下一条");
  click("mention", "agent002");
  await sync("dm");
  type("给乙");
  click("mention", "agent002");
  const history = pending();
  api.superagentMessages = () => history.promise;
  ack.resolve({});
  await tick();
  assert.equal(state.collab.busy, "");
  assert.match(html(), /value="给乙"/);
  assert.match(html(), /aria-pressed="true">@乙/);
  history.resolve({ messages: [] });
  await sync("rooms");
  assert.match(html(), /value="下一条"/);
  assert.match(html(), /aria-pressed="true">@乙/);
});

test("failed room discovery and malformed responses are retryable, only success may show empty", async (t) => {
  const { state, api, click, sync } = await fixture(t, {
    superagentRooms: async () => { throw new Error("503 <断开>"); },
  });
  for (const page of Object.values(pages)) {
    assert.match(page(state), /role="alert".*503 &lt;断开&gt;/s);
    assert.match(page(state), /data-action="collab-retry"/);
    assert.doesNotMatch(page(state), /暂无房间|暂无 Agent|自动进群/);
  }
  api.superagentRooms = async () => ({});
  click("retry");
  await tick();
  assert.match(renderDmPage(state), /role="alert"/);
  api.superagentRooms = async () => ({ rooms: [] });
  api.superagentAgents = async () => ({ agents: [] });
  click("retry");
  await tick();
  assert.match(renderDmPage(state), /暂无房间/);
  assert.match(renderRoomsPage(state), /暂无房间/);
  assert.match(renderAgentsPage(state), /暂无 Agent/);
  api.superagentRooms = async () => { throw new Error("刷新失败"); };
  await sync();
  assert.match(renderDmPage(state), /刷新失败/);
  assert.doesNotMatch(renderDmPage(state), /暂无房间/);
});

test("a failed message read is confined to its room, retains its draft and can be retried", async (t) => {
  const { click, type, api, html, sync, state } = await fixture(t);
  type("没有发送");
  api.superagentMessages = async (room) => {
    if (room === "g") throw new Error("消息读取失败");
    return { messages: [] };
  };
  await sync();
  assert.match(html(), /消息读取失败/);
  assert.match(html(), /value="没有发送"/);
  assert.doesNotMatch(html(), /暂无消息/);
  assert.match(renderDmPage(state), /暂无消息/);
  api.superagentMessages = async () => ({ messages: [] });
  click("retry");
  await tick();
  assert.match(html(), /暂无消息/);
  assert.doesNotMatch(html(), /消息读取失败/);
  assert.match(html(), /value="没有发送"/);
});

test("late history cannot overwrite a newer read of the same room", async (t) => {
  const { api, click, html } = await fixture(t);
  const first = pending();
  api.superagentMessages = () => first.promise;
  click("room-select", "h");
  assert.doesNotMatch(html(), /暂无消息/);
  click("room-select", "g");
  api.superagentMessages = async () => ({ messages: [{ id: "m", seq: 8, text: "新内容" }] });
  click("room-select", "h");
  await tick();
  first.resolve({ messages: [{ id: "m", seq: 8, text: "旧内容" }] });
  await tick();
  assert.match(html(), /新内容/);
  assert.doesNotMatch(html(), /旧内容/);
});

test("plain DM and a normal group dispatch still reach the intended room", async (t) => {
  const { click, posts, submit, sync } = await fixture(t);
  await sync("dm");
  submit("给乙");
  await tick();
  await sync("rooms");
  click("mention", "agent001");
  submit("群任务");
  await tick();
  assert.deepEqual(posts, [
    ["d", { text: "给乙", mentions: [] }],
    ["g", { text: "群任务", mentions: ["agent001"] }],
  ]);
});

test("a named event during a pending read schedules another read and replay is harmless", async (t) => {
  const first = pending();
  const { api, streams, html, state } = await fixture(t, {
    superagentMessages: () => first.promise,
  });
  api.superagentMessages = t.mock.fn(async (room) => ({
    messages: room === "g" ? [{ id: "m", seq: 12, text: "实时消息" }] : [],
  }));
  streams[0].notify(12);
  first.resolve({ messages: [] });
  await tick();
  assert.match(html(), /实时消息/);
  assert.equal(state.collab.lastSeq, 12);
  const count = api.superagentMessages.mock.callCount();
  streams[0].notify(12);
  await tick();
  assert.equal(api.superagentMessages.mock.callCount(), count);
});

test("named events fill a gap after an empty room and only commit after the last page succeeds", async (t) => {
  const path = "/api/healing/superagent/rooms/g/messages";
  const reads = [];
  const page = Array.from({ length: 500 }, (_, i) => ({ id: "m" + i, seq: i + 1, text: "历史" }));
  let fail = true;
  const client = createApiClient({
    fetch: async (url) => {
      reads.push(url);
      if (reads.length === 1) return json({ messages: [] });
      if (url === path + "?since=500") {
        if (fail) return json({ error: { message: "后页失败" } }, 503);
        return json({ messages: [{ id: "last", seq: 501, text: "追平" }] });
      }
      return json({ messages: page });
    },
  });
  const { streams, state, html, type, click } = await fixture(t, {
    superagentRooms: async () => ({ rooms: [group] }),
    superagentMessages: client.superagentMessages,
  });
  type("保留输入");
  streams[0].notify(501);
  await tick();
  assert.deepEqual(reads, [path, path + "?since=0", path + "?since=500"]);
  assert.equal(state.collab.lastSeq, 0);
  assert.equal(state.collab.messagesByRoom.g.length, 500);
  assert.match(html(), /role="alert"[^]*后页失败[^]*collab-retry[^]*class="collab-messages"/);
  assert.match(html(), /value="保留输入"/);
  fail = false;
  click("retry");
  await tick();
  assert.equal(reads.at(-1), path + "?since=500");
  assert.equal(state.collab.lastSeq, 501);
  assert.equal(state.collab.messagesByRoom.g.length, 501);
  assert.match(html(), /追平/);
  assert.doesNotMatch(html(), /后页失败/);
});

test("a full page without cursor progress cannot overwrite history or acknowledge an event", async (t) => {
  const { streams, state, html, api } = await fixture(t, {
    superagentRooms: async () => ({ rooms: [group] }),
    superagentMessages: async () => ({ messages: [{ id: "one", seq: 5, text: "已确认" }] }),
  });
  api.superagentMessages = t.mock.fn(async () => ({
    messages: Array(500).fill({ id: "one", seq: 5, text: "无效覆盖" }),
  }));
  streams[0].notify(6);
  await tick();
  assert.equal(api.superagentMessages.mock.callCount(), 1);
  assert.equal(state.collab.lastSeq, 0);
  assert.match(html(), /消息游标无效/);
  assert.match(html(), /已确认/);
  assert.doesNotMatch(html(), /无效覆盖/);
});

test("a project change hides old data before sync, discards late reads and permits a fresh send", async (t) => {
  const { state, api, html, sync, click, type, submit, posts, streams } = await fixture(t);
  const first = pending();
  type("旧项目草稿");
  click("mention", "agent001");
  api.superagentRooms = () => first.promise;
  await sync();
  state.snapshot = { project: { id: "p", repo: "b/p" } };
  assert.doesNotMatch(html(), /旧项目草稿|项目群|aria-pressed="true"/);
  submit("旧表单", "g");
  assert.deepEqual(posts, []);
  api.superagentRooms = async () => ({ rooms: [{ ...group, name: "新项目" }] });
  await sync();
  assert.ok(streams[0].closed);
  assert.match(html(), /新项目/);
  type("新的文字");
  first.resolve({ rooms: [group] });
  streams[0].notify(99);
  await tick();
  assert.doesNotMatch(html(), /旧项目草稿|项目群|aria-pressed="true"/);
  assert.match(html(), /value="新的文字"/);
  assert.equal(state.collab.lastSeq, 0);
  submit("新的文字");
  await tick();
  assert.deepEqual(posts, [["g", { text: "新的文字", mentions: [] }]]);
});

test("logout cancels the old stream, send and 401, even on re-entry to the same project", async (t) => {
  const ack = pending(), history = pending();
  const { api, state, click, submit, sync, streams, expire, type, html, notices } = await fixture(t, {
    superagentPostMessage: () => ack.promise,
  });
  click("mention", "agent001");
  submit("旧会话");
  api.superagentMessages = () => history.promise;
  await sync();
  state.authRequired = true;
  const before = streams.length;
  await sync();
  assert.equal(streams.length, before);
  assert.ok(streams[0].closed);
  state.authRequired = false;
  api.superagentMessages = async () => ({ messages: [] });
  await sync();
  assert.doesNotMatch(html(), /旧会话|aria-pressed="true"/);
  assert.equal(state.collab.busy, "");
  type("新会话");
  const unauthorized = Object.assign(new Error("旧结果"), { status: 401 });
  history.reject(unauthorized);
  ack.reject(unauthorized);
  await tick();
  assert.equal(expire.mock.callCount(), 0);
  assert.deepEqual(notices, []);
  assert.match(html(), /value="新会话"/);
  api.superagentRooms = async () => { throw unauthorized; };
  await sync();
  assert.equal(expire.mock.callCount(), 1);
  assert.ok(streams.at(-1).closed);
});

test("IME input is preserved until composition finishes and cannot hold a different room", async (t) => {
  const { doc, ctrl, html, render, click } = await fixture(t);
  const target = { id: "collab-draft", isConnected: true, form: { dataset: { room: "g" } }, value: "ce" };
  doc.activeElement = target;
  ctrl.composition({ type: "compositionstart", target });
  assert.equal(ctrl.deferRender(), true);
  const count = render.mock.callCount();
  target.value = "测试";
  ctrl.composition({ type: "compositionend", target });
  assert.equal(ctrl.deferRender(), false);
  await new Promise((resolve) => setTimeout(resolve, 5));
  assert.equal(render.mock.callCount(), count + 1);
  assert.match(html(), /value="测试"/);
  ctrl.composition({ type: "compositionstart", target });
  click("room-select", "h");
  assert.equal(ctrl.deferRender(), false);
  ctrl.composition({ type: "compositionend", target });
  assert.doesNotMatch(html(), /value="测试"/);
});

test("only the current session may expire or write after an explicit controller reset", async (t) => {
  const first = pending();
  const { state, ctrl, sync, expire, streams, api, html } = await fixture(t, {
    superagentRooms: () => first.promise,
  });
  ctrl.reset();
  api.superagentRooms = async () => ({ rooms: [other] });
  await sync();
  first.reject(Object.assign(new Error("过期"), { status: 401 }));
  await tick();
  assert.equal(expire.mock.callCount(), 0);
  assert.equal(state.authRequired, undefined);
  assert.ok(streams[0].closed);
  assert.match(html(), /任务群/);
});

test("overview metadata cannot make a pending room list look empty", async (t) => {
  const first = pending();
  const { state, html } = await fixture(t, { superagentRooms: () => first.promise });
  state.collab.loaded = true;
  assert.match(html(), /正在加载/);
  assert.doesNotMatch(html(), /暂无房间/);
  first.resolve({ rooms: [] });
  await tick();
  assert.match(html(), /暂无房间/);
});

test("editing back to the sent text counts as a new draft, not a second send", async (t) => {
  const ack = pending();
  const post = t.mock.fn(() => ack.promise);
  const { type, submit, html } = await fixture(t, { superagentPostMessage: post });
  submit("再发一次");
  submit("再发一次");
  type("");
  type("再发一次");
  ack.resolve({});
  await tick();
  assert.equal(post.mock.callCount(), 1);
  assert.match(html(), /value="再发一次"/);
});

test("room refresh failure preserves edits and selection until recovery", async (t) => {
  const { type, click, html, api, sync, submit, posts } = await fixture(t);
  const rooms = api.superagentRooms;
  type("尚未发送");
  click("mention", "agent001");
  api.superagentRooms = async () => { throw new Error("刷新失败"); };
  await sync();
  assert.match(html(), /刷新失败/);
  assert.doesNotMatch(html(), /暂无房间|暂无消息/);
  assert.match(html(), /value="尚未发送"/);
  submit("尚未发送");
  assert.equal(posts.length, 0);
  type("刷新期间也能修改");
  api.superagentRooms = rooms;
  click("retry");
  await tick();
  assert.match(html(), /value="刷新期间也能修改"/);
  assert.match(html(), /aria-pressed="true">@甲/);
  assert.doesNotMatch(html(), /刷新失败/);
});

test("a new session for the same project drops old data before render and ignores late 401", async (t) => {
  const first = pending();
  const { state, api, expire, html, sync, type, streams, click } = await fixture(t);
  type("原会话的文字");
  click("mention", "agent001");
  const rooms = api.superagentRooms;
  api.superagentRooms = () => first.promise;
  await sync();
  state.snapshot = { ...state.snapshot, csrfToken: "synthetic-new-session" };
  assert.doesNotMatch(html(), /原会话的文字|项目群|aria-pressed="true"/);
  api.superagentRooms = rooms;
  await sync();
  assert.ok(streams[0].closed);
  assert.doesNotMatch(html(), /原会话的文字|aria-pressed="true"/);
  first.reject(Object.assign(new Error("旧会话"), { status: 401 }));
  await tick();
  assert.equal(expire.mock.callCount(), 0);
  assert.match(html(), /项目群/);
});

test("a DM member change blocks an old selection and missing membership never enables extra chips", async (t) => {
  const { click, api, sync, submit, html, posts, notices } = await fixture(t);
  await sync("dm");
  click("mention", "agent002");
  api.superagentRooms = async () => ({ rooms: [{ ...dm, memberAgentIds: ["agent001"] }] });
  await sync();
  submit("保留正文");
  await tick();
  assert.equal(posts.length, 0);
  assert.match(html(), /value="保留正文"/);
  assert.ok(notices.length);
  for (const memberAgentIds of [undefined, [], ["agent001", "agent002"]]) {
    api.superagentRooms = async () => ({ rooms: [{ ...dm, memberAgentIds }] });
    await sync();
    assert.doesNotMatch(html(), /data-action="collab-mention"/);
  }
});

test("switching between two DMs keeps each draft and member independent", async (t) => {
  const { type, click, submit, html, sync, posts } = await fixture(t, {
    superagentRooms: async () => ({ rooms: [dm, { ...dm, id: "e", memberAgentIds: ["agent001"] }] }),
  });
  await sync("dm");
  type("乙的正文");
  click("mention", "agent002");
  click("dm-select", "e");
  await tick();
  assert.doesNotMatch(html(), /乙的正文|aria-pressed="true"/);
  click("mention", "agent001");
  submit("甲的正文");
  await tick();
  assert.deepEqual(posts, [["e", { text: "甲的正文", mentions: ["agent001"] }]]);
  click("dm-select", "d");
  await tick();
  assert.match(html(), /value="乙的正文"/);
  assert.match(html(), /aria-pressed="true">@乙/);
});

test("the real console shell routes input, a group chip, navigation and DM submit through the API client", async (t) => {
  const node = { addEventListener() {}, focus() {}, content: "live" };
  const app = { ...node, querySelector: () => null, querySelectorAll: () => [] };
  const doc = Object.assign(new EventTarget(), {
    documentElement: { dataset: {}, style: { setProperty() {} } },
    body: { classList: { toggle() {} } },
    querySelector: (selector) => selector === "#app" ? app : selector === ".af-canvas-scroll" ? null : { ...node },
    querySelectorAll: () => [],
  });
  const win = Object.assign(new EventTarget(), {
    matchMedia: () => ({ ...node, matches: false }), scrollTo() {},
  });
  const location = { hash: "#rooms", search: "" };
  const posts = [], unexpected = [];
  let pollSnapshot, backgroundRead, backgroundSignal;
  let expired = false;
  const responses = {
    "/api/healing/snapshot": snapshot({ rules: [], safety: {}, triggers: {} }),
    "/api/healing/superagent/rooms": { rooms: [group, dm] },
    "/api/healing/superagent/agents": { agents },
    "/api/healing/superagent/runs": { runs: [] },
    "/api/healing/superagent/rooms/g/messages": { messages: [] },
    "/api/healing/superagent/rooms/d/messages": { messages: [] },
    "/api/healing/superagent/rooms/g/messages?since=0": { messages: [] },
    "/api/healing/superagent/rooms/d/messages?since=0": { messages: [] },
  };
  install(t, "document", doc);
  install(t, "window", win);
  install(t, "Element", class {});
  install(t, "location", location);
  install(t, "history", { state: null });
  install(t, "localStorage", memoryStorage());
  install(t, "FormData", FormValues);
  install(t, "EventSource", undefined);
  t.mock.method(globalThis, "setInterval", (callback, delay) => {
    if (delay === 15000) pollSnapshot = callback;
    return 1;
  });
  t.mock.method(globalThis, "fetch", async (path, { method, body, signal }) => {
    if (backgroundRead && path === "/api/healing/snapshot") {
      backgroundSignal = signal;
      return backgroundRead.promise;
    }
    if (method === "POST") posts.push([path, JSON.parse(body)]);
    if (!Object.hasOwn(responses, path)) unexpected.push(path);
    if (expired) return json({ error: { message: "会话已失效" } }, 401);
    return json(responses[path] || {}, method === "POST" ? 201 : 200);
  });
  await import("../apps/console/public/app.js?collab-test");
  await tick();
  const form = (room) => ({ id: "collab-message-form", dataset: { room } });
  const groupForm = form("g");
  dispatch(doc, "input", { id: "collab-draft", form: groupForm, value: "群聊原文", closest: () => null });
  const chip = { dataset: { action: "collab-mention", id: "agent001" }, form: groupForm };
  dispatch(doc, "click", { closest: (selector) => selector === "[data-action]" ? chip : null });
  assert.match(app.innerHTML, /value="群聊原文"/);
  assert.match(app.innerHTML, /aria-pressed="true">@甲/);
  location.hash = "#dm";
  win.dispatchEvent(new Event("hashchange"));
  await tick();
  assert.match(app.innerHTML, /id="collab-message-form"[^>]*data-room="d"/);
  assert.doesNotMatch(app.innerHTML, /群聊原文|aria-pressed="true">@甲/);
  dispatch(doc, "submit", { ...form("d"), value: "仅给乙" });
  await tick();
  assert.equal(posts.length, 1);
  const requestId = posts[0][1].requestId;
  assert.equal(typeof requestId, "string");
  assert.ok(requestId.trim());
  assert.deepEqual(posts, [["/api/healing/superagent/rooms/d/messages", { text: "仅给乙", mentions: [], requestId }]]);
  backgroundRead = pending();
  pollSnapshot();
  assert.equal(backgroundSignal.aborted, false);
  expired = true;
  location.hash = "#rooms";
  win.dispatchEvent(new Event("hashchange"));
  await tick();
  assert.match(app.innerHTML, /id="session-form"/);
  assert.doesNotMatch(app.innerHTML, /群聊原文|id="collab-message-form"/);
  expired = false;
  backgroundRead.resolve(json(responses["/api/healing/snapshot"]));
  await tick();
  assert.match(app.innerHTML, /id="session-form"/, "a late snapshot cannot reopen the expired session");
  assert.equal(backgroundSignal.aborted, true);
  assert.deepEqual(unexpected, []);
});

test("logout in progress prevents dispatch, while a failed logout retains the unsent draft", async (t) => {
  const { state, sync, click, type, html, submit, posts } = await fixture(t);
  type("留在本会话");
  click("mention", "agent001");
  state.pendingAction = "session-logout";
  await sync();
  submit("退出中");
  assert.deepEqual(posts, []);
  state.pendingAction = "";
  await sync();
  assert.match(html(), /value="留在本会话"/);
  assert.match(html(), /aria-pressed="true">@甲/);
});
