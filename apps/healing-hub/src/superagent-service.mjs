import { createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { join } from "node:path";
import { createConsoleStore, HealingError } from "./console-store.mjs";
import {
  assertRunTransition,
  invalid,
  publicAgent,
  publicMessage,
  publicRoom,
  publicRun,
  publicRuntime,
  validateMessageCreate,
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
} = {}) {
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
  function createRunInState(state, emit, { agentId, task, roomId = null, actor = null }) {
    const agent = state.agents.find((c) => c.id === agentId);
    if (!agent) throw new HealingError(404, "AGENT_NOT_FOUND", "Agent 不存在。");
    if (agent.status === "offline") throw new HealingError(409, "AGENT_OFFLINE", "Agent 离线，不能派活。");
    const now = clock();
    const run = { id: randomUUID(), agentId, task, roomId, status: "queued", cost: 0,
      progress: null, createdBy: actor, createdAt: iso(now), updatedAt: iso(now) };
    state.runs.push(run);
    emit("run.created", { runId: run.id, agentId, task, roomId });
    return run;
  }
  function broadcastRun(state, emit, run, type, text) {
    if (!run.roomId) return;
    appendMessage(state, emit, { roomId: run.roomId, type, sender: "system", text, runId: run.id });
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
  async function authenticateNode(credential) {
    const state = await store.read();
    const runtime = state.runtimes.find(
      (candidate) =>
        candidate.pairingStatus === "paired" &&
        matchesHash(credential, candidate.credentialHash),
    );
    if (!runtime)
      throw new HealingError(401, "NODE_AUTH_REQUIRED", "节点凭据无效或已被撤销。");
    return publicRuntime(runtime);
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
            run.status = "blocked";
            run.updatedAt = iso(now);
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
    let run;
    await transactWithEvents((state, emit) => {
      run = createRunInState(state, emit, { ...input, roomId: body.roomId ?? null, actor: actor ?? null });
      return { changed: true };
    });
    return { run: publicRun(run) };
  }

  async function listRuns() {
    const state = await store.read();
    return { runs: state.runs.map(publicRun) };
  }

  /** Daemon pulls queued runs for its agents; queued -> dispatched. */
  async function claimRuns(credential) {
    const runtime = await authenticateNode(credential);
    const claimed = [];
    await transactWithEvents((state, emit) => {
      const agentIds = new Set(
        state.agents.filter((a) => a.runtimeId === runtime.id).map((a) => a.id),
      );
      for (const run of state.runs) {
        if (!agentIds.has(run.agentId) || run.status !== "queued") continue;
        run.status = assertRunTransition(run.status, "dispatched");
        run.updatedAt = iso(clock());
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
    const runtime = await authenticateNode(credential);
    const input = validateRunReport(body ?? {});
    let updated;
    await transactWithEvents((state, emit) => {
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
      if (input.cost !== undefined) run.cost = input.cost;
      run.updatedAt = iso(clock());
      updated = publicRun(run);
      return { changed: true };
    });
    return { run: updated };
  }


  async function createRoom(body, actor) {
    const input = validateRoomCreate(body);
    let room;
    await transactWithEvents((state, emit) => {
      ensureRooms(state);
      for (const id of input.memberAgentIds)
        if (!state.agents.some((a) => a.id === id))
          throw new HealingError(404, "AGENT_NOT_FOUND", "房间成员 Agent 不存在。");
      room = { id: randomUUID(), ...input, isDefault: false, createdBy: actor ?? null, createdAt: iso(clock()) };
      state.rooms.push(room);
      emit("room.created", { roomId: room.id, roomType: room.type, name: room.name });
      return { changed: true };
    });
    return { room: publicRoom(room) };
  }

  async function listRooms() {
    const state = await store.read();
    return { rooms: (state.rooms ?? []).map(publicRoom) };
  }

  async function listMessages(roomId, since = 0, limit = 500) {
    const state = await store.read();
    if (!(state.rooms ?? []).some((r) => r.id === roomId))
      throw new HealingError(404, "ROOM_NOT_FOUND", "房间不存在。");
    const messages = (state.messages ?? []).filter((m) => m.roomId === roomId && m.seq > since);
    return { messages: messages.slice(0, limit).map(publicMessage), lastSeq: state.eventSeq ?? 0 };
  }

  /**
   * Post a message. @agentId mentions dispatch one Run each (parallel);
   * @all is broadcast-only and never creates Runs.
   */
  async function postMessage(roomId, body, actor) {
    const input = validateMessageCreate(body);
    let result;
    await transactWithEvents((state, emit) => {
      ensureRooms(state);
      const room = state.rooms.find((r) => r.id === roomId);
      if (!room) throw new HealingError(404, "ROOM_NOT_FOUND", "房间不存在。");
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
          const run = createRunInState(state, emit, { agentId, task: input.text, roomId, actor: actor ?? null });
          runs.push(publicRun(run));
          confirmations.push(publicMessage(appendMessage(state, emit, { roomId, type: "dispatch",
            sender: "system", text: `已派活给 ${agent.name}，Run ${run.id} 排队中`, runId: run.id })));
        }
      }
      result = { message: publicMessage(message), runs, confirmations };
      return { changed: true };
    });
    return result;
  }

  async function listEvents(since = 0, limit = 500) {
    const state = await store.read();
    const events = (state.events ?? []).filter((event) => event.seq > since);
    return { events: events.slice(0, limit), lastSeq: state.eventSeq ?? 0 };
  }

  return {
    createPairingCode,
    createRun,
    listRuns,
    claimRuns,
    reportRun,
    listEvents,
    createRoom,
    listRooms,
    listMessages,
    postMessage,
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
