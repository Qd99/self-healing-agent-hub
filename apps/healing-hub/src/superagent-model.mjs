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
    !(state.eventSeq === undefined || (Number.isSafeInteger(state.eventSeq) && state.eventSeq >= 0))
  )
    throw invalid("SuperAgent 持久状态无效。");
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
      !isDate(run.updatedAt)
    )
      throw invalid("Run 记录无效。");
  }
}

export function validateRunCreate(body) {
  if (!body || typeof body !== "object" || Array.isArray(body)) throw invalid("派活请求无效。");
  if (!isId(body.agentId)) throw invalid("agentId 无效。");
  if (!isText(body.task, 2000)) throw invalid("任务描述无效。");
  return { agentId: body.agentId, task: body.task.trim() };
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
