// Pure helpers for the SuperAgent collaboration views (HUB-SUPER-006).
export const COLLAB_VIEWS = Object.freeze(["rooms", "agents", "dm"]);
export const isCollabView = (view) => COLLAB_VIEWS.includes(view);

export const agentStatusLabel = (status) =>
  ({ online: "在线", running: "运行中", blocked: "阻塞", offline: "离线" })[status] || status || "未知";
export const runStatusLabel = (status) =>
  ({
    queued: "排队中", dispatched: "已派发", running: "运行中",
    waiting_approval: "待审批", blocked: "阻塞", completed: "已完成",
    failed: "失败", cancelled: "已取消",
  })[status] || status || "未知";
export const messageTypeLabel = (type) =>
  ({ text: "", dispatch: "派活", progress: "进展", approval: "待审批", system: "系统", conclusion: "汇总" })[type] ?? type;

/** Toggle an agent id in the mentions list (immutable). */
export function toggleMention(mentions, agentId) {
  const list = Array.isArray(mentions) ? mentions : [];
  return list.includes(agentId) ? list.filter((id) => id !== agentId) : [...list, agentId];
}

/** Merge incoming messages by id, keep seq order, drop duplicates. */
export function mergeMessages(existing, incoming) {
  const byId = new Map();
  for (const message of [...(existing || []), ...(incoming || [])])
    if (message && message.id) byId.set(message.id, message);
  return [...byId.values()].sort((a, b) => (a.seq ?? 0) - (b.seq ?? 0));
}

/** Seconds left for a pairing code; 0 when expired or missing. */
export function pairingSecondsLeft(expiresAt, now = Date.now()) {
  const left = Math.floor((Date.parse(expiresAt) - now) / 1000);
  return Number.isFinite(left) && left > 0 ? left : 0;
}
export const formatCountdown = (seconds) =>
  `${String(Math.floor(seconds / 60)).padStart(2, "0")}:${String(seconds % 60).padStart(2, "0")}`;

export const pairingCommand = (code, origin = "") =>
  `heal-agent pair --hub ${origin || "<Hub 地址>"} --code ${code}`;

export function isDmMember(room, id) {
  return Array.isArray(room.memberAgentIds) && room.memberAgentIds.length === 1 && room.memberAgentIds[0] === id;
}

export function mentionableAgents(c, room) {
  return c.agents.filter((agent) => agent.status !== "offline" &&
    (room.type !== "dm" || isDmMember(room, agent.id)));
}

const noSnapshot = (snapshot) => !snapshot;

export function initialCollabState(snapshot) {
  const { id, repo } = snapshot?.project || {};
  const session = snapshot?.csrfToken;
  return {
    matchesSnapshot: snapshot ? (next) => id === next?.project?.id &&
      repo === next?.project?.repo && session === next?.csrfToken : noSnapshot,
    loaded: false, loading: false, error: "", stream: "off", lastSeq: 0,
    rooms: [], agents: [], runs: [], messagesByRoom: {},
    selectedRoom: "", selectedDm: "", selectedAgent: "",
    drafts: new Map(), mentionsByRoom: new Map(), errorsByRoom: new Map(),
    openProgress: new Set(), roomsLoaded: false,
    pairing: null, configAgent: "", config: null, usage: null, busy: "",
  };
}
