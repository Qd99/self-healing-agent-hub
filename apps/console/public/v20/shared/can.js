/** Unified capability guard. Views must not invent write access. */
export function can(snapshot, capability) {
  if (!snapshot || snapshot.storage?.status !== "ready") return false;
  if (snapshot.capabilities?.writable === false) return false;
  if (!capability) return snapshot.storage?.status === "ready";
  return snapshot.capabilities?.[capability] === true;
}

export function readonlyReason(snapshot) {
  if (!snapshot) return "尚未读取管理快照。";
  if (snapshot.storage?.status !== "ready")
    return (
      snapshot.storage?.message ||
      "存储已进入只读降级，写操作已禁用。请恢复容量或锁后再试。"
    );
  if (snapshot.capabilities?.writable === false)
    return "当前快照标记为不可写，写操作已禁用。";
  return "";
}
