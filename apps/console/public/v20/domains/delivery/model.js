export const DELIVERY_ENVS = Object.freeze(["dev", "sit", "prod"]);
export const DELIVERY_ACTIONS = Object.freeze({
  release: "发布",
  freeze: "冻结",
  rollback: "回滚",
  unfreeze: "解除冻结",
});

export function deliveryWriteAllowed(snapshot, configured) {
  if (!configured) return false;
  if (!snapshot || snapshot.storage?.status !== "ready") return false;
  if (snapshot.capabilities?.writable === false) return false;
  return true;
}

export function confirmCopy({ environment, action, version, impact }) {
  return {
    environment,
    action: DELIVERY_ACTIONS[action] || action,
    version: version || "未指定版本",
    impact: impact || `${environment} 环境将执行${DELIVERY_ACTIONS[action] || action}`,
    highRisk: environment === "prod",
  };
}
