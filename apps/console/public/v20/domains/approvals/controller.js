import { can } from "../../shared/can.js";
import { collectApprovals, pendingApprovals } from "./model.js";

export function approvalWriteState(snapshot, item) {
  if (!item) return { allowed: false, reason: "未选择审批单。" };
  if (item.kind === "protected-path") {
    const allowed = can(snapshot, "approveProtectedPaths");
    return {
      allowed,
      reason: allowed
        ? ""
        : snapshot?.storage?.status !== "ready"
          ? snapshot.storage.message
          : "当前会话不能批准受保护路径变更。",
    };
  }
  const allowed = can(snapshot, "approve") && Boolean(item.gate);
  return {
    allowed,
    reason: allowed
      ? ""
      : snapshot?.storage?.status !== "ready"
        ? snapshot.storage.message
        : "当前快照不允许审批，或此单已不在待处理关卡。",
  };
}

export function decisionBody(item, { decision, comment }) {
  if (item.kind === "protected-path") return { changeId: item.id };
  return {
    expectedRevision: item.revision,
    round: item.round,
    decision,
    comment: comment || "",
    nodeId: item.gate.id,
  };
}

export function pendingCount(snapshot) {
  return pendingApprovals(collectApprovals(snapshot)).length;
}
