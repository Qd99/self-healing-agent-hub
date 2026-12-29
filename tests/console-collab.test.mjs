import test from "node:test";
import assert from "node:assert/strict";
import {
  toggleMention, mergeMessages, pairingSecondsLeft, formatCountdown, pairingCommand,
  initialCollabState,
} from "../apps/console/public/collab-model.js";
import { renderRoomsPage, renderAgentsPage, renderDmPage } from "../apps/console/public/collab-views.js";
import { createCollabController } from "../apps/console/public/collab-controller.js";
import { pages } from "../apps/console/public/views.js";
import { NAV_GROUPS, renderTopbar } from "../apps/console/public/navigation.js";

test("collab nav group sits between workspace and R&D", () => {
  assert.deepEqual(NAV_GROUPS[1], ["协作", ["rooms", "agents", "dm"]]);
});

test("mention toggle and message merge dedupe by id in seq order", () => {
  assert.deepEqual(toggleMention([], "a1"), ["a1"]);
  assert.deepEqual(toggleMention(["a1"], "a1"), []);
  const merged = mergeMessages(
    [{ id: "m2", seq: 2 }, { id: "m1", seq: 1 }],
    [{ id: "m2", seq: 2, text: "new" }, { id: "m3", seq: 3 }],
  );
  assert.deepEqual(merged.map((m) => m.id), ["m1", "m2", "m3"]);
  assert.equal(merged[1].text, "new");
});

test("pairing countdown and command", () => {
  const now = Date.parse("2026-12-28T10:00:00Z");
  assert.equal(pairingSecondsLeft("2026-12-28T10:15:00Z", now), 900);
  assert.equal(pairingSecondsLeft("2026-12-28T09:00:00Z", now), 0);
  assert.equal(formatCountdown(900), "15:00");
  assert.match(pairingCommand("abc", "https://hub.example"), /heal-agent pair --hub https:\/\/hub\.example --code abc/);
});

function stateWith(collab) {
  return { mode: "live", collab: { ...initialCollabState(), loaded: true, roomsLoaded: true, ...collab } };
}

test("rooms page renders messages, mentions and empty state", () => {
  const html = renderRoomsPage(stateWith({
    rooms: [{ id: "room-1", type: "project", name: "项目群聊", memberAgentIds: [] }],
    agents: [{ id: "agent-1", name: "Mac Codex", status: "online", costTotal: 1, runtime: {} }],
    selectedRoom: "room-1",
    messagesByRoom: { "room-1": [{ id: "m1", seq: 1, type: "approval", sender: "system", text: "需要审批 <x>", createdAt: "2026-12-28T10:00:00Z" }] },
  }));
  assert.match(html, /项目群聊/);
  assert.match(html, /@Mac Codex/);
  assert.match(html, /需要审批 &lt;x&gt;/);
  assert.match(renderRoomsPage(stateWith({})), /暂无房间/);
});

test("agents page pairing box and dm empty state", () => {
  assert.match(renderAgentsPage(stateWith({})), /生成配对码/);
  assert.match(renderDmPage(stateWith({})), /暂无房间/);
});

test("the shared breadcrumb links the project and names the sidebar group and current page", () => {
  for (const presentation of ["legacy", "v20"]) {
    for (const [group, ids] of NAV_GROUPS) {
      for (const view of ids) {
        const top = renderTopbar({ view, presentation, snapshot: { project: { repo: "example/<project>" } } }, pages);
        assert.match(top, /<nav class="breadcrumb" aria-label="面包屑">/);
        assert.match(top, /href="#overview"[^>]*>&lt;project&gt;<\/a>/);
        assert.ok(top.includes(`<span>${group}</span>`));
        assert.ok(top.includes(`aria-current="page">${pages[view].title}</span>`));
        assert.equal(top.includes("旧版界面"), presentation === "v20");
      }
    }
  }
});

test("group Thinking discloses only a stored public progress message", () => {
  const c = stateWith({ selectedRoom: "room-one", rooms: [{ id: "room-one", name: "群聊", type: "project" }] });
  const messages = c.collab.messagesByRoom["room-one"] = [{ id: "status", type: "text", text: "普通消息", sender: "user" }];
  assert.doesNotMatch(renderRoomsPage(c), /<details/);
  messages.push({ id: "step", type: "progress", text: "测试 <ok>", sender: "system", createdAt: "2026-01-01T00:00:00Z" });
  assert.match(renderRoomsPage(c), /data-progress="step">\s*<summary/);
  c.collab.openProgress.add("step");
  assert.match(renderRoomsPage(c), /data-progress="step" open>[^]*?Thinking[^]*?测试 &lt;ok&gt;/);
  assert.match(renderRoomsPage(c), /class="collab-page collab-chat"/);
  assert.match(renderRoomsPage(c), /role="region" aria-label="群聊消息" tabindex="0"/);
  c.collab.rooms[0].type = "dm";
  assert.doesNotMatch(renderDmPage(c), /<details|Thinking/);
  assert.match(renderDmPage(c), /测试 &lt;ok&gt;/);
});

test("thread redraw follows the bottom, preserves reading position and drops progress on reset", () => {
  const state = { mode: "live", view: "rooms" };
  const ctrl = createCollabController({ state });
  state.collab.selectedRoom = "g";
  const step = { dataset: { progress: "step" }, open: true };
  let thread;
  const app = { querySelector: (selector) => selector === ".collab-messages" ? thread : null };
  const redraw = (room, height) => {
    state.collab.selectedRoom = room;
    const restore = ctrl.preserveThread(app);
    thread = { dataset: { room }, clientHeight: 200, scrollTop: 0, scrollHeight: height,
      querySelectorAll: () => room === "g" ? [step] : [] };
    restore();
    return thread.scrollTop;
  };
  assert.equal(redraw("g", 900), 900);
  thread.scrollTop = 699;
  assert.equal(redraw("g", 1200), 1200);
  assert.ok(state.collab.openProgress.has("step"));
  step.open = false;
  thread.scrollTop = 130;
  assert.equal(redraw("g", 1500), 130);
  assert.ok(!state.collab.openProgress.has("step"));
  step.open = true;
  assert.equal(redraw("h", 1100), 1100);
  assert.ok(state.collab.openProgress.has("step"));
  ctrl.reset();
  assert.equal(state.collab.openProgress.size, 0);
});

test("a named event during a read catches up, and replay never duplicates messages or drafts", async (t) => {
  let stream;
  class FixtureStream extends EventTarget {
    constructor() { super(); stream = this; }
    close() {}
  }
  const previous = Object.getOwnPropertyDescriptor(globalThis, "EventSource");
  Object.defineProperty(globalThis, "EventSource", { value: FixtureStream, configurable: true });
  t.after(() => {
    if (previous) Object.defineProperty(globalThis, "EventSource", previous);
    else delete globalThis.EventSource;
  });
  const tick = () => new Promise((resolve) => setImmediate(resolve));
  let finishRead;
  const waiting = new Promise((resolve) => { finishRead = resolve; });
  const state = { view: "rooms", mode: "live" };
  const room = { id: "room-one", type: "project", name: "项目" };
  const other = { ...room, id: "room-two", name: "讨论" };
  const message = { id: "reply", sender: "user", text: "已回复", type: "text", seq: 12 };
  const reads = [];
  let otherFails = true;
  const api = {
    superagentRooms: async () => ({ rooms: [room, other] }),
    superagentAgents: async () => ({ agents: [] }),
    superagentRuns: async () => ({ runs: [] }),
    async superagentMessages(id, since) {
      reads.push([id, since]);
      if (id === other.id && otherFails) throw Error("读取失败");
      if (reads.length === 1) return waiting;
      return { messages: id === room.id && since < 12 ? [message] : [] };
    },
  };
  const projections = [];
  const ctrl = createCollabController({ state, api, render: () => projections.push(state.collab.lastSeq) });
  t.after(ctrl.reset);
  ctrl.sync();
  await tick();
  const type = (value) => ctrl.handleInput({ target: { id: "collab-draft", value, form: { dataset: { room: state.collab.selectedRoom } } } });
  const click = (action, id) => ctrl.handleClick({}, { dataset: { action, id } });
  type('临时 "内容"');
  const notify = () => stream.dispatchEvent(new MessageEvent("room.message", { data: '{"seq":12}' }));
  notify();
  finishRead({ messages: [] });
  await tick();
  assert.ok(projections.includes(0), "render a completed batch even when another event is queued");
  assert.equal(state.collab.lastSeq, 12);
  assert.deepEqual(state.collab.messagesByRoom[room.id], [message]);
  const readCount = reads.length;
  notify();
  await tick();
  assert.equal(reads.length, readCount);
  click("collab-room-select", other.id);
  await tick();
  assert.match(renderRoomsPage(state), /读取失败/);
  assert.doesNotMatch(renderRoomsPage(state), /暂无消息|临时/);
  otherFails = false;
  click("collab-retry");
  await tick();
  assert.match(renderRoomsPage(state), /暂无消息/);
  type("另一个房间");
  click("collab-room-select", room.id);
  await tick();
  assert.deepEqual(reads.at(-1), [room.id, 12]);
  assert.match(renderRoomsPage(state), /value="临时 &quot;内容&quot;"/);
  assert.doesNotMatch(renderRoomsPage(state), /另一个房间/);
});

test("a current 401 expires the session; a late 401 cannot affect its replacement", async (t) => {
  t.mock.method(globalThis, "setInterval", () => 1);
  const state = { mode: "live", view: "rooms" };
  let rejectHistory;
  const pending = new Promise((_, reject) => { rejectHistory = reject; });
  const api = {
    superagentRooms: async () => ({ rooms: [{ id: "test-room", type: "project" }] }),
    superagentAgents: async () => ({ agents: [] }),
    superagentRuns: async () => ({ runs: [] }),
    superagentMessages: () => pending,
  };
  const expired = t.mock.fn(() => { state.authRequired = true; });
  const start = () => createCollabController({ state, api, render() {}, requireAuthentication: expired });
  const old = start();
  old.sync();
  await new Promise((resolve) => setImmediate(resolve));
  old.reset();
  const next = start();
  const unauthorized = Object.assign(new Error("登录过期"), { status: 401 });
  rejectHistory(unauthorized);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(expired.mock.callCount(), 0);
  next.sync();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(expired.mock.callCount(), 1);
  assert.equal(state.authRequired, true);
  assert.equal(state.collab.error, "");
  next.reset();
});

test("an IME keeps its input node through live refresh and flushes the final text", async (t) => {
  const state = { mode: "live", view: "rooms" };
  const render = t.mock.fn();
  const ctrl = createCollabController({ state, render });
  state.collab.rooms = [{ id: "test-room", type: "project" }];
  state.collab.selectedRoom = "test-room";
  const target = { id: "collab-draft", isConnected: true, form: { dataset: { room: "test-room" } }, value: "ce" };
  const previous = Object.getOwnPropertyDescriptor(globalThis, "document");
  Object.defineProperty(globalThis, "document", { value: { activeElement: target }, configurable: true });
  t.after(() => {
    if (previous) Object.defineProperty(globalThis, "document", previous);
    else delete globalThis.document;
  });
  ctrl.composition({ type: "compositionstart", target });
  assert.equal(ctrl.deferRender(), true);
  target.value = "测试";
  ctrl.composition({ type: "compositionend", target });
  assert.equal(ctrl.deferRender(), false);
  assert.equal(state.collab.drafts.get("test-room"), "测试");
  await new Promise((resolve) => setTimeout(resolve, 5));
  assert.equal(render.mock.callCount(), 1);
});

test("a confirmed send releases the composer while room history is still refreshing", async (t) => {
  t.mock.method(globalThis, "FormData", function (form) {
    return new Map([["text", form.value]]);
  });
  const room = { id: "test-room", type: "project" };
  const other = { id: "other-room", type: "project" };
  const agents = ["first-agent", "next-agent"].map((id) => ({ id, status: "online" }));
  const state = { view: "rooms", mode: "live" };
  let confirmPost;
  let finishRead;
  const waiting = new Promise((resolve) => { finishRead = resolve; });
  const api = {
    superagentPostMessage: () => new Promise((resolve) => { confirmPost = resolve; }),
    superagentRooms: async () => ({ rooms: [room, other] }),
    superagentAgents: async () => ({ agents }),
    superagentRuns: async () => ({ runs: [] }),
    superagentMessages: () => waiting,
  };
  const ctrl = createCollabController({ state, api, render() {} });
  const c = state.collab;
  c.mentionsByRoom.set(room.id, ["first-agent"]);
  c.drafts.set(other.id, "另一个房间的草稿");
  const form = { id: "collab-message-form", dataset: { room: room.id }, value: "第一条" };
  const submit = () => ctrl.handleSubmit({ target: form, preventDefault() {} });
  const tick = () => new Promise((resolve) => setImmediate(resolve));

  submit();
  assert.equal(confirmPost, undefined, "a form outside the current room cannot send");
  c.rooms = [room, other];
  c.selectedRoom = room.id;
  c.agents = agents;
  submit();
  assert.equal(c.busy, "send");
  assert.equal(c.drafts.get(room.id), "第一条");
  confirmPost({ message: { roomId: room.id, text: form.value } });
  await tick();
  assert.equal(c.loading, true);
  assert.equal(c.busy, "");
  assert.equal(c.drafts.has(room.id), false);
  assert.equal(c.mentionsByRoom.has(room.id), false);
  assert.equal(c.drafts.get(other.id), "另一个房间的草稿");

  form.value = "第二条";
  submit();
  ctrl.handleInput({ target: { id: "collab-draft", form, value: "下一条草稿" } });
  c.mentionsByRoom.set(room.id, ["next-agent"]);
  confirmPost({ message: { roomId: room.id, text: form.value } });
  await tick();
  assert.equal(c.busy, "");
  assert.equal(c.drafts.get(room.id), "下一条草稿");
  assert.deepEqual(c.mentionsByRoom.get(room.id), ["next-agent"]);
  finishRead({ messages: [] });
  await tick();
  assert.equal(c.loading, false);
});
