/** Read-only projections. Trace history is not a live tool event stream. */
export const isV20 = (state) => state?.presentation === "v20";
const phases = {
  diagnose: "诊断",
  review: "候选审批",
  execute: "授权执行",
  done: "已结束",
};
const labels = {
  pending: "等待领取",
  running: "运行中",
  completed: "已完成",
  failed: "执行失败",
  cancelled: "已取消",
  skipped: "已跳过",
};
const stepLabels = {
  completed: "完成",
  running: "运行中",
  pending: "等待",
  failed: "失败",
};
const terminalStates = new Set(["completed", "failed", "cancelled", "skipped"]);
const lookup = (map, key, fallback) =>
  Object.hasOwn(map, key) ? map[key] : fallback;
const str = (value) =>
  typeof value === "string" && value.trim() ? value : null;
const date = (value) =>
  typeof value === "string" && Number.isFinite(Date.parse(value))
    ? Date.parse(value)
    : null;

export function workspaceExecution(entry = {}, state = {}) {
  const execution = entry.execution || {};
  const status = entry.status || {};
  const terminal = terminalStates.has(status.status);
  const reconcile = entry.reconciliation?.status === "required";
  const review = !terminal && entry.reviewState === "pending";
  const cancel = !terminal && execution.cancelRequested === true;
  const stale = Boolean(
    state.error || state.snapshot?.storage?.status === "read-only",
  );
  const snapshotMs = date(state.snapshot?.generatedAt);
  const deadlineMs = date(execution.leaseExpiresAt);
  const observedAt = snapshotMs === null ? null : state.snapshot.generatedAt;
  const leaseExpiresAt = deadlineMs === null ? null : execution.leaseExpiresAt;
  const leaseState =
    deadlineMs === null
      ? "missing"
      : snapshotMs === null
        ? "unverified"
        : deadlineMs <= snapshotMs
          ? "expired"
          : "valid";
  const leaseExpired = leaseState === "expired";
  const progress =
    typeof status.progress === "number" &&
    Number.isFinite(status.progress) &&
    status.progress >= 0 &&
    status.progress <= 100
      ? status.progress
      : null;
  const label = reconcile
    ? "待人工核对"
    : cancel
      ? "等待取消确认"
      : review
        ? "等待审批"
        : status.status === "running" && leaseExpired
          ? "租约到期 · 等待核对"
          : status.status === "pending" && execution.phase === "execute"
            ? "等待执行器领取"
            : status.status === "running" && execution.phase === "diagnose"
              ? "诊断中"
              : status.status === "running" && execution.phase === "execute"
                ? "执行已批准方案"
                : lookup(labels, status.status, "状态未知");
  const steps = Array.isArray(entry.trace)
    ? entry.trace.filter((step) => step && str(step.title))
    : [];
  const last = steps.at(-1);
  return {
    label,
    terminal,
    stale,
    leaseExpired,
    leaseState,
    observedAt,
    leaseExpiresAt,
    progress,
    phase: lookup(phases, execution.phase, "未提供"),
    message:
      (reconcile
        ? str(entry.reconciliation.reason)
        : cancel
          ? "已请求取消，尚未确认停止。"
          : str(status.message)) || "服务端未提供更详细的执行消息。",
    workerId: str(execution.workerId),
    traceCount: steps.length,
    lastStep: last
      ? { title: last.title, status: lookup(stepLabels, last.status, "未知") }
      : null,
    attention: reconcile || cancel || review || status.status === "failed",
    active:
      status.status === "running" &&
      !reconcile &&
      !cancel &&
      !review &&
      !stale &&
      !leaseExpired,
  };
}

export const jenkinsSource = (entry) => entry?.task?.payload?.context?.source;

const jenkinsTones = {
  SUCCESS: "success",
  FAILURE: "error",
  FAILED: "error",
  UNSTABLE: "warning",
  IN_PROGRESS: "info",
  PAUSED_PENDING_INPUT: "warning",
};
const duration = (value) =>
  Number.isFinite(value) && value >= 0 ? value : null;

export function jenkinsTaskNodes(entry, state) {
  const build = jenkinsSource(entry);
  if (build?.kind !== "jenkins") return [];

  const result = str(build.result);
  const buildNumber =
    Number.isSafeInteger(build.buildNumber) && build.buildNumber > 0
      ? ` #${build.buildNumber}`
      : "";
  const taskNodes = [
    {
      name: (result === "FAILURE" ? "失败构建" : "构建") + buildNumber,
      status: result ?? "结果未提供",
      tone: lookup(jenkinsTones, result, "neutral"),
    },
    { name: "构建导入", status: "已导入", tone: "success" },
  ];

  const events = entry.observation?.events;
  const latest = Array.isArray(events)
    ? events
        .filter(
          (event) =>
            str(event?.stage) &&
            str(event.state) &&
            date(event.observedAt) !== null,
        )
        .sort((a, b) => date(a.observedAt) - date(b.observedAt))
        .at(-1)
    : null;
  if (latest) {
    taskNodes.push({
      name: `执行器观测 · ${latest.stage}`,
      status: latest.state,
      tone: latest.state === "error" ? "error" : "neutral",
      observedAt: latest.observedAt,
      durationMs: duration(latest.durationMs),
    });
  }

  const execution = workspaceExecution(entry, state);
  const phase = entry.execution?.phase;
  const diagnosisFailed =
    entry.status?.status === "failed" &&
    entry.reconciliation?.status !== "required" &&
    (phase === "diagnose" ||
      (phase === "done" && !entry.reviewState && latest?.phase === "diagnose"));
  taskNodes.push({
    name: entry.task.payload.context.retryOf ? "重试任务" : "修复任务",
    status: diagnosisFailed ? "诊断失败" : execution.label,
    tone: diagnosisFailed
      ? "error"
      : execution.attention
        ? "warning"
        : execution.active
          ? "info"
          : "neutral",
  });

  return taskNodes;
}

export const jenkinsStatusTone = (status) =>
  lookup(jenkinsTones, status, "neutral");

export function jenkinsStageNodes(feed) {
  if (feed?.state !== "observed") return [];
  return feed.stages.map((stage) => ({
    ...stage,
    tone: jenkinsStatusTone(stage.status),
  }));
}

export function workspacePageNumbers(page, count) {
  const total = Number.isInteger(count) && count > 0 ? count : 1;
  const current = Number.isInteger(page)
    ? Math.min(total, Math.max(1, page))
    : 1;
  const ordered = [...new Set([1, total, current - 1, current, current + 1])]
    .filter((value) => value >= 1 && value <= total)
    .sort((a, b) => a - b);
  return ordered.flatMap((value, index) =>
    index && value - ordered[index - 1] > 1 ? ["gap", value] : [value],
  );
}

export const ACTIVITY_PAGE_SIZES = Object.freeze([10, 15, 20, 50]);

export function activityPageSize(value) {
  const size = Number(value);
  return ACTIVITY_PAGE_SIZES.includes(size) ? size : 15;
}
