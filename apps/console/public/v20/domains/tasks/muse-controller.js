import { can } from "../../shared/can.js";
import { museTaskList, museTaskRows } from "./muse-model.js";

export function tasksPageState(snapshot, ui) {
  return {
    model: museTaskList(snapshot, ui),
    selectedRow: ui.taskId
      ? museTaskRows(snapshot).find((row) => row.id === ui.taskId) || null
      : null,
    canCreate: can(snapshot, "trigger"),
  };
}

export function retryBlocked(item) {
  return (
    item?.reconciliation?.status === "required" ||
    Boolean(item?.execution?.blockedByReconciliation)
  );
}
