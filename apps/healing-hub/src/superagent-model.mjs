import { HealingError } from "./console-store.mjs";

/**
 * SuperAgent core objects (HUB-SUPER-001): Agent x Runtime x Run.
 * Pure model + validation; persistence and HTTP live elsewhere.
 */

export const AGENT_ROLES = Object.freeze(["coordinator", "executor", "reviewer"]);
export const AGENT_STATUSES = Object.freeze(["online", "running", "blocked", "offline"]);
export const PAIRING_STATUSES = Object.freeze(["paired", "revoked"]);
export const RUN_STATUSES = Object.freeze([
  "queued",
  "dispatched",
  "running",
  "waiting_approval",
  "blocked",
  "completed",
  "failed",
  "cancelled",
]);

/** Legal Run transitions. Terminal states have no outgoing edges. */
export const RUN_TRANSITIONS = Object.freeze({
  queued: Object.freeze(["dispatched", "cancelled"]),
  dispatched: Object.freeze(["running", "blocked", "cancelled"]),
  running: Object.freeze(["waiting_approval", "blocked", "completed", "failed", "cancelled"]),
  waiting_approval: Object.freeze(["running", "blocked", "cancelled"]),
  blocked: Object.freeze(["queued", "running", "failed", "cancelled"]),
  completed: Object.freeze([]),
  failed: Object.freeze([]),
  cancelled: Object.freeze([]),
});

export const EVENT_TYPES = Object.freeze([
  "runtime.registered",
  "runtime.revoked",
  "agent.status",
  "run.created",
  "run.status",
  "run.progress",
  "approval.requested",
  "room.created",
  "room.message",
  "model.config_updated",
  "model.key_rotated",
  "model.key_revoked",
  "budget.rejected",
  "plan.created",
  "plan.node",
  "plan.completed",
  "plan.blocked",
]);

export const KEY_STATUSES = Object.freeze(["none", "active", "revoked"]);

export const ROOM_TYPES = Object.freeze(["project", "dm", "task"]);
export const MESSAGE_TYPES = Object.freeze([
  "text",
  "dispatch",
  "progress",
  "approval",
  "system",
  "conclusion",
]);

export const invalid = (message) =>
  new HealingError(400, "INVALID_SUPERAGENT", message);

const isText = (value, max) =>
  typeof value === "string" && value.trim().length > 0 && value.length <= max;
const isOptionalText = (value, max) =>
  value === undefined || value === null || (typeof value === "string" && value.length <= max);
const isDate = (value) =>
  typeof value === "string" && Number.isFinite(Date.parse(value));
const isHash = (value) => typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
const isId = (value) =>
  typeof value === "string" && /^[a-z0-9][a-z0-9-]{7,63}$/.test(value);

export function assertRunTransition(from, to) {
  if (!RUN_STATUSES.includes(from) || !RUN_STATUSES.includes(to))
    throw invalid(`Run 状态无效：${from} -> ${to}`);
  if (!RUN_TRANSITIONS[from].includes(to))
    throw new HealingError(
      409,
      "RUN_TRANSITION_REJECTED",
      `Run 不能从 ${from} 迁移到 ${to}。`,
    );
  return to;
}

export function validateCliList(clis) {
  if (!Array.isArray(clis) || clis.length > 20) throw invalid("CLI 清单无效。");
  for (const cli of clis) {
    if (!cli || typeof cli !== "object" || Array.isArray(cli)) throw invalid("CLI 条目无效。");
    if (!isText(cli.name, 64) || !isOptionalText(cli.version, 64))
      throw invalid("CLI 名称或版本无效。");
  }
  return clis.map((cli) => ({ name: cli.name.trim(), version: cli.version ?? null }));
}

export function validateCapabilities(capabilities) {
  if (capabilities === undefined || capabilities === null) return {};
  if (typeof capabilities !== "object" || Array.isArray(capabilities))
    throw invalid("能力声明无效。");
  const out = {};
  for (const key of ["repos", "languages", "tools"]) {
    const value = capabilities[key];
    if (value === undefined) continue;
    if (!Array.isArray(value) || value.length > 50 || value.some((v) => !isText(v, 128)))
      throw invalid(`能力声明 ${key} 无效。`);
    out[key] = value.map((v) => v.trim());
  }
  return out;
}

/** Validate a runtime registration payload from a pairing daemon. */
export function validateRegistration(body) {
  if (!body || typeof body !== "object" || Array.isArray(body))
    throw invalid("注册请求无效。");
  if (!isText(body.pairingCode, 128)) throw invalid("配对码无效。");
  if (!isText(body.machineName, 128)) throw invalid("机器名无效。");
  if (!isOptionalText(body.os, 64)) throw invalid("系统信息无效。");
  if (!isOptionalText(body.daemonVersion, 64)) throw invalid("daemon 版本无效。");
  if (!isOptionalText(body.agentName, 128)) throw invalid("Agent 名字无效。");
  const role = body.role ?? "executor";
  if (!AGENT_ROLES.includes(role)) throw invalid("Agent 角色无效。");
  const concurrency = body.concurrencyLimit ?? 1;
  if (!Number.isSafeInteger(concurrency) || concurrency < 1 || concurrency > 32)
    throw invalid("并发上限无效。");
  return {
    pairingCode: body.pairingCode,
    machineName: body.machineName.trim(),
    os: body.os ?? null,
    daemonVersion: body.daemonVersion ?? null,
    agentName: body.agentName?.trim() || body.machineName.trim(),
    role,
    concurrencyLimit: concurrency,
    clis: validateCliList(body.clis ?? []),
    capabilities: validateCapabilities(body.capabilities),
  };
}

export function validateSuperagentState(state) {
  if (
    state.schemaVersion !== 1 ||
    !Number.isSafeInteger(state.revision) ||
    state.revision < 0 ||
    !Array.isArray(state.pairingCodes) ||
    state.pairingCodes.length > 100 ||
    !Array.isArray(state.runtimes) ||
    state.runtimes.length > 200 ||
    !Array.isArray(state.agents) ||
    state.agents.length > 200 ||
    !Array.isArray(state.runs) ||
    state.runs.length > 5000 ||
    !(state.events === undefined || (Array.isArray(state.events) && state.events.length <= 10000)) ||
    !(state.eventSeq === undefined || (Number.isSafeInteger(state.eventSeq) && state.eventSeq >= 0)) ||
    !(state.rooms === undefined || (Array.isArray(state.rooms) && state.rooms.length <= 500)) ||
    !(state.messages === undefined || (Array.isArray(state.messages) && state.messages.length <= 20000)) ||
    !(state.modelConfigs === undefined || (Array.isArray(state.modelConfigs) && state.modelConfigs.length <= 200)) ||
    !(state.plans === undefined || (Array.isArray(state.plans) && state.plans.length <= 500)) ||
    !(state.requests === undefined || (Array.isArray(state.requests) && state.requests.length <= 50000))
  )
    throw invalid("SuperAgent 持久状态无效。");
  const requestKeys = new Set();
  for (const request of state.requests ?? []) {
    const key = JSON.stringify([request?.actorId, request?.id]);
    if (!request || !isText(request.id, 128) || !isText(request.actorId, 160) ||
        !isText(request.command, 200) || !isHash(request.fingerprint) ||
        !request.result || typeof request.result !== "object" || Array.isArray(request.result) || requestKeys.has(key))
      throw invalid("协作请求回执无效。");
    requestKeys.add(key);
  }
  for (const code of state.pairingCodes) {
    if (
      !isId(code.id) ||
      !isHash(code.codeHash) ||
      !isDate(code.createdAt) ||
      !isDate(code.expiresAt) ||
      !(code.usedAt === null || isDate(code.usedAt)) ||
      !isOptionalText(code.label, 128)
    )
      throw invalid("配对码记录无效。");
  }
  for (const runtime of state.runtimes) {
    if (
      !isId(runtime.id) ||
      !isText(runtime.machineName, 128) ||
      !isOptionalText(runtime.os, 64) ||
      !isOptionalText(runtime.daemonVersion, 64) ||
      !PAIRING_STATUSES.includes(runtime.pairingStatus) ||
      !isHash(runtime.credentialHash) ||
      !isDate(runtime.pairedAt) ||
      !(runtime.revokedAt === null || isDate(runtime.revokedAt)) ||
      !(runtime.lastHeartbeatAt === null || isDate(runtime.lastHeartbeatAt))
    )
      throw invalid("Runtime 记录无效。");
    validateCliList(runtime.clis);
    validateCapabilities(runtime.capabilities);
  }
  for (const agent of state.agents) {
    if (
      !isId(agent.id) ||
      !isText(agent.name, 128) ||
      !AGENT_ROLES.includes(agent.role) ||
      !isId(agent.runtimeId) ||
      !AGENT_STATUSES.includes(agent.status) ||
      !Number.isSafeInteger(agent.concurrencyLimit) ||
      agent.concurrencyLimit < 1 ||
      typeof agent.costTotal !== "number" ||
      !Number.isFinite(agent.costTotal) ||
      agent.costTotal < 0 ||
      !isDate(agent.createdAt)
    )
      throw invalid("Agent 记录无效。");
  }
  for (const run of state.runs) {
    if (
      !isId(run.id) ||
      !isId(run.agentId) ||
      !isText(run.task, 2000) ||
      !RUN_STATUSES.includes(run.status) ||
      typeof run.cost !== "number" ||
      !Number.isFinite(run.cost) ||
      run.cost < 0 ||
      !isDate(run.createdAt) ||
      !isDate(run.updatedAt) ||
      !(run.roomId === undefined || run.roomId === null || isId(run.roomId)) ||
      !(run.estimatedCost === undefined || run.estimatedCost === null ||
        (typeof run.estimatedCost === "number" && Number.isFinite(run.estimatedCost) && run.estimatedCost >= 0))
    )
      throw invalid("Run 记录无效。");
  }
}

export function validateRunCreate(body) {
  if (!body || typeof body !== "object" || Array.isArray(body)) throw invalid("派活请求无效。");
  if (!isId(body.agentId)) throw invalid("agentId 无效。");
  if (!isText(body.task, 2000)) throw invalid("任务描述无效。");
  const estimatedCost = body.estimatedCost ?? null;
  if (estimatedCost !== null &&
      (typeof estimatedCost !== "number" || !Number.isFinite(estimatedCost) || estimatedCost < 0))
    throw invalid("estimatedCost 无效。");
  return { agentId: body.agentId, task: body.task.trim(), estimatedCost };
}

export function validateRunReport(body) {
  if (!body || typeof body !== "object" || Array.isArray(body)) throw invalid("进展上报无效。");
  if (body.status !== undefined && !RUN_STATUSES.includes(body.status))
    throw invalid("Run 状态无效。");
  if (!isOptionalText(body.progress, 2000)) throw invalid("进展文本无效。");
  if (body.cost !== undefined && (typeof body.cost !== "number" || !Number.isFinite(body.cost) || body.cost < 0))
    throw invalid("成本无效。");
  return { status: body.status, progress: body.progress ?? null, cost: body.cost };
}

export function publicRun(run) {
  return { ...run };
}

/** Public view: never expose credential or pairing-code hashes. */
export function publicRuntime(runtime) {
  const rest = { ...runtime };
  delete rest.credentialHash;
  return rest;
}
export function publicAgent(agent) {
  return { ...agent };
}

export function validateRoomCreate(body) {
  if (!body || typeof body !== "object" || Array.isArray(body)) throw invalid("建房间请求无效。");
  const type = body.type ?? "project";
  if (!ROOM_TYPES.includes(type)) throw invalid("房间类型无效。");
  if (!isText(body.name, 128)) throw invalid("房间名无效。");
  const memberAgentIds = body.memberAgentIds ?? [];
  if (!Array.isArray(memberAgentIds) || memberAgentIds.length > 50 || memberAgentIds.some((id) => !isId(id)))
    throw invalid("房间成员无效。");
  if (type === "dm" && memberAgentIds.length !== 1) throw invalid("私聊房间必须恰好绑定一个 Agent。");
  const optInt = (v) => v === undefined || v === null || (Number.isSafeInteger(v) && v > 0);
  if (!optInt(body.issueNumber) || !optInt(body.prNumber)) throw invalid("issue/PR 编号无效。");
  return {
    type,
    name: body.name.trim(),
    memberAgentIds: [...new Set(memberAgentIds)],
    issueNumber: body.issueNumber ?? null,
    prNumber: body.prNumber ?? null,
  };
}

/** Mentions come from an explicit array and/or @agentId / @all in text. */
export function parseMentions(text, mentions) {
  const found = new Set();
  if (mentions !== undefined) {
    if (!Array.isArray(mentions) || mentions.length > 50) throw invalid("mentions 无效。");
    for (const mention of mentions) {
      if (mention !== "all" && !isId(mention)) throw invalid("mentions 无效。");
      found.add(mention);
    }
  }
  for (const match of String(text ?? "").matchAll(/@([a-z0-9][a-z0-9-]{7,63}|all)\b/g))
    found.add(match[1]);
  return [...found];
}

export function validateMessageCreate(body) {
  if (!body || typeof body !== "object" || Array.isArray(body)) throw invalid("发消息请求无效。");
  if (!isText(body.text, 4000)) throw invalid("消息文本无效。");
  const type = body.type ?? "text";
  if (!MESSAGE_TYPES.includes(type)) throw invalid("消息类型无效。");
  return { text: body.text.trim(), type, mentions: parseMentions(body.text, body.mentions) };
}

export function publicRoom(room) {
  const result = { ...room, memberAgentIds: [...room.memberAgentIds] };
  delete result.requirementProject;
  return result;
}
export function publicMessage(message) { return { ...message, mentions: [...(message.mentions ?? [])] }; }

/** Validate a per-Agent model config write (HUB-SUPER-004). The apiKey,
 * when present, is write-only: it is encrypted by the service and never
 * echoed back. */
export function validateModelConfig(body) {
  if (!body || typeof body !== "object" || Array.isArray(body)) throw invalid("模型配置无效。");
  if (!isText(body.provider, 64)) throw invalid("provider 无效。");
  if (!isText(body.model, 128)) throw invalid("model 无效。");
  const params = body.params ?? {};
  if (typeof params !== "object" || Array.isArray(params)) throw invalid("模型参数无效。");
  const temperature = params.temperature ?? null;
  if (temperature !== null && (typeof temperature !== "number" || temperature < 0 || temperature > 2))
    throw invalid("temperature 无效。");
  const contextLimit = params.contextLimit ?? null;
  if (contextLimit !== null && (!Number.isSafeInteger(contextLimit) || contextLimit < 1))
    throw invalid("contextLimit 无效。");
  const toolPermissions = params.toolPermissions ?? [];
  if (!Array.isArray(toolPermissions) || toolPermissions.length > 50 ||
      toolPermissions.some((v) => !isText(v, 64)))
    throw invalid("toolPermissions 无效。");
  const budget = (value, label) => {
    if (value === undefined || value === null) return null;
    if (typeof value !== "number" || !Number.isFinite(value) || value < 0)
      throw invalid(`${label} 无效。`);
    return value;
  };
  if (body.apiKey !== undefined && body.apiKey !== null && !isText(body.apiKey, 512))
    throw invalid("apiKey 无效。");
  return {
    provider: body.provider.trim(),
    model: body.model.trim(),
    params: { temperature, contextLimit, toolPermissions: toolPermissions.map((v) => v.trim()) },
    budgetPerRun: budget(body.budgetPerRun, "budgetPerRun"),
    budgetDaily: budget(body.budgetDaily, "budgetDaily"),
    freeTier: body.freeTier === true,
    apiKey: body.apiKey ?? null,
  };
}

export function validateApiKey(body) {
  if (!body || typeof body !== "object" || Array.isArray(body) || !isText(body.apiKey, 512))
    throw invalid("apiKey 无效。");
  return { apiKey: body.apiKey };
}

/** Public view: masked key + fingerprint only, never ciphertext/plaintext. */
export function publicModelConfig(config) {
  if (!config) return null;
  const rest = { ...config, params: { ...config.params } };
  delete rest.keyCipher;
  return rest;
}

/** Coordinator plans (HUB-SUPER-005): goal -> subtask DAG -> Runs. */
export const PLAN_STATUSES = Object.freeze(["active", "blocked", "completed", "cancelled"]);
export const PLAN_NODE_STATUSES = Object.freeze([
  "pending", "unassigned", "dispatched", "running", "waiting_approval",
  "blocked", "completed", "failed",
]);

const isNodeKey = (v) => typeof v === "string" && /^[a-z0-9][a-z0-9-]{0,63}$/.test(v);

function validatePlanNodes(nodes) {
  if (!Array.isArray(nodes) || nodes.length < 1 || nodes.length > 50)
    throw invalid("计划子任务列表无效（1-50 个）。");
  const keys = new Set();
  const out = nodes.map((node) => {
    if (!node || typeof node !== "object" || Array.isArray(node)) throw invalid("子任务节点无效。");
    if (!isNodeKey(node.key)) throw invalid("子任务 key 无效。");
    if (keys.has(node.key)) throw invalid(`子任务 key 重复：${node.key}`);
    keys.add(node.key);
    if (!isText(node.title, 500)) throw invalid("子任务标题无效。");
    const requiredCapabilities = node.requiredCapabilities ?? [];
    if (!Array.isArray(requiredCapabilities) || requiredCapabilities.length > 20 ||
        requiredCapabilities.some((v) => !isText(v, 128)))
      throw invalid("requiredCapabilities 无效。");
    const dependsOn = node.dependsOn ?? [];
    if (!Array.isArray(dependsOn) || dependsOn.length > 50 || dependsOn.some((v) => !isNodeKey(v)))
      throw invalid("dependsOn 无效。");
    if (node.agentId !== undefined && node.agentId !== null && !isId(node.agentId))
      throw invalid("指派 agentId 无效。");
    const estimatedCost = node.estimatedCost ?? null;
    if (estimatedCost !== null &&
        (typeof estimatedCost !== "number" || !Number.isFinite(estimatedCost) || estimatedCost < 0))
      throw invalid("estimatedCost 无效。");
    return {
      key: node.key, title: node.title.trim(),
      requiredCapabilities: requiredCapabilities.map((v) => v.trim()),
      dependsOn: [...new Set(dependsOn)],
      agentId: node.agentId ?? null, estimatedCost,
      gated: node.gated === true,
    };
  });
  for (const node of out)
    for (const dep of node.dependsOn)
      if (!keys.has(dep)) throw invalid(`依赖不存在：${node.key} -> ${dep}`);
  // Cycle check (DFS with colors).
  const byKey = new Map(out.map((n) => [n.key, n]));
  const color = new Map();
  const visit = (key, path) => {
    if (color.get(key) === 2) return;
    if (color.get(key) === 1) throw invalid(`计划存在环：${[...path, key].join(" -> ")}`);
    color.set(key, 1);
    for (const dep of byKey.get(key).dependsOn) visit(dep, [...path, key]);
    color.set(key, 2);
  };
  for (const node of out) visit(node.key, []);
  return out;
}

export function validatePlanCreate(body) {
  if (!body || typeof body !== "object" || Array.isArray(body)) throw invalid("创建计划请求无效。");
  if (!isText(body.goal, 1000)) throw invalid("计划目标无效。");
  if (body.roomId !== undefined && body.roomId !== null && !isId(body.roomId))
    throw invalid("roomId 无效。");
  let nodes = body.nodes;
  if ((nodes === undefined || nodes === null) && body.template === "default") {
    // Deterministic template split; real LLM decomposition is a later slice.
    nodes = [
      { key: "analyze", title: `分析：${body.goal.trim()}`, dependsOn: [] },
      { key: "implement", title: `实现：${body.goal.trim()}`, dependsOn: ["analyze"] },
      { key: "verify", title: `验证：${body.goal.trim()}`, dependsOn: ["implement"] },
    ];
  }
  return { goal: body.goal.trim(), roomId: body.roomId ?? null, nodes: validatePlanNodes(nodes) };
}

export function validatePlanNodePatch(body) {
  if (!body || typeof body !== "object" || Array.isArray(body)) throw invalid("节点修改请求无效。");
  const action = body.action ?? (body.agentId ? "reassign" : null);
  if (!["reassign", "retry"].includes(action)) throw invalid("action 必须是 reassign 或 retry。");
  if (action === "reassign" && !isId(body.agentId)) throw invalid("改派 agentId 无效。");
  return { action, agentId: body.agentId ?? null };
}

export function publicPlan(plan) {
  return { ...plan, nodes: plan.nodes.map((n) => ({ ...n, dependsOn: [...n.dependsOn],
    requiredCapabilities: [...n.requiredCapabilities] })) };
}
