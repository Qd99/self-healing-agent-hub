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
