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
