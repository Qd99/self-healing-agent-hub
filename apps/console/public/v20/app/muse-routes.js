/** Muse 17-route registry. Legacy hashes resolve without dropping bookmarks. */
const page = (title, icon, group) => Object.freeze({ title, icon, group });
export const museRegistry = Object.freeze({
  overview: page("概览", "LayoutDashboard", "工作区"),
  tasks: page("任务", "ListChecks", "工作区"),
  requirements: page("需求", "FileText", "工作区"),
  approvals: page("审批", "ShieldCheck", "工作区"),
  chat: page("群聊", "MessageSquare", "协作"),
  agents: page("Agents", "Bot", "协作"),
  dm: page("私聊", "MessageSquare", "协作"),
  trace: page("链路追踪", "GitBranch", "研发"),
  tests: page("测试", "FlaskConical", "研发"),
  delivery: page("交付", "PackageCheck", "研发"),
  jenkins: page("Jenkins", "Terminal", "研发"),
  metrics: page("指标", "Activity", "运维"),
  healing: page("自愈", "ShieldCheck", "运维"),
  engine: page("引擎", "Cpu", "运维"),
  activity: page("活动", "History", "运维"),
  knowledge: page("知识库", "FileText", "其他"),
  radar: page("技术雷达", "ScanSearch", "其他"),
});
export const museGroups = Object.freeze([
  "工作区",
  "协作",
  "研发",
  "运维",
  "其他",
]);
const aliases = Object.freeze({
  settings: { page: "metrics", openConfig: true, openMonitor: true },
  rules: { page: "engine" },
  safety: { page: "engine" },
  monitor: { page: "metrics" },
  monitoring: { page: "metrics" },
  audit: { page: "activity" },
  workers: { page: "agents" },
  engines: { page: "agents" },
});
const scopes = new Set(["all", "running", "attention", "queued", "ended"]);

export function parseMuseRoute(hash = "") {
  const raw = hash.replace(/^#/, "");
  const [candidate, search = ""] = raw.split("?", 2);
  const params = new URLSearchParams(search);
  const alias = Object.hasOwn(aliases, candidate) ? aliases[candidate] : null;
  const target = alias?.page ?? candidate;
  const selected = Object.hasOwn(museRegistry, target) ? target : "overview";
  const taskId =
    selected === "tasks" && params.get("task") ? params.get("task") : null;
  const view = params.get("view");
  return {
    page: selected,
    taskId,
    scope:
      selected === "tasks" && scopes.has(params.get("scope"))
        ? params.get("scope")
        : "all",
    source:
      selected === "tasks" && params.get("source")
        ? params.get("source").slice(0, 180)
        : "all",
    view:
      selected === "tasks" && ["list", "board", "gantt", "project"].includes(view)
        ? view
        : "list",
    pageNo: Math.max(1, Number(params.get("page")) || 1),
    days: [1, 7, 30].includes(Number(params.get("days")))
      ? Number(params.get("days"))
      : 7,
    roomId:
      (selected === "chat" || selected === "dm") && params.get("room")
        ? params.get("room")
        : null,
    day:
      selected === "tasks" && /^\d{4}-\d{2}-\d{2}$/.test(params.get("day") || "")
        ? params.get("day")
        : null,
    record: params.get("record")?.slice(0, 180) || undefined,
    governancePage:
      selected === "tests" && params.get("record") === "unattended"
        ? Math.max(1, Number(params.get("page")) || 1)
        : undefined,
    batchId:
      selected === "tests" && params.get("record") === "unattended"
        ? params.get("batchId") || undefined
        : undefined,
    revision:
      selected === "tests" && params.get("record") === "unattended" && params.get("revision")
        ? Number(params.get("revision"))
        : undefined,
    approvalId: selected === "approvals" ? params.get("id") : null,
    openConfig: Boolean(alias?.openConfig),
    openMonitor: Boolean(alias?.openMonitor),
    legacy: Boolean(alias) || candidate === "",
    sourceHash: candidate,
  };
}

export function museHref({
  page = "overview",
  taskId,
  scope = "all",
  source = "all",
  record,
  approvalId,
  view,
  pageNo,
  days,
  roomId,
  day,
  governancePage,
  batchId,
  revision,
} = {}) {
  const target = Object.hasOwn(museRegistry, page) ? page : "overview";
  const params = new URLSearchParams();
  if (target === "tasks" && taskId) params.set("task", taskId);
  if (target === "tasks" && scope !== "all" && scopes.has(scope))
    params.set("scope", scope);
  if (target === "tasks" && source && source !== "all")
    params.set("source", source);
  if (target === "tasks" && view && view !== "list") params.set("view", view);
  if (target === "tasks" && pageNo > 1) params.set("page", String(pageNo));
  if (target === "overview" && days && days !== 7) params.set("days", String(days));
  if ((target === "chat" || target === "dm") && roomId) params.set("room", roomId);
  if (target === "tasks" && day) params.set("day", day);
  if (record) params.set("record", record);
  if (target === "tests" && record === "unattended") {
    if (governancePage && governancePage !== 1) params.set("page", String(governancePage));
    if (batchId) params.set("batchId", batchId);
    if (revision) params.set("revision", String(revision));
  }
  if (target === "approvals" && approvalId) params.set("id", approvalId);
  return `#${target}${params.size ? `?${params}` : ""}`;
}

export const isMuseLegacyHash = (hash) => {
  const candidate = hash.replace(/^#/, "").split("?", 1)[0];
  return Object.hasOwn(aliases, candidate);
};
