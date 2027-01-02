export const SLA_UNCONFIGURED = "未配置 SLA / 默认人工审批（fail-closed）";
export const SLA_DEFAULT_PILL = "默认人工审批";
export const CONFLICT_MESSAGE = "该审批单已在别处更新";

const pendingGate = (entry) =>
  entry?.approvalFlow?.status === "pending" &&
  entry.reviewState === "pending" &&
  entry.execution?.phase === "review"
    ? entry.approvalFlow.gates?.find((gate) => gate.status === "pending")
    : null;

function patternExpression(pattern) {
  let result = "";
  for (let index = 0; index < pattern.length; index += 1) {
    const character = pattern[index];
    if (character === "*" && pattern[index + 1] === "*") {
      result += ".*";
      index += 1;
    } else if (character === "*") result += "[^/]*";
    else if (character === "?") result += "[^/]";
    else result += character.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  }
  return new RegExp(`^${result}$`);
}

export function pathMatchesProtectedPattern(path, pattern) {
  if (typeof path !== "string" || typeof pattern !== "string" || !pattern)
    return false;
  if (pattern.endsWith("/"))
    return path === pattern.slice(0, -1) || path.startsWith(pattern);
  const expression = patternExpression(pattern);
  return (
    expression.test(path) ||
    (!pattern.includes("/") &&
      path.split("/").some((part) => expression.test(part)))
  );
}

const matchedProtectedPaths = (entry) => {
  const patterns = entry?.safety?.protectedPaths ?? [];
  const files = (entry?.diff ?? [])
    .map((file) => file?.path)
    .filter((path) => typeof path === "string");
  return files.filter((path) =>
    patterns.some((pattern) => pathMatchesProtectedPattern(path, pattern)),
  );
};

export function slaView(record) {
  const deadline = record?.slaDeadlineAt;
  const tier = record?.tier;
  if (
    typeof deadline === "string" &&
    Number.isFinite(Date.parse(deadline)) &&
    typeof tier === "string" &&
    tier
  ) {
    const remain = Date.parse(deadline) - Date.now();
    return {
      configured: true,
      tier,
      deadline,
      remainMs: remain,
      label: remain <= 0 ? "已超时" : "剩余时效",
    };
  }
  return { configured: false, label: SLA_UNCONFIGURED };
}

export function collectApprovals(snapshot) {
  const items = [];
  for (const entry of snapshot?.tasks ?? []) {
    const gate = pendingGate(entry);
    const flow = entry.approvalFlow;
    if (!flow) continue;
    const protectedHits = matchedProtectedPaths(entry);
    items.push({
      id: entry.task.id,
      kind: "task",
      title: entry.title || entry.task?.payload?.title || entry.task.id,
      actor: entry.approvalFlow?.history?.at(-1)?.actor || "未记录",
      status: flow.status,
      round: flow.round,
      revision: entry.revision,
      gate,
      risk: protectedHits.length ? "high" : gate ? "medium" : "low",
      protectedPath: protectedHits.length > 0,
      protectedPaths: protectedHits,
      sla: slaView(entry),
      updatedAt: entry.updatedAt || entry.task?.createdAt,
      entry,
    });
  }
  const change = snapshot?.protectedPathChange;
  if (change) {
    items.unshift({
      id: change.changeId,
      kind: "protected-path",
      title: "受保护路径清单变更",
      actor: "配置变更",
      status: "pending",
      round: 1,
      revision: snapshot.revision,
      gate: { id: "protected-paths", title: "受保护路径二次审批" },
      risk: "high",
      protectedPath: true,
      protectedPaths: [
        ...(change.previousPaths ?? []),
        ...(change.protectedPaths ?? []),
      ],
      change,
      sla: slaView(change),
      entry: null,
    });
  }
  return items;
}

export function pendingApprovals(items) {
  return items.filter((item) => item.status === "pending");
}

export function filterApprovals(items, { status = "全部", query = "", sla = "全部" } = {}) {
  const q = query.trim().toLowerCase();
  return items.filter((item) => {
    if (status === "待处理" && item.status !== "pending") return false;
    if (status === "已完成" && item.status !== "approved") return false;
    if (status === "已拒绝" && item.status !== "rejected") return false;
    if (sla !== "全部") return false;
    if (!q) return true;
    return `${item.id} ${item.title} ${item.actor}`.toLowerCase().includes(q);
  });
}

export function approvalKpis(items) {
  const pending = pendingApprovals(items);
  return {
    pending: pending.length,
    approved: items.filter((item) => item.status === "approved").length,
    rejected: items.filter((item) => item.status === "rejected").length,
    slaConfigured: items.some((item) => item.sla.configured),
  };
}

export function latestHandler(item, snapshot) {
  if (!item) return { status: "未知", actor: "未记录" };
  if (item.kind === "protected-path") {
    const still = snapshot?.protectedPathChange?.changeId === item.id;
    return {
      status: still ? "pending" : "approved",
      actor:
        [...(snapshot?.activity ?? [])]
          .filter((row) => {
            const message = String(row.message || "");
            const id = String(item.id);
            return (
              message === id ||
              message.includes(`变更 ${id}`) ||
              message.endsWith(` ${id}`) ||
              message.endsWith(` ${id}。`)
            );
          })
          .sort((left, right) => Date.parse(right.at || 0) - Date.parse(left.at || 0))[0]
          ?.actor || "未记录",
    };
  }
  const entry = snapshot?.tasks?.find((row) => row.task.id === item.id);
  const last = entry?.approvalFlow?.history?.at(-1);
  return {
    status: entry?.approvalFlow?.status || item.status,
    actor: last?.actor || "未记录",
    revision: entry?.revision,
  };
}
