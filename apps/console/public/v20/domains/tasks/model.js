const names = {
  pending: "排队中",
  running: "运行中",
  completed: "已完成",
  failed: "失败",
  cancelled: "已取消",
  skipped: "已跳过",
  review: "待审批",
  reconciliation: "待核对",
};
const phases = {
  diagnose: "诊断",
  review: "方案审阅",
  execute: "执行",
  done: "已结束",
};
const priorities = { urgent: "紧急", high: "高", medium: "中", low: "低" };
const tones = {
  running: "info",
  completed: "success",
  failed: "error",
  review: "warning",
  reconciliation: "warning",
};
const timestamp = (value) =>
  typeof value === "string" && Number.isFinite(Date.parse(value));
const moduleLabels = {
  "lint-error": "Lint 错误",
  "format-error": "代码格式",
  "type-error": "类型错误",
  "unit-test-failure": "单元测试",
  "e2e-test-failure": "端到端测试",
  "architecture-violation": "架构检查",
  "security-issue": "安全检查",
  "ci-failure": "CI 失败",
  "doc-outdated": "文档同步",
  "dependency-issue": "依赖检查",
  "performance-regression": "性能回归",
};
const matchesScope = (row, scope) =>
  scope === "running"
    ? row.state === "running"
    : scope === "attention"
      ? row.attention
      : scope === "queued"
        ? row.queued
        : scope === "ended"
          ? row.ended
          : true;
const nonempty = (value) => (typeof value === "string" && value.trim() ? value.trim() : null);

export function taskSourceMeta(item) {
  const raw = item?.task?.payload?.context?.source;
  const jobName = nonempty(raw?.jobName);
  const kind =
    nonempty(raw?.kind) ?? nonempty(item?.task?.metadata?.triggeredBy) ?? null;
  const moduleId = nonempty(item?.task?.type);
  const moduleLabel = moduleId ? (moduleLabels[moduleId] ?? moduleId) : null;
  const sourceKey = jobName
    ? `job:${jobName}`
    : kind
      ? `kind:${kind}`
      : moduleId
        ? `module:${moduleId}`
        : "unknown";
  const sourceLabel = jobName
    ? jobName
    : kind === "manual"
      ? "手工"
      : kind === "jenkins"
        ? "Jenkins"
        : (kind ?? moduleLabel ?? "未提供");
  return {
    sourceKind: kind,
    sourceJobName: jobName,
    sourceModule: moduleId,
    sourceModuleLabel: moduleLabel,
    sourceKey,
    sourceLabel,
  };
}

export function matchesTaskSource(row, source = "all") {
  if (!source || source === "all") return true;
  return (
    row.sourceKey === source ||
    row.sourceJobName === source ||
    row.sourceLabel === source ||
    row.sourceKind === source ||
    row.sourceModule === source
  );
}

export function collectTaskSources(rows) {
  const counts = new Map();
  for (const row of rows ?? []) {
    const key = row.sourceKey || "unknown";
    const current = counts.get(key) ?? {
      key,
      label: row.sourceLabel || "未提供",
      count: 0,
    };
    current.count += 1;
    counts.set(key, current);
  }
  return [...counts.values()].sort((a, b) => a.label.localeCompare(b.label, "zh"));
}

export function taskRows(snapshot) {
  return (snapshot?.tasks ?? [])
    .map((item) => {
      const observations = item.observation?.events ?? [];
      const recent = observations
        .filter((x) => timestamp(x.observedAt))
        .slice()
        .sort((a, b) => Date.parse(b.observedAt) - Date.parse(a.observedAt))[0];
      const known = [
        [recent?.observedAt, "执行器观测"],
        [item.status.completedAt, "任务结束"],
        [item.status.startedAt, "任务启动"],
        [item.task.metadata?.createdAt, "任务创建"],
      ]
        .filter(([at]) => timestamp(at))
        .sort((a, b) => Date.parse(b[0]) - Date.parse(a[0]));
      const state =
        item.reconciliation?.status === "required"
          ? "reconciliation"
          : item.reviewState === "pending"
            ? "review"
            : item.status.status;
      return {
        id: item.task.id,
        title: item.title,
        revision: item.revision,
        type: item.task.type,
        state,
        statusLabel: names[state] ?? "状态未知",
        tone: tones[state] ?? "neutral",
        phase: phases[item.execution.phase] ?? "未提供",
        progress: item.status.progress,
        currentAction: recent
          ? `${recent.stage} · ${recent.state}`
          : item.status.message || "未采集",
        message: item.status.message,
        engineId: item.engineId,
        engineName:
          snapshot.engines?.find((x) => x.id === item.engineId)?.name ??
          item.engineId ??
          "未分配",
        priority:
          priorities[item.task.priority] ?? item.task.priority ?? "未提供",
        lastKnownAt: known[0]?.[0] ?? null,
        timeSource: known[0]?.[1] ?? "未知",
        attention: ["failed", "review", "reconciliation"].includes(state),
        queued: state === "pending",
        ended: ["completed", "cancelled", "skipped"].includes(state),
        source:
          item.task.payload?.context?.source?.kind ??
          item.task.metadata?.source ??
          "未提供",
        ...taskSourceMeta(item),
      };
    })
    .sort(
      (a, b) =>
        (Date.parse(b.lastKnownAt) || 0) - (Date.parse(a.lastKnownAt) || 0) ||
        a.id.localeCompare(b.id),
    );
}

/**
 * Daily creation counts for the last seven days, taken only from tasks whose
 * creation time is known. Days without tasks stay zero because the count is
 * computed from real records, not from a placeholder series.
 */
export function dailyTrend(snapshot, now = Date.now()) {
  const days = [];
  for (let offset = 6; offset >= 0; offset -= 1) {
    const day = new Date(now - offset * 86400000);
    days.push({
      key: day.toISOString().slice(0, 10),
      label: `${day.getMonth() + 1}/${day.getDate()}`,
      count: 0,
    });
  }
  for (const item of snapshot?.tasks ?? []) {
    const at = item.task.metadata?.createdAt;
    if (typeof at !== "string" || !Number.isFinite(Date.parse(at))) continue;
    const key = new Date(at).toISOString().slice(0, 10);
    const day = days.find((entry) => entry.key === key);
    if (day) day.count += 1;
  }
  return days;
}

function readOnlyStorageReason(storage) {
  if (storage?.status !== "read-only") return null;
  const reason = Object.hasOwn(storage, "reason") ? storage.reason : null;
  if (reason === "STORE_FULL") return "达到配置容量上限";
  if (reason === "STORE_WRITE_ERROR") return "最近一次保存失败；该次变更未写入本地状态。";
  return "原因未提供";
}

export function overviewModel(snapshot) {
  const rows = taskRows(snapshot);
  return {
    counts: {
      total: rows.length,
      running: rows.filter((x) => x.state === "running").length,
      attention: rows.filter((x) => x.attention).length,
      queued: rows.filter((x) => x.queued).length,
      ended: rows.filter((x) => x.ended).length,
    },
    recent: rows.slice(0, 7),
    attention: rows.filter((x) => x.attention).slice(0, 5),
    trend: dailyTrend(snapshot),
    generatedAt: snapshot?.generatedAt ?? null,
    project: snapshot?.project,
    storage: snapshot?.storage?.status,
    storageReason: readOnlyStorageReason(snapshot?.storage),
    engines: (snapshot?.engines ?? []).map(({ id, name, status }) => ({
      id,
      name,
      status,
    })),
  };
}

export function taskListModel(
  snapshot,
  { query = "", scope = "all", source = "all", page = 1, pageSize = 20 } = {},
) {
  const rows = taskRows(snapshot),
    q = query.trim().toLocaleLowerCase();
  const filtered = rows.filter(
    (row) =>
      matchesScope(row, scope) &&
      matchesTaskSource(row, source) &&
      (!q ||
        [row.title, row.id, row.engineName, row.type, row.sourceLabel, row.sourceJobName, row.sourceModule]
          .join(" ")
          .toLocaleLowerCase()
          .includes(q)),
  );
  const size =
    Number.isSafeInteger(pageSize) && pageSize > 0 && pageSize <= 100
      ? pageSize
      : 20;
  const pageCount = Math.max(1, Math.ceil(filtered.length / size));
  const current = Number.isSafeInteger(page) ? Math.min(pageCount, Math.max(1, page)) : 1;
  return {
    items: filtered.slice((current - 1) * size, current * size),
    total: filtered.length,
    page: current,
    pageCount,
    pageSize: size,
    query,
    scope,
    source,
    sources: collectTaskSources(rows),
    counts: overviewModel(snapshot).counts,
  };
}

export function taskDetail(snapshot, id) {
  const item = snapshot?.tasks?.find((x) => x.task.id === id);
  if (!item) return null;
  return {
    ...taskRows(snapshot).find((x) => x.id === id),
    repo: item.task.payload?.repo ?? null,
    branch: item.task.payload?.branch ?? null,
    workerId: item.execution.workerId ?? null,
    leaseExpiresAt: item.execution.leaseExpiresAt ?? null,
    observations: (item.observation?.events ?? []).map((x) => ({
      stage: x.stage,
      state: x.state,
      observedAt: x.observedAt,
    })),
    trace: (item.trace ?? []).map((x) => ({
      title: x.title,
      status: x.status,
      durationMs: x.durationMs,
    })),
    proposal: item.proposal?.summary ?? null,
    result: item.result
      ? {
          success: item.result.success,
          action: item.result.action,
          error: item.result.error?.message ?? null,
        }
      : null,
  };
}
