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
  settings: { page: "overview", openConfig: true },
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
  return {
    page: selected,
    taskId,
    scope:
      selected === "tasks" && scopes.has(params.get("scope"))
        ? params.get("scope")
        : "all",
    record: params.get("record")?.slice(0, 180) || undefined,
    approvalId: selected === "approvals" ? params.get("id") : null,
    openConfig: Boolean(alias?.openConfig),
    legacy: Boolean(alias) || candidate === "",
    sourceHash: candidate,
  };
}

export function museHref({
  page = "overview",
  taskId,
  scope = "all",
  record,
  approvalId,
} = {}) {
  const target = Object.hasOwn(museRegistry, page) ? page : "overview";
  const params = new URLSearchParams();
  if (target === "tasks" && taskId) params.set("task", taskId);
  if (target === "tasks" && scope !== "all" && scopes.has(scope))
    params.set("scope", scope);
  if (record) params.set("record", record);
  if (target === "approvals" && approvalId) params.set("id", approvalId);
  return `#${target}${params.size ? `?${params}` : ""}`;
}

export const isMuseLegacyHash = (hash) => {
  const candidate = hash.replace(/^#/, "").split("?", 1)[0];
  return Object.hasOwn(aliases, candidate);
};
