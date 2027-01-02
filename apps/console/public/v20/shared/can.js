/** Unified capability guard. Views must not invent write access. */
export function can(snapshot, capability) {
  if (!snapshot || snapshot.storage?.status !== "ready") return false;
  if (snapshot.capabilities?.writable === false) return false;
  if (!capability) return snapshot.storage?.status === "ready";
  return snapshot.capabilities?.[capability] === true;
}

export function writeAllowed(snapshot) {
  if (!snapshot || snapshot.storage?.status !== "ready") return false;
  if (snapshot.capabilities?.writable === false) return false;
  return true;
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

/** Snapshot-only period analytics. Empty cohorts stay at a real zero baseline. */
const shanghaiDate = new Intl.DateTimeFormat("en-CA", {
  timeZone: "Asia/Shanghai",
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
});

function dateKey(value) {
  const ms = Date.parse(value);
  if (!Number.isFinite(ms)) return null;
  const parts = Object.fromEntries(
    shanghaiDate
      .formatToParts(ms)
      .filter((part) => part.type !== "literal")
      .map((part) => [part.type, part.value]),
  );
  return `${parts.year}-${parts.month}-${parts.day}`;
}

export function periodDays(value) {
  const days = Number(value);
  return [1, 7, 30].includes(days) ? days : 7;
}

export function snapshotAnalytics(tasks = [], { days = 7, now = Date.now() } = {}) {
  const period = periodDays(days);
  const timestamp = Number(now);
  const source = Array.isArray(tasks) ? tasks : [];
  const start = timestamp - (period - 1) * 86400000;
  const daily = [];
  for (let offset = period - 1; offset >= 0; offset -= 1) {
    const day = new Date(timestamp - offset * 86400000);
    const key = dateKey(day.toISOString());
    daily.push({ key, label: key ? key.slice(5).replace("-", "/") : "", total: 0, failed: 0 });
  }
  const byDate = new Map(daily.map((day) => [day.key, day]));
  const failures = new Map();
  let total = 0,
    completed = 0,
    failed = 0,
    running = 0,
    pending = 0;
  for (const item of source) {
    const created = item?.task?.metadata?.createdAt;
    const key = typeof created === "string" ? dateKey(created) : null;
    if (!key || Date.parse(created) < start - 86400000) continue;
    const bucket = byDate.get(key);
    if (!bucket) continue;
    total += 1;
    bucket.total += 1;
    const status = item.status?.status;
    if (status === "completed") completed += 1;
    else if (status === "failed") {
      failed += 1;
      bucket.failed += 1;
      const raw = item.status?.message || item.result?.error?.message || "未提供失败原因";
      const reason = typeof raw === "string" && raw ? raw : "未提供失败原因";
      failures.set(reason, (failures.get(reason) || 0) + 1);
    } else if (status === "running") running += 1;
    else if (status === "pending") pending += 1;
  }
  return {
    days: period,
    total,
    completed,
    failed,
    running,
    pending,
    successRate: total ? Math.round((completed * 1000) / total) / 10 : 0,
    daily,
    failures: [...failures.entries()]
      .map(([reason, count]) => ({ reason, count }))
      .sort((a, b) => b.count - a.count || a.reason.localeCompare(b.reason)),
  };
}

/** Lock one user action to a UUID requestId; retries reuse it, new actions reset. */
export function createRequestLock(randomId = () => globalThis.crypto.randomUUID()) {
  let current = null;
  return {
    begin(key) {
      if (current?.inflight && current.key === key) return null;
      if (current?.key === key && current.requestId) {
        current.inflight = true;
        return current.requestId;
      }
      const requestId = randomId();
      current = { key, requestId, inflight: true };
      return requestId;
    },
    succeed(key) {
      if (current?.key === key) current = null;
    },
    failKeep(key) {
      if (current?.key === key) current.inflight = false;
    },
    reset() {
      current = null;
    },
    peek() {
      return current;
    },
  };
}
