export const findingEvents = Object.freeze({
  firing: "触发",
  repeat: "重复投递",
  resolved: "已恢复",
  late: "迟到投递",
  linked: "关联任务",
});
export const repairOutcomes = Object.freeze({
  created: "已创建修复任务",
  duplicate: "已存在修复任务",
  ignored: "未创建任务",
});

const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;
// Grafana deliveries without a group key all carry the digest of the empty string.
const emptyGroupHash =
  "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";

export function findingGroups(items) {
  const groups = new Map();
  for (const row of items) {
    const key =
      row.groupKeyHash === emptyGroupHash
        ? row
        : row.namespace + ":" + row.groupKeyHash;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(row);
  }
  return groups.values();
}

const text = (value) => typeof value === "string" && value.trim().length > 0;
const instant = (value) => text(value) && Number.isFinite(Date.parse(value));
const positive = (value) => Number.isSafeInteger(value) && value > 0;
const validEvent = (event) =>
  instant(event?.at) &&
  text(event.kind) &&
  Object.hasOwn(findingEvents, event.kind) &&
  positive(event.count);

function validFinding(row, namespace) {
  return (
    row?.namespace === namespace &&
    text(row.id) &&
    uuid.test(row.id) &&
    text(row.alertName) &&
    text(row.severity) &&
    text(row.fingerprint) &&
    text(row.groupKeyHash) &&
    ["firing", "resolved"].includes(row.status) &&
    instant(row.startsAt) &&
    (row.endsAt === null || instant(row.endsAt)) &&
    instant(row.firstSeenAt) &&
    instant(row.lastSeenAt) &&
    positive(row.deliveries) &&
    (row.taskId === null || text(row.taskId)) &&
    (row.taskStatus === null || text(row.taskStatus)) &&
    (row.buildNumber === null || positive(row.buildNumber)) &&
    Array.isArray(row.events) &&
    row.events.every(validEvent)
  );
}

export function checkFindings(data, projectId, namespace, page) {
  if (
    data?.projectId !== projectId ||
    data.namespace !== namespace ||
    data.page !== page ||
    data.pageSize !== 15 ||
    typeof data.enabled !== "boolean" ||
    !Array.isArray(data.items) ||
    data.items.length > data.pageSize ||
    !Number.isSafeInteger(data.total) ||
    data.total < data.items.length ||
    !data.items.every((row) => validFinding(row, namespace)) ||
    new Set(data.items.map((row) => row.id)).size !== data.items.length
  )
    throw new Error("告警接入记录与当前查询不符或格式错误，请刷新核对。");
}

export function repairReceipt({ outcome, taskId, message }) {
  if (
    !text(outcome) ||
    !Object.hasOwn(repairOutcomes, outcome) ||
    typeof message !== "string" ||
    (taskId !== null && !text(taskId))
  )
    throw new Error("转修复结果无法确认，请刷新队列核对。");
  return { outcome, taskId, message };
}

export function repairBlock(state, w, row) {
  if (
    w.tab !== "findings" ||
    !row ||
    w.loading ||
    w.error ||
    row.namespace !==
      (w.namespace || state.snapshot?.monitoring?.namespaces?.[0])
  )
    return "请先刷新告警队列";
  if (row.taskId !== null) return "已关联任务";
  if (row.status !== "firing") return "已恢复，无需转修复";
  const { snapshot } = state;
  const source = snapshot?.integrations?.jenkins;
  if (
    state.mode !== "live" ||
    state.authRequired ||
    state.authPending ||
    !snapshot?.csrfToken
  )
    return "请先登录管理会话";
  if (snapshot.storage?.status === "read-only") return "存储只读，暂不能转修复";
  if (
    source?.configured !== true ||
    !text(source.sourceId) ||
    !text(source.sourceFingerprint)
  )
    return "未配置 Jenkins 来源";
  if (snapshot.capabilities?.importCi !== true)
    return "没有 Jenkins 构建导入权限";
  if (state.pendingAction) return "正在处理，请稍候";
  return "";
}
