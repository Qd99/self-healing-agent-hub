// Pure helpers for the SuperAgent collaboration views (HUB-SUPER-006).
export const COLLAB_VIEWS = Object.freeze(["rooms", "agents", "dm"]);
export const isCollabView = (view) => COLLAB_VIEWS.includes(view);

export const agentStatusLabel = (status) =>
  ({ online: "在线", running: "运行中", blocked: "阻塞", offline: "离线" })[
    status
  ] ||
  status ||
  "未知";
export const runStatusLabel = (status) =>
  ({
    queued: "排队中",
    dispatched: "已派发",
    running: "运行中",
    waiting_approval: "待审批",
    blocked: "阻塞",
    completed: "已完成",
    failed: "失败",
    cancelled: "已取消",
  })[status] ||
  status ||
  "未知";
export const messageTypeLabel = (type) =>
  ({
    text: "",
    dispatch: "派活",
    progress: "进展",
    approval: "待审批",
    system: "系统",
    conclusion: "汇总",
  })[type] ?? type;

/** Toggle an agent id in the mentions list (immutable). */
export function toggleMention(mentions, agentId) {
  const list = Array.isArray(mentions) ? mentions : [];
  return list.includes(agentId)
    ? list.filter((id) => id !== agentId)
    : [...list, agentId];
}

/** Merge incoming messages by id, keep seq order, drop duplicates. */
export function mergeMessages(existing, incoming) {
  const byId = new Map();
  for (const message of [...(existing || []), ...(incoming || [])])
    if (message && message.id) byId.set(message.id, message);
  return [...byId.values()].sort((a, b) => (a.seq ?? 0) - (b.seq ?? 0));
}

/** Seconds left for a pairing code; 0 when expired or missing. */
export function pairingSecondsLeft(expiresAt, now = Date.now()) {
  const left = Math.floor((Date.parse(expiresAt) - now) / 1000);
  return Number.isFinite(left) && left > 0 ? left : 0;
}
export const formatCountdown = (seconds) =>
  `${String(Math.floor(seconds / 60)).padStart(2, "0")}:${String(seconds % 60).padStart(2, "0")}`;

export const pairingCommand = (code, origin = "") =>
  `heal-agent pair --hub ${origin || "<Hub 地址>"} --code ${code}`;

export function isDmMember(room, id) {
  return (
    Array.isArray(room.memberAgentIds) &&
    room.memberAgentIds.length === 1 &&
    room.memberAgentIds[0] === id
  );
}

export function mentionableAgents(c, room) {
  return c.agents.filter(
    (agent) =>
      agent.status !== "offline" &&
      (room.type !== "dm" || isDmMember(room, agent.id)),
  );
}

export function agentRuns(c, id) {
  return c.runs
    .filter((run) => run.agentId === id)
    .sort(
      (a, b) => (Date.parse(b.updatedAt) || 0) - (Date.parse(a.updatedAt) || 0),
    );
}

export function modelConfigDraft(config) {
  return {
    provider: config?.provider ?? "",
    model: config?.model ?? "",
    budgetPerRun: config?.budgetPerRun ?? "",
    budgetDaily: config?.budgetDaily ?? "",
    temperature: config?.params?.temperature ?? "",
    contextLimit: config?.params?.contextLimit ?? "",
    toolPermissions: (config?.params?.toolPermissions ?? []).join(", "),
    freeTier: config?.freeTier === true,
  };
}

export function modelConfigBody(data) {
  const text = (name) => data.get(name)?.toString().trim() || "";
  const num = (name) => (text(name) ? Number(text(name)) : null);
  const body = {
    provider: text("provider"),
    model: text("model"),
    budgetPerRun: num("budgetPerRun"),
    budgetDaily: num("budgetDaily"),
    params: {
      temperature: num("temperature"),
      contextLimit: num("contextLimit"),
      toolPermissions: text("toolPermissions")
        .split(/[,，\n]/)
        .map((v) => v.trim())
        .filter(Boolean),
    },
    freeTier: data.get("freeTier") === "on",
  };
  if (
    !body.provider ||
    body.provider.length > 64 ||
    !body.model ||
    body.model.length > 128
  )
    throw Error("请填写有效的 Provider 和模型");
  if (
    [body.budgetPerRun, body.budgetDaily].some(
      (v) => v !== null && (!Number.isFinite(v) || v < 0),
    )
  )
    throw Error("预算必须为非负有限数字；留空表示不设上限");
  const { temperature, contextLimit, toolPermissions } = body.params;
  if (
    temperature !== null &&
    (!Number.isFinite(temperature) || temperature < 0 || temperature > 2)
  )
    throw Error("Temperature 必须在 0–2 之间");
  if (
    contextLimit !== null &&
    (!Number.isSafeInteger(contextLimit) || contextLimit < 1)
  )
    throw Error("上下文上限必须为正整数");
  if (toolPermissions.length > 50 || toolPermissions.some((v) => v.length > 64))
    throw Error("工具权限最多 50 项，每项最多 64 字");
  if (text("apiKey")) body.apiKey = text("apiKey");
  return body;
}

export const planStatusLabel = (value) =>
  ({
    active: "进行中",
    blocked: "阻塞",
    completed: "已完成",
    cancelled: "已取消",
  })[value] || value;
export const planNodeStatusLabel = (value) =>
  ({
    pending: "等待依赖",
    unassigned: "待指派",
    ...Object.fromEntries(
      [
        "dispatched",
        "running",
        "waiting_approval",
        "blocked",
        "completed",
        "failed",
      ].map((key) => [key, runStatusLabel(key)]),
    ),
  })[value] || value;

export function planNodeEditable(c, node) {
  if (node.gated || node.status === "completed") return false;
  if (!node.runId) return true;
  return c.runs.some(
    (run) =>
      run.id === node.runId && ["failed", "cancelled"].includes(run.status),
  );
}

export const initialPlanNode = (index) => ({
  key: "task" + index,
  title: "",
  dependsOn: "",
  requiredCapabilities: "",
  agentId: "",
  estimatedCost: "",
  gated: false,
});
export const initialPlanDraft = () => ({
  goal: "",
  mode: "default",
  nodes: [initialPlanNode(1)],
});

export function validPlan(plan) {
  return (
    plan &&
    typeof plan.id === "string" &&
    typeof plan.roomId === "string" &&
    typeof plan.goal === "string" &&
    Array.isArray(plan.nodes) &&
    plan.nodes.every(
      (node) =>
        node &&
        typeof node.key === "string" &&
        typeof node.title === "string" &&
        Array.isArray(node.dependsOn),
    )
  );
}

export function planCreateBody(data, roomId, nodeCount) {
  const text = (name) => data.get(name)?.toString().trim() || "";
  const goal = text("goal");
  if (!goal || goal.length > 1000) throw Error("计划目标需为 1–1000 字");
  if (text("mode") === "default") return { roomId, goal, template: "default" };
  if (text("mode") !== "custom" || nodeCount < 1 || nodeCount > 50)
    throw Error("计划需有 1–50 个节点");
  const nodes = Array.from({ length: nodeCount }, (_, index) => {
    const field = (name) => text("node-" + index + "-" + name);
    const list = (name) =>
      field(name)
        .split(/[,，\n]/)
        .map((v) => v.trim())
        .filter(Boolean);
    const node = {
      key: field("key"),
      title: field("title"),
      dependsOn: list("dependsOn"),
      requiredCapabilities: list("requiredCapabilities"),
      estimatedCost: field("estimatedCost")
        ? Number(field("estimatedCost"))
        : null,
      gated: data.get("node-" + index + "-gated") === "on",
    };
    if (field("agentId")) node.agentId = field("agentId");
    if (
      !/^[a-z0-9][a-z0-9-]{0,63}$/.test(node.key) ||
      !node.title ||
      node.title.length > 500
    )
      throw Error("节点需有有效标识（小写字母、数字、连字符）和 1–500 字任务");
    if (
      node.estimatedCost !== null &&
      (!Number.isFinite(node.estimatedCost) || node.estimatedCost < 0)
    )
      throw Error("节点预估成本必须为非负数字");
    return node;
  });
  // Cycles, unknown dependencies and capability schemas remain validated by the plan API.
  return { roomId, goal, nodes };
}

const noSnapshot = (snapshot) => !snapshot;

export function initialCollabState(snapshot) {
  const { id, repo } = snapshot?.project || {};
  const session = snapshot?.csrfToken;
  return {
    matchesSnapshot: snapshot
      ? (next) =>
          id === next?.project?.id &&
          repo === next?.project?.repo &&
          session === next?.csrfToken
      : noSnapshot,
    loaded: false,
    loading: false,
    error: "",
    stream: "off",
    lastSeq: 0,
    rooms: [],
    agents: [],
    runs: [],
    messagesByRoom: {},
    selectedRoom: "",
    selectedDm: "",
    selectedAgent: "",
    drafts: new Map(),
    mentionsByRoom: new Map(),
    errorsByRoom: new Map(),
    openProgress: new Set(),
    roomsLoaded: false,
    pairing: null,
    pairingAgents: [],
    pairingCopied: false,
    configAgent: "",
    config: null,
    usage: null,
    busy: "",
    configLoaded: false,
    configLoading: false,
    configError: "",
    usageError: "",
    configDraft: null,
    agentQuery: "",
    agentFilter: "all",
    inspectorTab: "detail",
    selectedRun: "",
    roomCreateOpen: false,
    roomDraft: { type: "project", name: "", issueNumber: "", prNumber: "" },
    runDrafts: new Map(),
    dispatchOpen: new Set(),
    actionError: "",
    plansOpen: false,
    plans: [],
    plansLoaded: false,
    plansLoading: false,
    plansError: "",
    selectedPlan: "",
    plan: null,
    planLoading: false,
    planError: "",
    planProgress: null,
    planCreateRoom: "",
    planDrafts: new Map(),
    planAssignments: new Map(),
  };
}
