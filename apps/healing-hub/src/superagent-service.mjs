import { createCipheriv, createDecipheriv, createHash, hkdfSync, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { join } from "node:path";
import { createConsoleStore, HealingError } from "./console-store.mjs";
import { idempotent } from "./console-requests.mjs";
import {
  assertRunTransition,
  invalid,
  publicAgent,
  publicMessage,
  publicModelConfig,
  validateApiKey,
  validateModelConfig,
  publicRoom,
  publicRun,
  publicRuntime,
  validateMessageCreate,
  validatePlanCreate,
  validatePlanNodePatch,
  publicPlan,
  validateRoomCreate,
  validateRegistration,
  validateRunCreate,
  validateRunReport,
  validateSuperagentState,
} from "./superagent-model.mjs";

export const PAIRING_CODE_TTL_MS = 15 * 60 * 1000;

const hash = (value) => createHash("sha256").update(value).digest("hex");
const secret = () => randomBytes(32).toString("hex");
const matchesHash = (value, expectedHash) =>
  typeof value === "string" &&
  value.length > 0 &&
  timingSafeEqual(Buffer.from(hash(value), "hex"), Buffer.from(expectedHash, "hex"));
const iso = (ms) => new Date(ms).toISOString();

/**
 * Pairing + registry for SuperAgent runtimes (HUB-SUPER-001).
 * Pairing codes and node credentials are stored only as SHA-256 hashes;
 * plaintext is returned exactly once to the caller that created it.
 * WebSocket transport and the daemon client are a later slice; node
 * credential verification here is the hook they will use.
 */
export function createSuperagentService({
  dataDir,
  clock = Date.now,
  sharedState = false,
  masterKey = "",
} = {}) {
  // Model API keys are encrypted at rest with AES-256-GCM. The master key
  // comes from the server environment (SUPERAGENT_MASTER_KEY[_FILE], read
  // via secrets.mjs by the entrypoint); without it, storing a key fails
  // closed instead of degrading to plaintext.
  const encryptionKey = masterKey
    ? Buffer.from(hkdfSync("sha256", masterKey, "heal-superagent", "model-key-v1", 32))
    : null;
  function encryptApiKey(plaintext) {
    if (!encryptionKey)
      throw new HealingError(503, "MASTER_KEY_MISSING",
        "服务端未配置 SUPERAGENT_MASTER_KEY，拒绝存储模型 Key。");
    const iv = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", encryptionKey, iv);
    const ciphertext = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
    return {
      iv: iv.toString("base64"),
      tag: cipher.getAuthTag().toString("base64"),
      ciphertext: ciphertext.toString("base64"),
    };
  }
  function decryptApiKey(record) {
    if (!encryptionKey)
      throw new HealingError(503, "MASTER_KEY_MISSING",
        "服务端未配置 SUPERAGENT_MASTER_KEY，无法解密模型 Key。");
    const decipher = createDecipheriv("aes-256-gcm", encryptionKey, Buffer.from(record.iv, "base64"));
    decipher.setAuthTag(Buffer.from(record.tag, "base64"));
    return Buffer.concat([
      decipher.update(Buffer.from(record.ciphertext, "base64")),
      decipher.final(),
    ]).toString("utf8");
  }
  const keyFingerprint = (plaintext) => hash(plaintext).slice(0, 12);
  const keyMasked = (plaintext) => `••••${plaintext.slice(-4)}`;
  const store = createConsoleStore({
    dataDir: join(dataDir, "superagent"),
    sharedState,
    maxBytes: 8 * 1024 * 1024,
    initialState: {
      schemaVersion: 1,
      revision: 0,
      pairingCodes: [],
      runtimes: [],
      agents: [],
      runs: [],
      events: [],
      eventSeq: 0,
      rooms: [],
      messages: [],
      modelConfigs: [],
      plans: [],
    },
    validate: validateSuperagentState,
  });

  const listeners = new Set();
  const subscribe = (listener) => {
    listeners.add(listener);
    return () => listeners.delete(listener);
  };
  // Append an event inside a transaction; seq is monotonic and persisted,
  // so the event log is the source of truth and SSE is only a wakeup.
  function appendEvent(state, type, payload) {
    state.events ??= [];
    state.eventSeq = (state.eventSeq ?? 0) + 1;
    const event = { seq: state.eventSeq, type, at: iso(clock()), ...payload };
    state.events.push(event);
    if (state.events.length > 10000) state.events = state.events.slice(-10000);
    return event;
  }
  async function transactWithEvents(fn) {
    const appended = [];
    const result = await store.transact((state) => {
      const before = state.eventSeq ?? 0;
      const out = fn(state, (type, payload) => {
        const event = appendEvent(state, type, payload);
        appended.push(event);
        return event;
      });
      if ((state.eventSeq ?? 0) === before) appended.length = 0;
      return out;
    });
    for (const event of appended)
      for (const listener of listeners) {
        try { listener(event); } catch { /* a broken subscriber must not break writes */ }
      }
    return result;
  }
  async function createCommand(command, body, actor, operation) {
    const result = await transactWithEvents((state, emit) => {
      state.requests ??= [];
      return idempotent(state, command, body, { id: actor ?? "local" },
        () => ({ changed: true, value: operation(state, emit) }));
    });
    return result.value;
  }


  // Rooms/messages (HUB-SUPER-003). A message and its room.message event
  // are written in the same transaction and share one seq, so SSE replay
  // and message since-pull can never disagree.
  function ensureRooms(state) { state.rooms ??= []; state.messages ??= []; }
  function ensureDefaultRoom(state, emit) {
    ensureRooms(state);
    let room = state.rooms.find((r) => r.type === "project" && r.isDefault);
    if (!room) {
      room = { id: randomUUID(), type: "project", name: "项目群聊", isDefault: true,
        memberAgentIds: [], issueNumber: null, prNumber: null, createdAt: iso(clock()) };
      state.rooms.push(room);
      emit("room.created", { roomId: room.id, roomType: room.type, name: room.name });
    }
    return room;
  }
  function appendMessage(state, emit, { roomId, type, sender, text, mentions = [], runId = null }) {
    ensureRooms(state);
    const message = { id: randomUUID(), roomId, type, sender, text, mentions, runId,
      seq: 0, createdAt: iso(clock()) };
    const event = emit("room.message", { roomId, messageId: message.id, messageType: type, sender, runId });
    message.seq = event.seq;
    state.messages.push(message);
    if (state.messages.length > 20000) state.messages = state.messages.slice(-20000);
    return message;
  }
  function ensureModelConfigs(state) { state.modelConfigs ??= []; }
  function modelConfigOf(state, agentId) {
    ensureModelConfigs(state);
    return state.modelConfigs.find((c) => c.agentId === agentId) ?? null;
  }
  function dailySpend(state, agentId) {
    const today = iso(clock()).slice(0, 10);
    return state.runs
      .filter((r) => r.agentId === agentId && r.createdAt.slice(0, 10) === today)
      .reduce((sum, r) => sum + r.cost, 0);
  }
  /** Budget / revoked-key gate shared by direct dispatch and @mentions. */
  function assertDispatchAllowed(state, agent, estimatedCost) {
    const config = modelConfigOf(state, agent.id);
    if (config?.keyStatus === "revoked")
      throw new HealingError(409, "MODEL_KEY_REVOKED", `${agent.name} 的模型 Key 已撤销，停派活。`);
    if (!config) return null;
    const estimate = estimatedCost ?? 0;
    if (config.budgetPerRun !== null && estimate > config.budgetPerRun)
      throw new HealingError(409, "BUDGET_EXCEEDED",
        `预估成本 ${estimate} 超过单 Run 预算 ${config.budgetPerRun}，拒绝派活。`);
    if (config.budgetDaily !== null && dailySpend(state, agent.id) + estimate > config.budgetDaily)
      throw new HealingError(409, "BUDGET_EXCEEDED",
        `今日已用 ${dailySpend(state, agent.id)}，加上预估 ${estimate} 超过每日预算 ${config.budgetDaily}，拒绝派活。`);
    return config;
  }
  function roomForDispatch(state, roomId, agentId) {
    const room = state.rooms?.find((r) => r.id === roomId);
    if (!room) throw new HealingError(404, "ROOM_NOT_FOUND", "房间不存在。");
    if (room.type === "dm" && !room.memberAgentIds.includes(agentId))
      throw new HealingError(403, "ROOM_MEMBER_REQUIRED", "只能向私聊绑定的 Agent 派活。");
    return room;
  }
  function createRunInState(state, emit, { agentId, task, roomId = null, actor = null, estimatedCost = null, planId = null, nodeKey = null }) {
    if (roomId !== null) roomForDispatch(state, roomId, agentId);
    const agent = state.agents.find((c) => c.id === agentId);
    if (!agent) throw new HealingError(404, "AGENT_NOT_FOUND", "Agent 不存在。");
    if (agent.status === "offline") throw new HealingError(409, "AGENT_OFFLINE", "Agent 离线，不能派活。");
    const config = assertDispatchAllowed(state, agent, estimatedCost);
    const now = clock();
    const run = { id: randomUUID(), agentId, task, roomId, status: "queued", cost: 0,
      estimatedCost, provider: config?.provider ?? null, model: config?.model ?? null,
      progress: null, planId, nodeKey, createdBy: actor, createdAt: iso(now), updatedAt: iso(now) };
    state.runs.push(run);
    emit("run.created", { runId: run.id, agentId, task, roomId });
    return run;
  }
  function broadcastRun(state, emit, run, type, text) {
    if (!run.roomId) return;
    appendMessage(state, emit, { roomId: run.roomId, type, sender: "system", text, runId: run.id });
  }


  // Coordinator plans (HUB-SUPER-005). Assignment is scored and explained;
  // gated nodes (merge/promote/deploy) never auto-run, they only request
  // approval in the room. The coordinator never widens any permission.
  function ensurePlans(state) { state.plans ??= []; }
  function agentCapabilities(state, agent) {
    const runtime = state.runtimes.find((r) => r.id === agent.runtimeId);
    const caps = new Set();
    for (const list of Object.values(runtime?.capabilities ?? {}))
      for (const v of list) caps.add(v.toLowerCase());
    for (const cli of runtime?.clis ?? []) caps.add(cli.name.toLowerCase());
    return caps;
  }
  function scoreAgent(state, agent, node) {
    if (agent.status === "offline") return null;
    const config = modelConfigOf(state, agent.id);
    if (config?.keyStatus === "revoked") return null;
    const estimate = node.estimatedCost ?? 0;
    if (config?.budgetPerRun !== null && config?.budgetPerRun !== undefined && estimate > config.budgetPerRun)
      return null;
    if (config?.budgetDaily !== null && config?.budgetDaily !== undefined &&
        dailySpend(state, agent.id) + estimate > config.budgetDaily)
      return null;
    const caps = agentCapabilities(state, agent);
    const required = node.requiredCapabilities.map((v) => v.toLowerCase());
    const matched = required.filter((v) => caps.has(v));
    if (required.length > 0 && matched.length < required.length) return null;
    const capabilityScore = required.length ? 50 : 25;
    const statusScore = agent.status === "online" ? 20 : agent.status === "running" ? 10 : 0;
    let budgetScore = 10;
    if (config?.budgetDaily) {
      const remaining = Math.max(0, config.budgetDaily - dailySpend(state, agent.id));
      budgetScore = Math.round(20 * Math.min(1, remaining / config.budgetDaily));
    }
    const load = state.runs.filter((r) => r.agentId === agent.id &&
      ["queued", "dispatched", "running", "waiting_approval"].includes(r.status)).length;
    const loadScore = Math.max(0, 10 - load * 5);
    const score = capabilityScore + statusScore + budgetScore + loadScore;
    const reason = `能力匹配 ${matched.length}/${required.length}、状态 ${agent.status}、预算余量分 ${budgetScore}、负载 ${load}，总分 ${score}`;
    return { agent, score, reason };
  }
  function assignNode(state, node, room) {
    if (node.agentId) {
      const agent = state.agents.find((a) => a.id === node.agentId);
      if (!agent || agent.status === "offline")
        return { ok: false, reason: "指定 Agent 不在线" };
      const scored = scoreAgent(state, agent, { ...node, requiredCapabilities: [] });
      if (!scored) return { ok: false, reason: "指定 Agent 预算不足或 Key 已撤销" };
      return { ok: true, agent, reason: `人工指定；${scored.reason}` };
    }
    const ranked = state.agents
      .filter((agent) => room.type !== "dm" || room.memberAgentIds.includes(agent.id))
      .map((agent) => scoreAgent(state, agent, node))
      .filter(Boolean)
      .sort((a, b) => b.score - a.score);
    if (!ranked.length)
      return { ok: false, reason: "无可用 Agent（能力不匹配/离线/预算不足/Key 撤销）" };
    return { ok: true, agent: ranked[0].agent, reason: ranked[0].reason };
  }
  function planSummaryText(state, plan) {
    const lines = plan.nodes.map((node) => {
      const run = state.runs.find((r) => r.id === node.runId);
      const agent = state.agents.find((a) => a.id === node.agentId);
      return `- ${node.title}：${node.status}${agent ? `（${agent.name}）` : ""}` +
        `${run ? ` 成本 ${run.cost}` : ""}${node.result ? ` ${node.result}` : ""}`;
    });
    return `计划「${plan.goal}」${plan.status === "completed" ? "已完成" : "阻塞"}：\n${lines.join("\n")}`;
  }
  function settlePlan(state, emit, plan) {
    const allDone = plan.nodes.every((n) => n.status === "completed");
    const anyBlocked = plan.nodes.some((n) => ["blocked", "failed", "unassigned", "waiting_approval"].includes(n.status));
    const anyActive = plan.nodes.some((n) => ["dispatched", "running"].includes(n.status));
    const next = allDone ? "completed" : anyBlocked && !anyActive ? "blocked" : "active";
    if (next !== plan.status) {
      plan.status = next;
      plan.updatedAt = iso(clock());
      if (next === "completed" || next === "blocked") {
        emit(next === "completed" ? "plan.completed" : "plan.blocked", { planId: plan.id, goal: plan.goal });
        appendMessage(state, emit, { roomId: plan.roomId, type: "conclusion", sender: "system",
          text: planSummaryText(state, plan) });
      }
    }
  }
  function advancePlan(state, emit, plan) {
    const room = state.rooms.find((r) => r.id === plan.roomId);
    if (!room) throw new HealingError(404, "ROOM_NOT_FOUND", "房间不存在。");
    let progressed = true;
    while (progressed) {
      progressed = false;
      for (const node of plan.nodes) {
        if (!["pending", "unassigned"].includes(node.status)) continue;
        const depsDone = node.dependsOn.every((key) =>
          plan.nodes.find((n) => n.key === key)?.status === "completed");
        if (!depsDone) continue;
        if (node.gated) {
          node.status = "waiting_approval";
          node.decisionReason = "门禁节点（合并/晋级/部署）不自动执行，等待总控审批";
          emit("approval.requested", { planId: plan.id, nodeKey: node.key });
          appendMessage(state, emit, { roomId: plan.roomId, type: "approval", sender: "system",
            text: `审批请求：计划「${plan.goal}」节点「${node.title}」需总控确认后人工执行` });
          progressed = true;
          continue;
        }
        const assigned = assignNode(state, node, room);
        if (!assigned.ok) {
          if (node.status !== "unassigned" || node.decisionReason !== assigned.reason) {
            node.status = "unassigned";
            node.decisionReason = assigned.reason;
            emit("plan.node", { planId: plan.id, nodeKey: node.key, status: node.status, reason: assigned.reason });
            appendMessage(state, emit, { roomId: plan.roomId, type: "system", sender: "system",
              text: `子任务「${node.title}」暂未指派：${assigned.reason}` });
          }
          continue;
        }
        node.agentId = assigned.agent.id;
        node.decisionReason = assigned.reason;
        try {
          const run = createRunInState(state, emit, { agentId: assigned.agent.id, task: node.title,
            roomId: plan.roomId, actor: "coordinator", estimatedCost: node.estimatedCost,
            planId: plan.id, nodeKey: node.key });
          node.runId = run.id;
          node.status = "dispatched";
          emit("plan.node", { planId: plan.id, nodeKey: node.key, status: node.status,
            agentId: assigned.agent.id, runId: run.id, reason: assigned.reason });
          appendMessage(state, emit, { roomId: plan.roomId, type: "dispatch", sender: "system",
            text: `协调者派活：${node.title} -> ${assigned.agent.name}（${assigned.reason}）`, runId: run.id });
          progressed = true;
        } catch (error) {
          node.status = "unassigned";
          node.decisionReason = error.message;
          emit("plan.node", { planId: plan.id, nodeKey: node.key, status: node.status, reason: error.message });
        }
      }
    }
    settlePlan(state, emit, plan);
  }
  function syncPlanFromRun(state, emit, run) {
    if (!run.planId) return;
    ensurePlans(state);
    const plan = state.plans.find((p) => p.id === run.planId);
    const node = plan?.nodes.find((n) => n.key === run.nodeKey);
    if (!plan || !node || node.runId !== run.id) return;
    const map = { running: "running", waiting_approval: "waiting_approval", blocked: "blocked",
      completed: "completed", failed: "failed", cancelled: "blocked" };
    if (map[run.status]) {
      node.status = map[run.status];
      if (run.progress) node.result = run.progress;
      node.updatedAt = iso(clock());
      emit("plan.node", { planId: plan.id, nodeKey: node.key, status: node.status, runId: run.id });
    }
    if (run.status === "completed") advancePlan(state, emit, plan);
    else settlePlan(state, emit, plan);
  }

  async function createPlan(body, actor) {
    const input = validatePlanCreate(body);
    return createCommand("superagent.plan.create", body, actor, (state, emit) => {
      ensurePlans(state); ensureRooms(state);
      for (const node of input.nodes)
        if (node.agentId && !state.agents.some((a) => a.id === node.agentId))
          throw new HealingError(404, "AGENT_NOT_FOUND", "指派 Agent 不存在。");
      const room = input.roomId
        ? state.rooms.find((r) => r.id === input.roomId)
        : ensureDefaultRoom(state, emit);
      if (!room) throw new HealingError(404, "ROOM_NOT_FOUND", "房间不存在。");
      for (const node of input.nodes)
        if (node.agentId) roomForDispatch(state, room.id, node.agentId);
      const now = iso(clock());
      const plan = { id: randomUUID(), goal: input.goal, roomId: room.id, status: "active",
        createdBy: actor ?? null, createdAt: now, updatedAt: now,
        nodes: input.nodes.map((node) => ({ ...node, status: "pending", runId: null,
          decisionReason: null, result: null, updatedAt: now })) };
      state.plans.push(plan);
      emit("plan.created", { planId: plan.id, goal: plan.goal, nodeCount: plan.nodes.length });
      appendMessage(state, emit, { roomId: room.id, type: "dispatch", sender: "system",
        text: `协调者创建计划「${plan.goal}」，共 ${plan.nodes.length} 个子任务` });
      advancePlan(state, emit, plan);
      return { plan: publicPlan(plan) };
    });
  }
  async function listPlans() {
    const state = await store.read();
    return { plans: (state.plans ?? []).map(publicPlan) };
  }
  async function getPlan(planId) {
    const state = await store.read();
    const plan = (state.plans ?? []).find((p) => p.id === planId);
    if (!plan) throw new HealingError(404, "PLAN_NOT_FOUND", "计划不存在。");
    const done = plan.nodes.filter((n) => n.status === "completed").length;
    return { plan: publicPlan(plan), progress: { done, total: plan.nodes.length } };
  }
  async function patchPlanNode(planId, nodeKey, body, actor) {
    const input = validatePlanNodePatch(body);
    let plan;
    await transactWithEvents((state, emit) => {
      ensurePlans(state);
      plan = state.plans.find((p) => p.id === planId);
      if (!plan) throw new HealingError(404, "PLAN_NOT_FOUND", "计划不存在。");
      const node = plan.nodes.find((n) => n.key === nodeKey);
      if (!node) throw new HealingError(404, "PLAN_NODE_NOT_FOUND", "计划节点不存在。");
      if (node.status === "completed")
        throw new HealingError(409, "PLAN_NODE_DONE", "已完成节点不能改派或重试。");
      const currentRun = node.runId && state.runs.find((run) => run.id === node.runId);
      if (node.runId && (!currentRun || !["failed", "cancelled"].includes(currentRun.status)))
        throw new HealingError(409, "PLAN_NODE_ACTIVE", "当前任务仍可执行，不能重复派活。");
      if (input.action === "reassign") {
        roomForDispatch(state, plan.roomId, input.agentId);
        if (!state.agents.some((a) => a.id === input.agentId))
          throw new HealingError(404, "AGENT_NOT_FOUND", "改派 Agent 不存在。");
        node.agentId = input.agentId;
      }
      node.status = "pending";
      node.runId = null;
      node.result = null;
      node.decisionReason = `${input.action === "retry" ? "人工重试" : "人工改派"}（${actor ?? "user"}）`;
      node.updatedAt = iso(clock());
      plan.status = "active";
      emit("plan.node", { planId: plan.id, nodeKey, status: node.status, action: input.action });
      advancePlan(state, emit, plan);
      return { changed: true };
    });
    return { plan: publicPlan(plan) };
  }

  async function createPairingCode({ label = null } = {}, actor) {
    if (label !== null && (typeof label !== "string" || label.length > 128))
      throw invalid("配对标签无效。");
    const code = secret();
    const now = clock();
    const record = {
      id: randomUUID(),
      codeHash: hash(code),
      label,
      createdBy: actor ?? null,
      createdAt: iso(now),
      expiresAt: iso(now + PAIRING_CODE_TTL_MS),
      usedAt: null,
    };
    await store.transact((state) => {
      state.pairingCodes = state.pairingCodes.filter(
        (entry) => entry.usedAt === null && Date.parse(entry.expiresAt) > now,
      );
      state.pairingCodes.push(record);
      return { changed: true };
    });
    return { id: record.id, pairingCode: code, expiresAt: record.expiresAt };
  }

  async function registerRuntime(body) {
    const input = validateRegistration(body);
    const now = clock();
    const credential = secret();
    const runtime = {
      id: randomUUID(),
      machineName: input.machineName,
      os: input.os,
      daemonVersion: input.daemonVersion,
      clis: input.clis,
      capabilities: input.capabilities,
      pairingStatus: "paired",
      credentialHash: hash(credential),
      pairedAt: iso(now),
      revokedAt: null,
      lastHeartbeatAt: iso(now),
    };
    const agent = {
      id: randomUUID(),
      name: input.agentName,
      role: input.role,
      runtimeId: runtime.id,
      cli: input.clis[0] ?? null,
      modelConfigRef: null,
      status: "online",
      concurrencyLimit: input.concurrencyLimit,
      costTotal: 0,
      createdAt: iso(now),
    };
    await transactWithEvents((state, emit) => {
      const entry = state.pairingCodes.find((candidate) =>
        matchesHash(input.pairingCode, candidate.codeHash),
      );
      if (!entry || entry.usedAt !== null)
        throw new HealingError(401, "PAIRING_CODE_INVALID", "配对码无效或已被使用。");
      if (Date.parse(entry.expiresAt) <= now)
        throw new HealingError(401, "PAIRING_CODE_EXPIRED", "配对码已过期，请重新生成。");
      entry.usedAt = iso(now);
      state.runtimes.push(runtime);
      state.agents.push(agent);
      emit("runtime.registered", { runtimeId: runtime.id, agentId: agent.id, machineName: runtime.machineName });
      const room = ensureDefaultRoom(state, emit);
      if (!room.memberAgentIds.includes(agent.id)) room.memberAgentIds.push(agent.id);
      appendMessage(state, emit, { roomId: room.id, type: "system", sender: "system",
        text: `${agent.name} 已接入（${runtime.machineName}${input.clis[0] ? `，${input.clis[0].name}` : ""}）` });
      return { changed: true };
    });
    return {
      runtime: publicRuntime(runtime),
      agent: publicAgent(agent),
      nodeCredential: credential,
    };
  }

  /** Verify a per-node credential; returns the runtime or throws 401. */
  function pairedRuntime(state, credential) {
    const runtime = state.runtimes.find(
      (candidate) =>
        candidate.pairingStatus === "paired" &&
        matchesHash(credential, candidate.credentialHash),
    );
    if (!runtime)
      throw new HealingError(401, "NODE_AUTH_REQUIRED", "节点凭据无效或已被撤销。");
    return runtime;
  }

  async function authenticateNode(credential) {
    return publicRuntime(pairedRuntime(await store.read(), credential));
  }

  async function heartbeat(credential) {
    const runtime = await authenticateNode(credential);
    const now = clock();
    await store.transact((state) => {
      const target = state.runtimes.find((candidate) => candidate.id === runtime.id);
      if (!target || target.pairingStatus !== "paired")
        throw new HealingError(401, "NODE_AUTH_REQUIRED", "节点凭据无效或已被撤销。");
      target.lastHeartbeatAt = iso(now);
      return { changed: true };
    });
    return { runtimeId: runtime.id, lastHeartbeatAt: iso(now) };
  }

  async function listAgents() {
    const state = await store.read();
    const runtimes = new Map(state.runtimes.map((runtime) => [runtime.id, runtime]));
    return {
      agents: state.agents.map((agent) => ({
        ...publicAgent(agent),
        runtime: runtimes.has(agent.runtimeId)
          ? publicRuntime(runtimes.get(agent.runtimeId))
          : null,
      })),
      runtimes: state.runtimes.map(publicRuntime),
    };
  }

  async function revokeRuntime(runtimeId) {
    const now = clock();
    let revoked;
    await transactWithEvents((state, emit) => {
      const runtime = state.runtimes.find((candidate) => candidate.id === runtimeId);
      if (!runtime)
        throw new HealingError(404, "RUNTIME_NOT_FOUND", "Runtime 不存在。");
      if (runtime.pairingStatus !== "revoked") {
        runtime.pairingStatus = "revoked";
        runtime.revokedAt = iso(now);
        for (const agent of state.agents)
          if (agent.runtimeId === runtimeId) agent.status = "offline";
        for (const run of state.runs)
          if (
            state.agents.some(
              (agent) => agent.id === run.agentId && agent.runtimeId === runtimeId,
            ) &&
            ["queued", "dispatched", "running", "waiting_approval", "blocked"].includes(run.status)
          ) {
            // 已领取的任务可能已产生副作用，只有从未交付的排队项能安全改派。
            run.status = run.status === "queued" && !run.claimedAt ? "cancelled" : "blocked";
            run.updatedAt = iso(now);
            emit("run.status", { runId: run.id, agentId: run.agentId, status: run.status });
            syncPlanFromRun(state, emit, run);
          }
      }
      emit("runtime.revoked", { runtimeId });
      revoked = publicRuntime(runtime);
      return { changed: true };
    });
    return { runtime: revoked };
  }

  async function createRun(body, actor) {
    const input = validateRunCreate(body);
    try {
      return await createCommand("superagent.run.create", body, actor, (state, emit) => {
        const run = createRunInState(state, emit, { ...input, roomId: body.roomId ?? null, actor: actor ?? null });
        return { run: publicRun(run) };
      });
    } catch (error) {
      if (error.code === "BUDGET_EXCEEDED" || error.code === "MODEL_KEY_REVOKED")
        await transactWithEvents((state, emit) => {
          emit("budget.rejected", { agentId: input.agentId, reason: error.code });
          return { changed: true };
        }).catch(() => {});
      throw error;
    }
  }

  async function listRuns() {
    const state = await store.read();
    return { runs: state.runs.map(publicRun) };
  }

  /** Daemon pulls queued runs for its agents; queued -> dispatched. */
  async function claimRuns(credential) {
    const claimed = [];
    await transactWithEvents((state, emit) => {
      const runtime = pairedRuntime(state, credential);
      const agentIds = new Set(
        state.agents.filter((a) => a.runtimeId === runtime.id).map((a) => a.id),
      );
      for (const run of state.runs) {
        if (!agentIds.has(run.agentId) || run.status !== "queued") continue;
        run.status = assertRunTransition(run.status, "dispatched");
        run.updatedAt = iso(clock());
        run.claimedAt = run.updatedAt;
        claimed.push(publicRun(run));
        emit("run.status", { runId: run.id, agentId: run.agentId, status: run.status });
        broadcastRun(state, emit, run, "progress", `任务已派发：${run.task}`);
      }
      return { changed: claimed.length > 0 };
    });
    return { runs: claimed };
  }

  /** Daemon reports progress / status for a run it owns. */
  async function reportRun(credential, runId, body) {
    let updated;
    await transactWithEvents((state, emit) => {
      const runtime = pairedRuntime(state, credential);
      const input = validateRunReport(body ?? {});
      const run = state.runs.find((candidate) => candidate.id === runId);
      const agent = run && state.agents.find((a) => a.id === run.agentId);
      if (!run || !agent || agent.runtimeId !== runtime.id)
        throw new HealingError(404, "RUN_NOT_FOUND", "Run 不存在或不属于该节点。");
      if (input.status && input.status !== run.status) {
        run.status = assertRunTransition(run.status, input.status);
        emit("run.status", { runId: run.id, agentId: run.agentId, status: run.status });
        if (run.status === "waiting_approval")
          emit("approval.requested", { runId: run.id, agentId: run.agentId });
        agent.status = ["running", "waiting_approval"].includes(run.status)
          ? "running"
          : run.status === "blocked"
            ? "blocked"
            : "online";
        emit("agent.status", { agentId: agent.id, status: agent.status });
        const label = { running: "开始执行", waiting_approval: "等待审批", blocked: "已阻塞",
          completed: "已完成", failed: "已失败", cancelled: "已取消" }[run.status] ?? run.status;
        broadcastRun(state, emit, run,
          run.status === "waiting_approval" ? "approval" : "progress",
          `${agent.name} ${label}：${run.task}`);
      }
      if (input.progress !== null) {
        run.progress = input.progress;
        emit("run.progress", { runId: run.id, agentId: run.agentId, progress: input.progress });
        broadcastRun(state, emit, run, "progress", input.progress);
      }
      if (input.cost !== undefined) {
        run.cost = input.cost;
        agent.costTotal = state.runs
          .filter((r) => r.agentId === agent.id)
          .reduce((sum, r) => sum + r.cost, 0);
      }
      run.updatedAt = iso(clock());
      syncPlanFromRun(state, emit, run);
      updated = publicRun(run);
      return { changed: true };
    });
    return { run: updated };
  }


  async function createRoom(body, actor, project) {
    const input = validateRoomCreate(body);
    return createCommand("superagent.room.create", body, actor, (state, emit) => {
      ensureRooms(state);
      for (const id of input.memberAgentIds)
        if (!state.agents.some((a) => a.id === id))
          throw new HealingError(404, "AGENT_NOT_FOUND", "房间成员 Agent 不存在。");
      const room = { id: randomUUID(), ...input, isDefault: false, createdBy: actor ?? null, createdAt: iso(clock()) };
      if (room.type === "task" && room.issueNumber && project?.id && project.repo)
        room.requirementProject = { id: project.id, repo: project.repo };
      state.rooms.push(room);
      emit("room.created", { roomId: room.id, roomType: room.type, name: room.name });
      return { room: publicRoom(room) };
    });
  }

  // Older rooms have an issue number but no repository or project binding.
  // Never attach them to whichever project happens to be active today.
  async function requirementActivity(project, issueNumbers) {
    const state = await store.read();
    const activity = new Map(issueNumbers.map(number => [number, {
      projectId: project.id, repo: project.repo, issueNumber: number, threads: [], omittedThreads: 0,
    }]));
    const agents = new Map(state.agents.map(agent => [agent.id, agent.name]));
    const byRoom = new Map();
    for (const room of (state.rooms ?? []).toReversed()) {
      const issue = activity.get(room.issueNumber);
      if (!issue || room.type !== "task" || room.requirementProject?.id !== project.id ||
          room.requirementProject.repo !== project.repo) continue;
      if (issue.threads.length === 6) { issue.omittedThreads++; continue; }
      const thread = { id: room.id, name: room.name, prNumber: room.prNumber, runs: [], omittedRuns: 0 };
      issue.threads.push(thread);
      byRoom.set(room.id, thread);
    }
    for (const run of state.runs.toReversed()) {
      const thread = byRoom.get(run.roomId);
      if (!thread) continue;
      if (thread.runs.length === 3) { thread.omittedRuns++; continue; }
      thread.runs.push({ id: run.id, agentId: run.agentId, agentName: agents.get(run.agentId) ?? null,
        status: run.status, progress: run.progress, model: run.model, updatedAt: run.updatedAt });
    }
    return activity;
  }

  async function listRooms() {
    const state = await store.read();
    return { rooms: (state.rooms ?? []).map(publicRoom) };
  }

  async function listMessages(roomId, since, limit = 500) {
    const state = await store.read();
    if (!(state.rooms ?? []).some((r) => r.id === roomId))
      throw new HealingError(404, "ROOM_NOT_FOUND", "房间不存在。");
    const messages = (state.messages ?? []).filter((m) => m.roomId === roomId && m.seq > (since ?? 0));
    const page = since === undefined ? messages.slice(-limit) : messages.slice(0, limit);
    return { messages: page.map(publicMessage), lastSeq: page.at(-1)?.seq ?? since ?? 0 };
  }

  /**
   * Post a message. @agentId mentions dispatch one Run each (parallel);
   * @all is broadcast-only and never creates Runs.
   */
  async function postMessage(roomId, body, actor) {
    const input = validateMessageCreate(body);
    return createCommand("superagent.message.create:" + roomId, body, actor, (state, emit) => {
      ensureRooms(state);
      const room = state.rooms.find((r) => r.id === roomId);
      if (!room) throw new HealingError(404, "ROOM_NOT_FOUND", "房间不存在。");
      for (const id of input.mentions)
        if (id !== "all") roomForDispatch(state, roomId, id);
      const message = appendMessage(state, emit, { roomId, type: input.type,
        sender: actor ?? "user", text: input.text, mentions: input.mentions });
      const runs = [];
      const confirmations = [];
      if (!input.mentions.includes("all")) {
        for (const agentId of input.mentions) {
          const agent = state.agents.find((a) => a.id === agentId);
          if (!agent || agent.status === "offline") {
            confirmations.push(publicMessage(appendMessage(state, emit, { roomId, type: "system",
              sender: "system", text: `派活跳过：${agent ? agent.name : agentId} 不在线` })));
            continue;
          }
          let run;
          try {
            run = createRunInState(state, emit, { agentId, task: input.text, roomId, actor: actor ?? null });
          } catch (error) {
            if (error.code !== "BUDGET_EXCEEDED" && error.code !== "MODEL_KEY_REVOKED") throw error;
            emit("budget.rejected", { agentId, roomId, reason: error.code });
            confirmations.push(publicMessage(appendMessage(state, emit, { roomId, type: "system",
              sender: "system", text: `派活拒绝：${error.message}` })));
            continue;
          }
          runs.push(publicRun(run));
          confirmations.push(publicMessage(appendMessage(state, emit, { roomId, type: "dispatch",
            sender: "system", text: `已派活给 ${agent.name}，Run ${run.id} 排队中`, runId: run.id })));
        }
      }
      return { message: publicMessage(message), runs, confirmations };
    });
  }

  async function getModelConfig(agentId) {
    const state = await store.read();
    if (!state.agents.some((a) => a.id === agentId))
      throw new HealingError(404, "AGENT_NOT_FOUND", "Agent 不存在。");
    return { config: publicModelConfig(modelConfigOf(state, agentId)) };
  }

  async function putModelConfig(agentId, body, actor) {
    const input = validateModelConfig(body);
    // Encrypt before the transaction so a missing master key fails closed
    // without touching stored state.
    const keyCipher = input.apiKey ? encryptApiKey(input.apiKey) : undefined;
    let saved;
    await transactWithEvents((state, emit) => {
      const agent = state.agents.find((a) => a.id === agentId);
      if (!agent) throw new HealingError(404, "AGENT_NOT_FOUND", "Agent 不存在。");
      ensureModelConfigs(state);
      let config = modelConfigOf(state, agentId);
      if (!config) {
        config = { agentId, keyCipher: null, keyMasked: null, keyFingerprint: null, keyStatus: "none" };
        state.modelConfigs.push(config);
      }
      Object.assign(config, {
        provider: input.provider, model: input.model, params: input.params,
        budgetPerRun: input.budgetPerRun, budgetDaily: input.budgetDaily,
        freeTier: input.freeTier, updatedAt: iso(clock()), updatedBy: actor ?? null,
      });
      if (keyCipher) {
        config.keyCipher = keyCipher;
        config.keyMasked = keyMasked(input.apiKey);
        config.keyFingerprint = keyFingerprint(input.apiKey);
        config.keyStatus = "active";
      }
      agent.modelConfigRef = agentId;
      emit("model.config_updated", { agentId, provider: config.provider, model: config.model,
        keyFingerprint: config.keyFingerprint, freeTier: config.freeTier });
      saved = publicModelConfig(config);
      return { changed: true };
    });
    return { config: saved };
  }

  async function rotateModelKey(agentId, body, actor) {
    const { apiKey } = validateApiKey(body);
    const keyCipher = encryptApiKey(apiKey);
    let saved;
    await transactWithEvents((state, emit) => {
      const config = modelConfigOf(state, agentId);
      if (!config)
        throw new HealingError(404, "MODEL_CONFIG_NOT_FOUND", "该 Agent 尚无模型配置，先 PUT 配置。");
      const previousFingerprint = config.keyFingerprint;
      config.keyCipher = keyCipher;
      config.keyMasked = keyMasked(apiKey);
      config.keyFingerprint = keyFingerprint(apiKey);
      config.keyStatus = "active";
      config.updatedAt = iso(clock());
      config.updatedBy = actor ?? null;
      emit("model.key_rotated", { agentId, previousFingerprint, keyFingerprint: config.keyFingerprint });
      saved = publicModelConfig(config);
      return { changed: true };
    });
    return { config: saved };
  }

  async function revokeModelKey(agentId, actor) {
    let saved;
    await transactWithEvents((state, emit) => {
      const agent = state.agents.find((a) => a.id === agentId);
      const config = modelConfigOf(state, agentId);
      if (!agent || !config)
        throw new HealingError(404, "MODEL_CONFIG_NOT_FOUND", "该 Agent 尚无模型配置。");
      config.keyCipher = null;
      config.keyMasked = null;
      config.keyFingerprint = null;
      config.keyStatus = "revoked";
      config.updatedAt = iso(clock());
      config.updatedBy = actor ?? null;
      emit("model.key_revoked", { agentId });
      const room = ensureDefaultRoom(state, emit);
      appendMessage(state, emit, { roomId: room.id, type: "system", sender: "system",
        text: `${agent.name} 的模型 Key 已撤销，停派活` });
      saved = publicModelConfig(config);
      return { changed: true };
    });
    return { config: saved };
  }

  async function agentUsage(agentId) {
    const state = await store.read();
    const agent = state.agents.find((a) => a.id === agentId);
    if (!agent) throw new HealingError(404, "AGENT_NOT_FOUND", "Agent 不存在。");
    const runs = state.runs.filter((r) => r.agentId === agentId);
    const byModel = {};
    for (const run of runs) {
      const key = `${run.provider ?? "unknown"}/${run.model ?? "unknown"}`;
      byModel[key] = (byModel[key] ?? 0) + run.cost;
    }
    const config = modelConfigOf(state, agentId);
    return { usage: {
      agentId, runCount: runs.length,
      costTotal: runs.reduce((sum, r) => sum + r.cost, 0),
      dailySpend: dailySpend(state, agentId),
      budgetPerRun: config?.budgetPerRun ?? null,
      budgetDaily: config?.budgetDaily ?? null,
      freeTier: config?.freeTier ?? null,
      byModel,
    } };
  }

  /**
   * The ONLY plaintext exit for a model key: the owning node's daemon,
   * authenticated by its per-node credential, over HTTPS in deployment.
   * Returns only that node's own Agent config.
   */
  async function nodeModelConfig(credential) {
    const state = await store.read();
    const runtime = pairedRuntime(state, credential);
    const agent = state.agents.find((a) => a.runtimeId === runtime.id);
    if (!agent) throw new HealingError(404, "AGENT_NOT_FOUND", "该节点尚无 Agent。");
    const config = modelConfigOf(state, agent.id);
    if (!config) return { config: null };
    return { config: {
      agentId: agent.id, provider: config.provider, model: config.model,
      params: config.params, freeTier: config.freeTier, keyStatus: config.keyStatus,
      apiKey: config.keyCipher ? decryptApiKey(config.keyCipher) : null,
    } };
  }

  async function listEvents(since = 0, limit = 500) {
    const state = await store.read();
    const events = (state.events ?? []).filter((event) => event.seq > since);
    const page = events.slice(0, limit);
    return { events: page, lastSeq: page.at(-1)?.seq ?? since };
  }

  return {
    createPairingCode,
    createRun,
    listRuns,
    claimRuns,
    reportRun,
    listEvents,
    createRoom,
    createPlan,
    listPlans,
    getPlan,
    patchPlanNode,
    listRooms,
    requirementActivity,
    listMessages,
    postMessage,
    getModelConfig,
    putModelConfig,
    rotateModelKey,
    revokeModelKey,
    agentUsage,
    nodeModelConfig,
    subscribe,
    registerRuntime,
    authenticateNode,
    heartbeat,
    listAgents,
    revokeRuntime,
    assertRunTransition,
    close: () => store.close(),
  };
}
