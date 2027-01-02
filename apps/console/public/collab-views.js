import { escapeHtml as e } from "./model.js";
import { icon } from "./icons.js";
import {
  agentStatusLabel, runStatusLabel, messageTypeLabel,
  pairingSecondsLeft, formatCountdown, pairingCommand,
  mentionableAgents,
} from "./collab-model.js";

const time = (value) => {
  const d = new Date(value);
  return Number.isNaN(+d) ? "" : new Intl.DateTimeFormat("zh-CN", {
    timeZone: "Asia/Shanghai", month: "2-digit", day: "2-digit",
    hour: "2-digit", minute: "2-digit", hour12: false,
  }).format(d);
};
const dot = (status) => `<span class="collab-dot is-${e(status || "offline")}" aria-hidden="true"></span>`;
const empty = (title, hint = "") =>
  `<div class="collab-empty"><p>${e(title)}</p>${hint ? `<small>${e(hint)}</small>` : ""}</div>`;
const streamNote = (c) =>
  `<span class="collab-stream">${c.stream === "live" ? "实时连接" : c.stream === "polling" ? "轮询同步" : "未连接"}</span>`;

function agentName(c, id) {
  return c.agents.find((a) => a.id === id)?.name || id;
}

function messageRow(c, m, groupChat) {
  const label = messageTypeLabel(m.type);
  const sender = m.sender === "system" ? "系统" : agentName(c, m.sender);
  if (groupChat && m.type === "progress")
    return `<details class="collab-progress" data-progress="${e(m.id)}"${c.openProgress.has(m.id) ? " open" : ""}>
      <summary id="progress-${e(m.id)}"><b>Thinking</b> · 运行进展 <time datetime="${e(m.createdAt)}">${e(time(m.createdAt))}</time></summary>
      <p><b>${e(sender)}</b> ${e(m.text)}</p></details>`;
  return `<div class="collab-msg is-${e(m.type)}">
    <div class="collab-msg-head"><b>${e(sender)}</b>${label ? `<span class="collab-tag">${e(label)}</span>` : ""}<time>${e(time(m.createdAt))}</time></div>
    <p>${e(m.text)}</p></div>`;
}

function composer(c, room) {
  const roomId = room.id;
  const mentions = c.mentionsByRoom.get(roomId) || [];
  const chips = mentionableAgents(c, room).map((a) =>
    `<button type="button" class="collab-chip ${mentions.includes(a.id) ? "is-on" : ""}" data-action="collab-mention" data-id="${e(a.id)}" aria-pressed="${mentions.includes(a.id)}">@${e(a.name)}</button>`).join("");
  return `<form id="collab-message-form" class="collab-composer" data-room="${e(roomId)}">
    ${chips ? `<div class="collab-chips" aria-label="派活给">${chips}</div>` : ""}
    <div class="collab-composer-row">
      <input id="collab-draft" name="text" autocomplete="off" maxlength="2000"
        value="${e(c.drafts.get(roomId) || "")}" placeholder="发消息，@Agent 派活" aria-label="消息内容" />
      <button class="btn btn-primary" type="submit" ${c.busy || c.error ? "disabled" : ""}>发送</button>
    </div></form>`;
}

function agentDrawer(c) {
  const agent = c.agents.find((a) => a.id === c.selectedAgent);
  if (!agent) return "";
  const runs = c.runs.filter((r) => r.agentId === agent.id).slice(-5).reverse();
  const rt = agent.runtime || {};
  return `<aside class="collab-drawer" aria-label="Agent 开发页">
    <div class="collab-drawer-head"><b>${dot(agent.status)}${e(agent.name)}</b>
      <button class="ui-icon-button icon-button" data-action="collab-agent-close" aria-label="关闭">${icon("X", 16)}</button></div>
    <dl class="collab-meta">
      <div><dt>状态</dt><dd>${e(agentStatusLabel(agent.status))}</dd></div>
      <div><dt>机器</dt><dd>${e(rt.machineName || "—")}${rt.os ? ` · ${e(rt.os)}` : ""}</dd></div>
      <div><dt>心跳</dt><dd>${e(time(rt.lastHeartbeatAt) || "—")}</dd></div>
      <div><dt>累计成本</dt><dd>${e(String(agent.costTotal ?? 0))}</dd></div>
    </dl>
    <h3>最近 Run</h3>
    ${runs.length ? runs.map((r) => `<div class="collab-run"><span>${e(runStatusLabel(r.status))}</span><p>${e(r.task)}</p><small>${e(time(r.updatedAt))} · 成本 ${e(String(r.cost ?? 0))}</small></div>`).join("") : empty("暂无 Run")}
  </aside>`;
}

function roomPane(c, rooms, selectedId, selectAction) {
  const room = rooms.find((r) => r.id === selectedId) || rooms[0];
  const list = rooms.map((r) =>
    `<button type="button" class="collab-room ${room && r.id === room.id ? "is-on" : ""}" data-action="${selectAction}" data-id="${e(r.id)}">
      <span>${e(r.name)}</span><small>${r.type === "dm" ? "私聊" : r.type === "task" ? "任务" : "群聊"}</small></button>`).join("");
  const groupChat = selectAction === "collab-room-select";
  const error = room && c.errorsByRoom.get(room.id);
  const messages = room && c.messagesByRoom[room.id];
  const history = messages?.length ? messages.map((m) => messageRow(c, m, groupChat)).join("")
    : error ? "" : empty(messages ? "暂无消息" : "正在读取消息…");
  return `<div class="collab-layout ${c.selectedAgent ? "has-drawer" : ""}">
    <nav class="collab-rooms" aria-label="房间列表">${list || empty("暂无房间", "Agent 接入后会自动进群")}</nav>
    <section class="collab-thread" aria-label="消息">
      ${error ? retryNotice(error) : ""}
      ${room ? `<div class="collab-messages" data-room="${e(room.id)}" role="region" aria-label="${e(room.name)}消息" tabindex="0">
        ${history}</div>${composer(c, room)}` : empty("选择一个房间")}
    </section>${agentDrawer(c)}</div>`;
}

function retryNotice(error) {
  return `<div class="collab-error" role="alert"><span>加载失败，${e(error)}</span>
    <button type="button" class="btn" data-action="collab-retry">重新读取</button></div>`;
}

function loadingNotice(s, selectedId) {
  const c = s.collab;
  if (s.authRequired || s.authPending || !c.matchesSnapshot(s.snapshot)) return empty("正在加载…");
  if (c.error) {
    const room = selectedId && c.rooms.find((r) => r.id === selectedId);
    return retryNotice(c.error) + (room ? composer(c, room) : "");
  }
  if (!c.roomsLoaded) return empty("正在加载…");
}

export function renderRoomsPage(s) {
  const c = s.collab;
  if (s.mode === "demo") return empty("演示模式不连接协作服务", "切到真实服务后查看群聊");
  const notice = loadingNotice(s, c.selectedRoom);
  if (notice) return notice;
  const rooms = c.rooms.filter((r) => r.type !== "dm");
  const online = c.agents.filter((a) => a.status !== "offline");
  return `<div class="collab-page collab-chat">
    <div class="collab-bar"><span>${online.length} 个 Agent 在线</span>${streamNote(c)}
      <span class="collab-bar-agents">${online.map((a) => `<button type="button" class="collab-chip" data-action="collab-agent-open" data-id="${e(a.id)}">${dot(a.status)}${e(a.name)}</button>`).join("")}</span></div>
    ${roomPane(c, rooms, c.selectedRoom, "collab-room-select")}</div>`;
}

export function renderDmPage(s) {
  const c = s.collab;
  if (s.mode === "demo") return empty("演示模式不连接协作服务");
  const notice = loadingNotice(s, c.selectedDm);
  if (notice) return notice;
  const dms = c.rooms.filter((r) => r.type === "dm");
  const start = c.agents.map((a) =>
    `<button type="button" class="collab-chip" data-action="collab-dm-start" data-id="${e(a.id)}">${dot(a.status)}${e(a.name)}</button>`).join("");
  return `<div class="collab-page">
    <div class="collab-bar"><span>与 Agent 私聊</span>${streamNote(c)}<span class="collab-bar-agents">${start}</span></div>
    ${roomPane(c, dms, c.selectedDm, "collab-dm-select")}</div>`;
}

function pairingBox(c) {
  const left = c.pairing ? pairingSecondsLeft(c.pairing.expiresAt) : 0;
  if (!c.pairing || left === 0)
    return `<section class="collab-card"><h2>接入新 Agent</h2>
      <p class="collab-hint">在目标电脑或服务器装好 daemon 后，用一次性配对码接入，进同一个群聊。</p>
      <button class="btn btn-primary" data-action="collab-pairing-create" ${c.busy ? "disabled" : ""}>生成配对码</button></section>`;
  const cmd = pairingCommand(c.pairing.pairingCode, typeof location !== "undefined" ? location.origin : "");
  return `<section class="collab-card"><h2>接入新 Agent</h2>
    <p class="collab-hint">配对码单次有效，剩余 <b data-collab-countdown>${formatCountdown(left)}</b>。在目标机器执行：</p>
    <code class="collab-code">${e(cmd)}</code>
    <div class="collab-row"><button class="btn" data-action="collab-pairing-copy">复制命令</button>
    <button class="btn" data-action="collab-pairing-create">重新生成</button></div></section>`;
}

function configDrawer(c) {
  const agent = c.agents.find((a) => a.id === c.configAgent);
  if (!agent) return "";
  const cfg = c.config || {};
  const usage = c.usage || {};
  return `<aside class="collab-drawer is-wide" aria-label="模型与 Key 配置">
    <div class="collab-drawer-head"><b>${e(agent.name)} · 模型配置</b>
      <button class="ui-icon-button icon-button" data-action="collab-config-close" aria-label="关闭">${icon("X", 16)}</button></div>
    <form id="collab-config-form" data-agent="${e(agent.id)}">
      <label>Provider<input name="provider" value="${e(cfg.provider || "")}" required maxlength="64" /></label>
      <label>模型<input name="model" value="${e(cfg.model || "")}" required maxlength="128" /></label>
      <label>单 Run 预算<input name="budgetPerRun" type="number" min="0" step="any" value="${e(cfg.budgetPerRun ?? "")}" /></label>
      <label>每日预算<input name="budgetDaily" type="number" min="0" step="any" value="${e(cfg.budgetDaily ?? "")}" /></label>
      <label>API Key${cfg.keyMasked ? `（当前 ${e(cfg.keyMasked)}）` : ""}<input name="apiKey" type="password" autocomplete="off" placeholder="留空不改" /></label>
      <p class="collab-hint">今日已用 ${e(String(usage.dailySpend ?? 0))} · 累计 ${e(String(usage.costTotal ?? 0))} · ${e(String(usage.runCount ?? 0))} 个 Run</p>
      <div class="collab-row"><button class="btn btn-primary" type="submit" ${c.busy ? "disabled" : ""}>保存</button>
      <button class="btn" type="button" data-action="collab-key-rotate" data-id="${e(agent.id)}">轮换 Key</button>
      <button class="btn" type="button" data-action="collab-key-revoke" data-id="${e(agent.id)}">撤销 Key</button></div>
    </form></aside>`;
}

export function renderAgentsPage(s) {
  const c = s.collab;
  if (s.mode === "demo") return empty("演示模式不连接协作服务");
  const notice = loadingNotice(s);
  if (notice) return notice;
  const cards = c.agents.map((a) => {
    const rt = a.runtime || {};
    return `<section class="collab-card collab-agent">
      <div class="collab-agent-head"><b>${dot(a.status)}${e(a.name)}</b><span>${e(agentStatusLabel(a.status))}</span></div>
      <p class="collab-hint">${e(rt.machineName || "—")}${rt.os ? ` · ${e(rt.os)}` : ""} · 心跳 ${e(time(rt.lastHeartbeatAt) || "—")} · 成本 ${e(String(a.costTotal ?? 0))}</p>
      <div class="collab-row">
        <button class="btn" data-action="collab-config-open" data-id="${e(a.id)}">模型 / Key</button>
        <button class="btn" data-action="collab-dm-start" data-id="${e(a.id)}">私聊</button>
        ${rt.id && rt.pairingStatus !== "revoked" ? `<button class="btn" data-action="collab-revoke" data-id="${e(rt.id)}">撤销配对</button>` : ""}
      </div></section>`;
  }).join("");
  return `<div class="collab-page"><div class="collab-bar"><span>${c.agents.length} 个 Agent</span>${streamNote(c)}</div>
    <div class="collab-layout ${c.configAgent ? "has-drawer" : ""}"><div class="collab-main">
    ${pairingBox(c)}${cards || empty("暂无 Agent", "生成配对码，在目标机器执行命令接入")}
    </div>${configDrawer(c)}</div></div>`;
}
