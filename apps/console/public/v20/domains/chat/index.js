

export const WAITING_CLAIM = "等待 Agent 认领（queued）";

export function roomsOf(payload, type) {
  const rooms = Array.isArray(payload?.rooms) ? payload.rooms : [];
  if (type === "dm") return rooms.filter((room) => room.type === "dm");
  return rooms.filter((room) => room.type !== "dm");
}

export function waitingForClaim(messages, runs, roomId) {
  const roomRuns = (runs ?? []).filter((run) => run.roomId === roomId);
  if (roomRuns.some((run) => run.status === "queued" || run.status === "dispatched"))
    return true;
  const list = messages ?? [];
  const lastUser = [...list].reverse().find((msg) => msg.sender && msg.sender !== "system");
  if (!lastUser) return false;
  return !list.some(
    (msg) =>
      msg.seq > lastUser.seq &&
      msg.sender &&
      msg.sender !== lastUser.sender &&
      msg.sender !== "system",
  );
}

export function mentionHtml(text) {
  return String(text ?? "");
}

export async function loadChatState(api, { roomId, dm = false } = {}) {
  const [roomsPayload, runsPayload] = await Promise.all([
    api.superagent("superagentRooms"),
    api.superagent("superagentRuns").catch(() => ({ runs: [] })),
  ]);
  const rooms = roomsPayload.rooms ?? [];
  const visible = rooms.filter((room) => (dm ? room.type === "dm" : room.type !== "dm"));
  const selected = visible.find((room) => room.id === roomId) || visible[0] || null;
  let messages = [];
  if (selected) {
    const payload = await api.superagent("superagentMessages", selected.id);
    messages = payload.messages ?? [];
  }
  return {
    rooms: visible,
    room: selected,
    messages,
    runs: runsPayload.runs ?? [],
    error: null,
  };
}

import { e, formatTime } from "../../shared/view.js";
import { can } from "../../shared/can.js";

function thinkingBlock(message) {
  const steps = message.meta?.thinkingSteps || message.thinkingSteps;
  if (!Array.isArray(steps) || !steps.length) return "";
  return `<details class="p2-think"><summary>Thinking</summary><ol>${steps
    .map((step) => `<li>${e(typeof step === "string" ? step : step.text || "")}</li>`)
    .join("")}</ol></details>`;
}

function approvalCards(snapshot, ui, items = []) {
  items = items.filter((item) => item.status === "pending");
  if (!items.length) return "";
  return items
    .map((item) => {
      const allowed = can(snapshot, item.kind === "protected-path" ? "approveProtectedPaths" : "approve");
      return `<article class="p2-inline-appr">
        <b>${e(item.title)}</b>
        <p>与审批中心同一条记录 · 修订 ${e(item.revision)}</p>
        ${ui.conflict ? `<p class="muse-banner is-error">${e(ui.conflict)}</p>` : ""}
        <button class="muse-btn primary" data-action="approval-ask" data-id="${e(item.id)}" data-decision="approve" ${allowed ? "" : "disabled"}>批准</button>
        <button class="muse-btn danger" data-action="approval-ask" data-id="${e(item.id)}" data-decision="reject" ${allowed ? "" : "disabled"}>拒绝</button>
      </article>`;
    })
    .join("");
}

function runningCards(snapshot) {
  const rows = (snapshot?.tasks ?? []).filter((item) => item.status?.status === "running");
  if (!rows.length) return "";
  return `<div class="p2-run-cards">${rows
    .map(
      (item) =>
        `<a class="p2-run" href="#tasks?task=${encodeURIComponent(item.task.id)}">${e(item.title)} · 运行中</a>`,
    )
    .join("")}</div>`;
}

export function renderChatPage(state, snapshot, ui, { dm = false, writable = true, approvals = [] } = {}) {
  if (state?.error)
    return `<div class="muse-banner is-error" role="alert">${e(state.error)} <button class="muse-btn" data-action="refresh">重试</button></div>`;
  const rooms = state?.rooms ?? [];
  if (!rooms.length) {
    return `<section class="p2-chat"><h1>${dm ? "私聊" : "群聊"}</h1>
      <div class="muse-empty"><strong>${dm ? "暂无私聊会话" : "暂无协作房间"}</strong>
      <p>当前没有真实房间记录，不会填充演示对话。</p>
      <button class="muse-btn primary" data-action="${dm ? "dm-create" : "room-create"}" ${writable ? "" : "disabled"}>${dm ? "新建私聊" : "新建房间"}</button></div></section>`;
  }
  const room = state.room;
  const messages = state.messages ?? [];
  const waiting = room ? waitingForClaim(messages, state.runs, room.id) : false;
  const bubbles = messages
    .map((message) => {
      const mentions = (message.mentions ?? []).map((id) => `@${id}`).join(" ");
      return `<article class="p2-msg ${message.sender === "system" ? "is-sys" : ""}">
        <header><b>${e(message.sender || "未知")}</b><time>${e(formatTime(message.createdAt))}</time></header>
        ${thinkingBlock(message)}
        <p>${e(message.text)}</p>
        ${mentions ? `<p class="p2-mentions">${e(mentions)}</p>` : ""}
      </article>`;
    })
    .join("");
  return `<section class="p2-chat">
    <header class="p2-head"><div><h1>${e(room?.name || (dm ? "私聊" : "群聊"))}</h1><p>${e(room?.type || "")}</p></div>
      <button class="muse-btn" data-action="${dm ? "dm-create" : "room-create"}" ${writable ? "" : "disabled"}>${dm ? "新建私聊" : "新建房间"}</button></header>
    ${approvalCards(snapshot, ui, approvals)}
    ${runningCards(snapshot)}
    <div class="p2-msgs">${bubbles || `<div class="muse-empty"><strong>还没有消息</strong><p>发送后将等待真实 Agent 认领。</p></div>`}</div>
    ${waiting ? `<div class="muse-banner" role="status">${e(WAITING_CLAIM)}</div>` : ""}
    <form class="p2-composer" id="v20-chat-form">
      <textarea id="v20-chat-input" name="text" rows="2" maxlength="4000" placeholder="${dm ? "私聊追问或单独派活…" : "发消息，或 @Agent 派活…"}">${e(ui.draft || "")}</textarea>
      <button class="muse-btn primary" type="submit" ${writable ? "" : "disabled"}>发送</button>
    </form>
  </section>`;
}

export function renderRoomNav(rooms, currentId, { dm = false } = {}) {
  if (!rooms?.length)
    return `<div class="p2-subnav"><p>${dm ? "暂无私聊" : "暂无房间"}</p></div>`;
  return `<div class="p2-subnav">${rooms
    .map(
      (room) =>
        `<a class="${room.id === currentId ? "sel" : ""}" href="#${dm ? "dm" : "chat"}?room=${encodeURIComponent(room.id)}">${e(room.name)}</a>`,
    )
    .join("")}</div>`;
}
