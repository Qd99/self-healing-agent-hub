import {
  initialCollabState,
  isCollabView,
  toggleMention,
  mergeMessages,
  pairingCommand,
  isDmMember,
  mentionableAgents,
  modelConfigDraft,
  modelConfigBody,
  pairingSecondsLeft,
  initialPlanDraft,
  initialPlanNode,
  planCreateBody,
  planNodeEditable,
  validPlan,
} from "./collab-model.js";

/** SuperAgent collaboration controller: rooms/agents/dm over the real API,
 * SSE live updates with polling fallback (HUB-SUPER-006). */
export function createCollabController({
  state,
  api,
  render,
  toast,
  go,
  requireAuthentication,
}) {
  let c = (state.collab = initialCollabState(state.snapshot));
  let source = null;
  let pollTimer = null;
  let countdownTimer = null;
  let loading = null;
  const requests = new Map();
  let dirty = false;
  let pendingSeq = 0;
  let composing = null;
  let renderDeferred = false;
  let listeners = null;
  let sentDraftRoom = "";
  let configRequest = null;
  let plansRequest = null;
  let planRequest = null;

  const authorized = () =>
    !state.authRequired && !state.authPending && state.mode === "live";
  const current = (owner = c) =>
    state.collab === owner &&
    authorized() &&
    owner.matchesSnapshot(state.snapshot);
  const active = (owner = c) =>
    current(owner) &&
    state.pendingAction !== "session-logout" &&
    isCollabView(state.view);
  const selected = () =>
    state.view === "rooms"
      ? c.selectedRoom
      : state.view === "dm"
        ? c.selectedDm
        : "";
  const redraw = () => {
    if (active() && !deferRender()) render();
  };

  function reset() {
    stopStream();
    requests.clear();
    loading = null;
    dirty = false;
    pendingSeq = 0;
    sentDraftRoom = "";
    configRequest = null;
    plansRequest = planRequest = null;
    if (state.collab === c)
      c = state.collab = initialCollabState(state.snapshot);
  }

  function expired(error, owner) {
    if (error?.status !== 401 || !current(owner)) return false;
    reset();
    if (requireAuthentication) requireAuthentication(error);
    else {
      state.authRequired = true;
      state.authError = error.message;
    }
    render();
    return true;
  }

  async function loadMessages(roomId) {
    if (!roomId) return true;
    const owner = c;
    const request = Symbol();
    requests.set(roomId, request);
    const latest = () => current(owner) && requests.get(roomId) === request;
    // No cursor selects the latest window. A previously empty room must resume at zero.
    const history = c.messagesByRoom[roomId];
    let since = history ? (history.at(-1)?.seq ?? 0) : undefined;
    try {
      for (;;) {
        const { messages } = await api.superagentMessages(roomId, since);
        if (!latest()) return false;
        if (!Array.isArray(messages)) throw new Error("消息响应格式无效");
        const next = messages.at(-1)?.seq;
        if (
          messages.length >= 500 &&
          (!Number.isSafeInteger(next) || next <= (since ?? 0))
        )
          throw new Error("消息游标无效");
        c.messagesByRoom[roomId] = mergeMessages(
          c.messagesByRoom[roomId],
          messages,
        );
        c.errorsByRoom.delete(roomId);
        if (messages.length < 500) return true;
        since = next;
      }
    } catch (error) {
      if (latest() && !expired(error, owner))
        c.errorsByRoom.set(roomId, error?.message || "消息读取失败");
      return false;
    }
  }

  function load() {
    dirty = true;
    if (loading) return loading;
    const owner = c;
    c.loading = true;
    loading = (async () => {
      do {
        dirty = false;
        const through = pendingSeq;
        try {
          const [rooms, agents, runs] = await Promise.all([
            api.superagentRooms(),
            api.superagentAgents(),
            api.superagentRuns(),
          ]);
          if (!current(owner)) return;
          if (![rooms?.rooms, agents?.agents, runs?.runs].every(Array.isArray))
            throw new Error("协作响应格式无效");
          c.rooms = rooms.rooms;
          c.agents = agents.agents;
          c.runs = runs.runs;
          c.loaded = c.roomsLoaded = true;
          if (
            c.selectedAgent &&
            c.configAgent !== c.selectedAgent &&
            c.agents.some((a) => a.id === c.selectedAgent)
          ) {
            c.inspectorTab = "detail";
            c.config = c.configDraft = c.usage = null;
            void loadConfig(c.selectedAgent);
          }
          c.error = "";
          if (!c.rooms.some((r) => r.id === c.selectedRoom && r.type !== "dm"))
            c.selectedRoom = c.rooms.find((r) => r.type !== "dm")?.id || "";
          if (!c.rooms.some((r) => r.id === c.selectedDm && r.type === "dm"))
            c.selectedDm = c.rooms.find((r) => r.type === "dm")?.id || "";
          const results = await Promise.all([
            loadMessages(c.selectedRoom),
            loadMessages(c.selectedDm),
          ]);
          if (current(owner) && c.configLoaded && c.configAgent)
            results.push(await loadUsage());
          if (current(owner) && c.plansOpen && state.view === "rooms")
            results.push(await loadPlans());
          if (!current(owner)) return;
          if (results.every(Boolean)) c.lastSeq = through;
        } catch (error) {
          if (!current(owner) || expired(error, owner)) return;
          c.error = error?.message || "协作服务不可用";
        }
        if (dirty) redraw();
      } while (dirty && active(owner));
    })().finally(() => {
      if (state.collab !== owner) return;
      c.loading = false;
      loading = null;
      redraw();
    });
    return loading;
  }

  function observe(seq) {
    if (!active() || !Number.isSafeInteger(seq) || seq <= c.lastSeq) return;
    if (loading && pendingSeq >= seq) return;
    pendingSeq = Math.max(pendingSeq, seq);
    void load();
  }

  function stopStream() {
    listeners?.abort();
    listeners = null;
    composing = null;
    renderDeferred = false;
    source?.close();
    source = null;
    if (pollTimer) clearInterval(pollTimer);
    pollTimer = null;
    if (countdownTimer) clearInterval(countdownTimer);
    countdownTimer = null;
    c.stream = "off";
  }

  function startPolling() {
    if (pollTimer) return;
    c.stream = "polling";
    const owner = c;
    const timer = (pollTimer = setInterval(async () => {
      if (timer !== pollTimer) return;
      if (!active()) return stopStream();
      try {
        const data = await api.superagentEvents(c.lastSeq);
        if (timer === pollTimer && data.events?.length)
          observe(data.events.at(-1).seq);
      } catch (error) {
        if (timer === pollTimer) expired(error, owner);
      }
    }, 5000));
  }

  function startStream() {
    if (source || pollTimer) return;
    if (typeof EventSource === "undefined") return startPolling();
    try {
      source = new EventSource(
        `/api/healing/superagent/events/stream?since=${c.lastSeq}`,
      );
    } catch {
      return startPolling();
    }
    const stream = source;
    stream.onopen = () => {
      if (source !== stream) return;
      c.stream = "live";
      redraw();
    };
    // The Hub emits named SSEs. Each one invalidates the durable room, agent
    // and run reads. Commit the cursor only after those reads succeed.
    const receive = (event) => {
      if (source !== stream) return;
      try {
        observe(JSON.parse(event.data).seq);
      } catch {
        /* ignore malformed event */
      }
    };
    stream.onmessage = receive;
    for (const type of [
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
    ])
      stream.addEventListener(type, receive);
    stream.onerror = () => {
      if (source !== stream) return;
      stream.close();
      source = null;
      if (active()) {
        startPolling();
        redraw();
      }
    };
  }

  function sync() {
    if (state.collab !== c) return stopStream();
    if (!current()) reset();
    if (!active()) return stopStream();
    if (!listeners && typeof document !== "undefined") {
      listeners = new AbortController();
      const options = { signal: listeners.signal, capture: true };
      document.addEventListener("input", handleInput, options);
      document.addEventListener("toggle", handleDisclosure, options);
      for (const type of ["compositionstart", "compositionend", "focusout"])
        document.addEventListener(type, composition, options);
    }
    void load();
    startStream();
    if (state.view === "agents" && c.pairing && !countdownTimer)
      countdownTimer = setInterval(() => {
        if (!active() || state.view !== "agents") {
          clearInterval(countdownTimer);
          countdownTimer = null;
          return;
        }
        render();
      }, 1000);
  }

  async function act(label, fn, done) {
    if (c.busy || !active() || state.snapshot?.storage?.status === "read-only" || state.pendingAction) return;
    const owner = c;
    c.busy = label;
    c.actionError = "";
    render();
    try {
      const result = await fn();
      if (!current(owner)) return;
      if (done) done(result);
      const refresh = load();
      // Sending is acknowledged by the POST. A busy event stream may keep
      // refreshing history while the user is already composing another message.
      if (label !== "send") await refresh;
    } catch (error) {
      if (active(owner) && !expired(error, owner)) {
        c.actionError = error?.message || "操作失败";
        toast(c.actionError, "error");
      }
    } finally {
      owner.busy = "";
      if (active(owner)) redraw();
    }
  }

  function composerRoom(form) {
    if (
      !active() ||
      !form ||
      form.isConnected === false ||
      form.dataset.room !== selected()
    )
      return;
    return c.rooms.find(
      (r) =>
        r.id === form.dataset.room &&
        (r.type === "dm") === (state.view === "dm"),
    );
  }

  function closeInspector() {
    configRequest = null;
    c.selectedAgent = c.configAgent = c.configError = c.usageError = "";
    c.config = c.configDraft = c.usage = null;
    c.configLoaded = c.configLoading = false;
  }

  async function loadConfig(id) {
    const owner = c;
    const request = (configRequest = Symbol());
    c.configAgent = id;
    c.configLoading = true;
    c.configLoaded = false;
    c.configError = "";
    c.usageError = "";
    const latest = () =>
      current(owner) && configRequest === request && c.configAgent === id;
    try {
      const [result, usage] = await Promise.all([
        api.superagentModelConfig(id),
        api.superagentUsage(id),
      ]);
      if (!latest()) return;
      if (
        !Object.hasOwn(result ?? {}, "config") ||
        (result.config !== null &&
          (typeof result.config !== "object" ||
            Array.isArray(result.config))) ||
        !usage?.usage ||
        usage.usage.agentId !== id
      )
        throw Error("模型配置响应格式无效");
      c.config = result.config;
      c.configDraft = modelConfigDraft(result.config);
      c.usage = usage.usage;
      c.configLoaded = true;
    } catch (error) {
      if (latest() && !expired(error, owner))
        c.configError = error?.message || "配置读取失败";
    } finally {
      if (latest()) {
        c.configLoading = false;
        redraw();
      }
    }
  }

  function acceptConfig(id, result, message, request) {
    if (!result?.config || result.config.agentId !== id)
      throw Error("配置写入结果尚未确认，请重新读取核对");
    if (c.configAgent === id && configRequest === request) {
      c.config = result.config;
      c.configDraft = modelConfigDraft(result.config);
      if (c.usage)
        c.usage = {
          ...c.usage,
          budgetPerRun: result.config.budgetPerRun,
          budgetDaily: result.config.budgetDaily,
          freeTier: result.config.freeTier,
        };
    }
    toast(message, "success");
  }

  function validConfigForm(form) {
    return (
      active() &&
      form?.isConnected !== false &&
      c.configLoaded &&
      !c.configLoading &&
      form?.dataset.agent === c.configAgent &&
      c.agents.some((a) => a.id === c.configAgent)
    );
  }

  async function loadUsage() {
    const owner = c,
      id = c.configAgent,
      request = configRequest;
    const latest = () =>
      current(owner) &&
      c.configAgent === id &&
      c.configLoaded &&
      configRequest === request;
    try {
      const result = await api.superagentUsage(id);
      if (!latest()) return false;
      if (result?.usage?.agentId !== id) throw Error("用量响应格式无效");
      c.usage = result.usage;
      c.usageError = "";
      return true;
    } catch (error) {
      if (latest() && !expired(error, owner))
        c.usageError = error?.message || "用量更新失败";
      return false;
    }
  }

  async function loadPlan(id) {
    const owner = c,
      request = (planRequest = Symbol()),
      roomId = c.selectedRoom;
    c.selectedPlan = id;
    c.planLoading = true;
    c.planError = "";
    const latest = () =>
      current(owner) &&
      planRequest === request &&
      c.selectedRoom === roomId &&
      c.selectedPlan === id;
    try {
      const result = await api.superagentPlan(id);
      if (!latest()) return false;
      if (
        !validPlan(result?.plan) ||
        result.plan.id !== id ||
        result.plan.roomId !== roomId ||
        !Number.isSafeInteger(result.progress?.done) ||
        !Number.isSafeInteger(result.progress?.total)
      )
        throw Error("计划详情响应格式无效");
      c.plan = result.plan;
      c.planProgress = result.progress;
      return true;
    } catch (error) {
      if (latest() && !expired(error, owner))
        c.planError = error?.message || "计划详情读取失败";
      return false;
    } finally {
      if (latest()) {
        c.planLoading = false;
        redraw();
      }
    }
  }

  async function loadPlans() {
    const owner = c,
      request = (plansRequest = Symbol()),
      roomId = c.selectedRoom;
    c.plansLoading = true;
    c.plansError = "";
    const latest = () =>
      current(owner) && plansRequest === request && c.selectedRoom === roomId;
    try {
      const result = await api.superagentPlans();
      if (!latest()) return false;
      if (!Array.isArray(result?.plans) || !result.plans.every(validPlan))
        throw Error("计划列表响应格式无效");
      c.plans = result.plans;
      c.plansLoaded = true;
      const plans = c.plans.filter((p) => p.roomId === roomId);
      if (!plans.some((p) => p.id === c.selectedPlan))
        c.selectedPlan = plans.at(-1)?.id || "";
      return c.selectedPlan ? await loadPlan(c.selectedPlan) : true;
    } catch (error) {
      if (latest() && !expired(error, owner))
        c.plansError = error?.message || "计划列表读取失败";
      return false;
    } finally {
      if (latest()) {
        c.plansLoading = false;
        redraw();
      }
    }
  }

  function acceptPlan(result) {
    if (!validPlan(result?.plan))
      throw Error("计划写入结果尚未确认，请重新读取核对");
    c.plans = [...c.plans.filter((p) => p.id !== result.plan.id), result.plan];
    if (result.plan.roomId === c.selectedRoom) {
      c.plan = result.plan;
      c.selectedPlan = result.plan.id;
      c.planProgress = {
        done: result.plan.nodes.filter((n) => n.status === "completed").length,
        total: result.plan.nodes.length,
      };
    }
    toast("计划已更新，请查看实际节点状态", "success");
  }

  function selectedPlanNode(id, key) {
    if (
      state.view !== "rooms" ||
      c.planError ||
      c.planLoading ||
      c.plan?.id !== id ||
      c.selectedPlan !== id ||
      c.plan.roomId !== c.selectedRoom
    )
      return;
    return c.plan.nodes.find((n) => n.key === key && planNodeEditable(c, n));
  }

  function handleClick(event, button) {
    const action = button?.dataset?.action || "";
    if (!action.startsWith("collab-")) return false;
    if (!active()) return true;
    const owner = c;
    const id = button.dataset.id || "";
    if (action === "collab-room-select" || action === "collab-dm-select") {
      const dm = action === "collab-dm-select";
      if (
        state.view !== (dm ? "dm" : "rooms") ||
        !c.rooms.some((r) => r.id === id && (r.type === "dm") === dm)
      )
        return true;
      if (dm) c.selectedDm = id;
      else c.selectedRoom = id;
      state.mobileNav = false;
      void loadMessages(id).then(() => {
        if (current(owner) && selected() === id) redraw();
      });
      planRequest = null;
      c.planLoading = false;
      if (!dm && c.plansOpen) void loadPlans();
      render();
    } else if (action === "collab-plans-toggle") {
      if (state.view !== "rooms") return true;
      event.preventDefault?.();
      c.plansOpen = !c.plansOpen;
      if (c.plansOpen) void loadPlans();
      render();
    } else if (action === "collab-plans-retry") {
      if (state.view === "rooms") void loadPlans();
    } else if (action === "collab-plan-select") {
      if (!c.plans.some((p) => p.id === id && p.roomId === c.selectedRoom))
        return true;
      void loadPlan(id);
      render();
    } else if (action === "collab-plan-create-open") {
      if (state.view !== "rooms" || !c.selectedRoom) return true;
      c.planCreateRoom = c.selectedRoom;
      if (!c.planDrafts.has(c.selectedRoom))
        c.planDrafts.set(c.selectedRoom, initialPlanDraft());
      render();
    } else if (action === "collab-plan-create-close") {
      c.planCreateRoom = "";
      render();
    } else if (
      action === "collab-plan-add-node" ||
      action === "collab-plan-remove-node"
    ) {
      const draft = c.planDrafts.get(c.selectedRoom);
      if (!draft || c.planCreateRoom !== c.selectedRoom || c.busy) return true;
      let nodes = [...draft.nodes];
      if (action === "collab-plan-add-node" && nodes.length < 50) {
        let key = 1;
        while (nodes.some((n) => n.key === "task" + key)) key++;
        nodes.push(initialPlanNode(key));
      } else if (
        action === "collab-plan-remove-node" &&
        nodes.length > 1 &&
        /^\d+$/.test(id)
      )
        nodes = nodes.filter((_, i) => i !== Number(id));
      c.planDrafts.set(c.selectedRoom, { ...draft, nodes });
      render();
    } else if (action === "collab-plan-node-retry") {
      if (!selectedPlanNode(id, button.dataset.node)) return true;
      void act(
        "plan-node",
        () =>
          api.superagentUpdatePlanNode(id, button.dataset.node, {
            action: "retry",
          }),
        acceptPlan,
      );
    } else if (action === "collab-mention") {
      const room = composerRoom(button.form || button.closest?.("form"));
      if (!room || !mentionableAgents(c, room).some((a) => a.id === id))
        return true;
      c.mentionsByRoom.set(
        room.id,
        toggleMention(c.mentionsByRoom.get(room.id), id),
      );
      render();
    } else if (action === "collab-retry") {
      void load();
    } else if (action === "collab-room-create-open") {
      c.roomCreateOpen = true;
      render();
    } else if (action === "collab-room-create-close") {
      c.roomCreateOpen = false;
      render();
    } else if (action === "collab-agent-filter") {
      if (!["all", "online", "running", "blocked", "offline"].includes(id))
        return true;
      c.agentFilter = id;
      render();
    } else if (
      action === "collab-agent-open" ||
      action === "collab-config-open"
    ) {
      if (!c.agents.some((a) => a.id === id)) return true;
      c.selectedAgent = id;
      c.selectedRun = "";
      c.inspectorTab = action === "collab-config-open" ? "model" : "detail";
      c.config = c.configDraft = c.usage = null;
      void loadConfig(id);
      render();
    } else if (
      action === "collab-agent-close" ||
      action === "collab-config-close"
    ) {
      closeInspector();
      render();
    } else if (action === "collab-inspector-tab") {
      if (!["detail", "history", "model"].includes(id)) return true;
      c.inspectorTab = id;
      render();
    } else if (action === "collab-run-open" || action === "collab-run-reveal") {
      const run = c.runs.find(
        (r) =>
          r.id === id &&
          (action === "collab-run-reveal" || r.agentId === c.selectedAgent),
      );
      if (!run) return true;
      if (action === "collab-run-reveal") {
        if (!c.agents.some((a) => a.id === run.agentId)) return true;
        c.selectedAgent = run.agentId;
        void loadConfig(run.agentId);
        const room = c.rooms.find((r) => r.id === run.roomId);
        if (room && room.type !== "dm") {
          c.selectedRoom = room.id;
          void loadMessages(room.id).then(redraw);
        }
        state.mobileNav = false;
      }
      c.selectedRun = id;
      c.inspectorTab = "detail";
      render();
    } else if (action === "collab-config-retry") {
      if (c.configAgent) void loadConfig(c.configAgent);
      render();
    } else if (action === "collab-usage-retry") {
      if (c.configAgent && c.configLoaded) void loadUsage().then(redraw);
    } else if (action === "collab-pairing-create") {
      void act(
        "pairing",
        () => api.superagentPairingCode({}),
        (result) => {
          if (!result?.pairingCode || !pairingSecondsLeft(result.expiresAt))
            throw Error("配对码响应无效，请重新生成");
          c.pairing = result;
          c.pairingAgents = c.agents.map((a) => a.id);
          c.pairingCopied = false;
          sync();
          toast("配对码已生成，15 分钟内单次有效", "success");
        },
      );
    } else if (action === "collab-pairing-copy") {
      if (!c.pairing?.pairingCode || !pairingSecondsLeft(c.pairing.expiresAt))
        return true;
      const cmd = pairingCommand(c.pairing?.pairingCode || "", location.origin);
      const done = () => {
        if (!current(owner)) return;
        c.pairingCopied = true;
        toast("命令已复制", "success");
        redraw();
      };
      if (navigator.clipboard?.writeText)
        navigator.clipboard.writeText(cmd).then(done, () => toast(cmd));
      else toast(cmd);
    } else if (action === "collab-revoke") {
      if (
        !c.agents.some(
          (a) => a.runtime?.id === id && a.runtime.pairingStatus !== "revoked",
        )
      )
        return true;
      if (window.confirm("撤销配对后该机器立即离线，确定？"))
        void act(
          "revoke",
          () => api.superagentRevokeRuntime(id),
          () => toast("已撤销配对", "success"),
        );
    } else if (action === "collab-dm-start") {
      if (!c.agents.some((a) => a.id === id)) return true;
      const existing = c.rooms.find(
        (r) => r.type === "dm" && isDmMember(r, id),
      );
      if (existing) {
        c.selectedDm = existing.id;
        go("dm");
      } else {
        const agent = c.agents.find((a) => a.id === id);
        void act(
          "dm",
          () =>
            api.superagentCreateRoom({
              type: "dm",
              name: agent?.name || "私聊",
              memberAgentIds: [id],
            }),
          (result) => {
            if (
              !result?.room?.id ||
              result.room.type !== "dm" ||
              !isDmMember(result.room, id)
            )
              throw Error("私聊创建结果尚未确认，请重新读取核对");
            c.rooms = [
              ...c.rooms.filter((r) => r.id !== result.room.id),
              result.room,
            ];
            c.selectedDm = result.room.id;
            go("dm");
          },
        );
      }
    } else if (action === "collab-key-rotate") {
      if (!c.configLoaded || c.configAgent !== id || !c.config) return true;
      const request = configRequest;
      const key = document
        .querySelector('#collab-config-form [name="apiKey"]')
        ?.value?.trim();
      if (!key) toast("先在 API Key 输入框填新 Key 再轮换", "error");
      else
        void act(
          "rotate",
          () => api.superagentRotateKey(id, { apiKey: key }),
          (result) => acceptConfig(id, result, "Key 已轮换", request),
        );
    } else if (action === "collab-key-revoke") {
      if (
        !c.configLoaded ||
        c.configAgent !== id ||
        !c.config ||
        c.config.keyStatus !== "active"
      )
        return true;
      const request = configRequest;
      if (window.confirm("撤销 Key 后该 Agent 停派活，确定？"))
        void act(
          "revoke-key",
          () => api.superagentRevokeKey(id),
          (result) => acceptConfig(id, result, "Key 已撤销", request),
        );
    }
    return true;
  }

  function handleSubmit(event) {
    const form = event.target;
    if (form.id === "collab-message-form") {
      event.preventDefault();
      const room = composerRoom(form);
      if (!room || c.busy || c.error) return true;
      const draft = new FormData(form).get("text")?.toString() || "";
      const roomId = room.id;
      c.drafts.set(roomId, draft);
      if (!draft.trim()) return true;
      const mentions = c.mentionsByRoom.get(roomId) || [];
      const allowed = mentionableAgents(c, room);
      if (mentions.some((id) => !allowed.some((a) => a.id === id))) {
        c.mentionsByRoom.delete(roomId);
        toast("派活对象已变化，请重新选择", "error");
        render();
        return true;
      }
      // The Hub also infers dispatch targets from the message text (parseMentions).
      if (room.type === "dm") {
        for (const [, id] of draft.matchAll(/@([a-z0-9][a-z0-9-]{7,63})\b/g)) {
          if (!isDmMember(room, id)) {
            toast("私聊只能派活给当前成员", "error");
            return true;
          }
        }
      }
      sentDraftRoom = roomId;
      void act(
        "send",
        () =>
          api.superagentPostMessage(roomId, { text: draft.trim(), mentions }),
        () => {
          if (sentDraftRoom === roomId) c.drafts.delete(roomId);
          if (c.mentionsByRoom.get(roomId) === mentions)
            c.mentionsByRoom.delete(roomId);
        },
      );
      return true;
    }
    if (form.id === "collab-config-form") {
      event.preventDefault();
      if (!validConfigForm(form) || c.busy) return true;
      const data = new FormData(form);
      let body;
      try {
        body = modelConfigBody(data);
      } catch (error) {
        c.actionError = error.message;
        toast(error.message, "error");
        render();
        return true;
      }
      c.configDraft = modelConfigDraft(body);
      const id = form.dataset.agent;
      const request = configRequest;
      void act(
        "config",
        () => api.superagentPutModelConfig(id, body),
        (result) => acceptConfig(id, result, "模型配置已保存", request),
      );
      return true;
    }
    if (form.id === "collab-room-form") {
      event.preventDefault();
      if (
        !active() ||
        !c.roomCreateOpen ||
        c.busy ||
        form.isConnected === false
      )
        return true;
      const data = new FormData(form);
      const text = (name) => data.get(name)?.toString().trim() || "";
      const body = { type: text("type"), name: text("name") };
      c.roomDraft = {
        ...body,
        issueNumber: text("issueNumber"),
        prNumber: text("prNumber"),
      };
      if (
        !["project", "task"].includes(body.type) ||
        !body.name ||
        body.name.length > 128
      ) {
        toast("请填写房间名并选择项目群聊或任务房间", "error");
        return true;
      }
      for (const key of ["issueNumber", "prNumber"]) {
        body[key] = text(key) ? Number(text(key)) : null;
        if (
          body[key] !== null &&
          (!Number.isSafeInteger(body[key]) || body[key] < 1)
        ) {
          toast("Issue / PR 编号必须为正整数", "error");
          return true;
        }
      }
      void act(
        "room",
        () => api.superagentCreateRoom(body),
        (result) => {
          if (!result?.room?.id)
            throw Error("建房结果尚未确认，请重新读取核对");
          c.rooms = [
            ...c.rooms.filter((r) => r.id !== result.room.id),
            result.room,
          ];
          c.selectedRoom = result.room.id;
          c.roomCreateOpen = false;
          c.roomDraft = {
            type: "project",
            name: "",
            issueNumber: "",
            prNumber: "",
          };
          if (state.view !== "rooms") go("rooms");
          toast("房间已创建", "success");
        },
      );
      return true;
    }
    if (form.id === "collab-run-form") {
      event.preventDefault();
      const id = form.dataset.agent;
      if (
        !active() ||
        c.busy ||
        form.isConnected === false ||
        c.selectedAgent !== id ||
        !c.agents.some((a) => a.id === id && a.status !== "offline")
      )
        return true;
      const data = new FormData(form);
      const task = data.get("task")?.toString() || "";
      const estimate = data.get("estimatedCost")?.toString().trim() || "";
      const draft = { task, estimatedCost: estimate };
      c.runDrafts.set(id, draft);
      const estimatedCost = estimate ? Number(estimate) : null;
      if (
        !task.trim() ||
        task.length > 2000 ||
        (estimatedCost !== null &&
          (!Number.isFinite(estimatedCost) || estimatedCost < 0))
      ) {
        toast("填写任务描述；预估成本必须为非负数字", "error");
        return true;
      }
      const roomId = selected() || null;
      const room = c.rooms.find((r) => r.id === roomId);
      if (room?.type === "dm" && !isDmMember(room, id)) return true;
      void act(
        "run",
        () =>
          api.superagentCreateRun({
            agentId: id,
            task: task.trim(),
            estimatedCost,
            roomId,
          }),
        (result) => {
          if (!result?.run?.id || result.run.agentId !== id)
            throw Error("派活结果尚未确认，请重新读取核对");
          if (c.runDrafts.get(id) === draft) c.runDrafts.delete(id);
          c.runs = [
            ...c.runs.filter((r) => r.id !== result.run.id),
            result.run,
          ];
          if (c.selectedAgent === id) c.selectedRun = result.run.id;
          toast("Run 已创建，等待节点领取", "success");
        },
      );
      return true;
    }
    if (form.id === "collab-plan-create-form") {
      event.preventDefault();
      const roomId = form.dataset.room;
      if (
        !active() ||
        c.busy ||
        state.view !== "rooms" ||
        form.isConnected === false ||
        roomId !== c.selectedRoom ||
        c.planCreateRoom !== roomId
      )
        return true;
      const data = new FormData(form),
        previous = c.planDrafts.get(roomId);
      if (!previous) return true;
      const draft = {
        goal: data.get("goal")?.toString() || "",
        mode: data.get("mode")?.toString() || "",
        nodes: previous.nodes.map((node, index) =>
          Object.fromEntries(
            Object.keys(node).map((key) => [
              key,
              key === "gated"
                ? data.get("node-" + index + "-gated") === "on"
                : (data.get("node-" + index + "-" + key)?.toString() ??
                  node[key]),
            ]),
          ),
        ),
      };
      c.planDrafts.set(roomId, draft);
      let body;
      try {
        body = planCreateBody(data, roomId, draft.nodes.length);
      } catch (error) {
        c.actionError = error.message;
        toast(error.message, "error");
        render();
        return true;
      }
      void act(
        "plan-create",
        () => api.superagentCreatePlan(body),
        (result) => {
          if (result?.plan?.roomId !== roomId)
            throw Error("计划创建结果的房间不符，请重新读取核对");
          acceptPlan(result);
          if (c.planDrafts.get(roomId) === draft) {
            c.planDrafts.delete(roomId);
            if (c.planCreateRoom === roomId) c.planCreateRoom = "";
          }
        },
      );
      return true;
    }
    if (form.dataset?.collabForm === "plan-node") {
      event.preventDefault();
      const id = form.dataset.plan,
        key = form.dataset.node;
      if (
        !active() ||
        c.busy ||
        form.isConnected === false ||
        !selectedPlanNode(id, key)
      )
        return true;
      const agentId = new FormData(form).get("agentId")?.toString();
      const room = c.rooms.find((r) => r.id === c.selectedRoom);
      if (!room || !mentionableAgents(c, room).some((a) => a.id === agentId)) {
        toast("请选择当前可用的 Agent", "error");
        return true;
      }
      void act(
        "plan-node",
        () =>
          api.superagentUpdatePlanNode(id, key, {
            action: "reassign",
            agentId,
          }),
        acceptPlan,
      );
      return true;
    }
    return false;
  }

  function handleDisclosure(event) {
    const panel = event.target;
    if (
      !active() ||
      !panel.classList?.contains("collab-dispatch") ||
      panel.dataset.agent !== c.selectedAgent
    )
      return;
    if (panel.open) c.dispatchOpen.add(panel.dataset.agent);
    else c.dispatchOpen.delete(panel.dataset.agent);
  }

  function handleInput(event) {
    if (!active()) return false;
    const input = event.target;
    if (
      input.form?.id === "collab-plan-create-form" &&
      input.form.isConnected !== false &&
      input.form.dataset.room === c.selectedRoom &&
      c.planCreateRoom === c.selectedRoom
    ) {
      const draft = c.planDrafts.get(c.selectedRoom);
      if (!draft || c.busy) return true;
      const match =
        /^node-(\d+)-(key|title|dependsOn|requiredCapabilities|agentId|estimatedCost|gated)$/.exec(
          input.name,
        );
      if (match) {
        const index = Number(match[1]),
          key = match[2];
        c.planDrafts.set(c.selectedRoom, {
          ...draft,
          nodes: draft.nodes.map((node, i) =>
            i === index
              ? {
                  ...node,
                  [key]: key === "gated" ? input.checked : input.value,
                }
              : node,
          ),
        });
      } else if (["goal", "mode"].includes(input.name)) {
        c.planDrafts.set(c.selectedRoom, {
          ...draft,
          [input.name]: input.value,
        });
        if (input.name === "mode") render();
      }
      return true;
    }
    if (
      input.form?.dataset.collabForm === "plan-node" &&
      input.name === "agentId"
    ) {
      if (selectedPlanNode(input.form.dataset.plan, input.form.dataset.node))
        c.planAssignments.set(
          input.form.dataset.plan + "/" + input.form.dataset.node,
          input.value,
        );
      return true;
    }
    if (input.id === "collab-agent-search") {
      c.agentQuery = input.value;
      render();
      return true;
    }
    if (
      input.form?.id === "collab-config-form" &&
      validConfigForm(input.form)
    ) {
      if (c.busy) return true;
      if (c.configDraft && Object.hasOwn(c.configDraft, input.name))
        c.configDraft[input.name] =
          input.name === "freeTier" ? input.checked : input.value;
      return true;
    }
    if (
      input.form?.id === "collab-room-form" &&
      c.roomCreateOpen &&
      Object.hasOwn(c.roomDraft, input.name)
    ) {
      c.roomDraft[input.name] = input.value;
      return true;
    }
    if (
      input.form?.id === "collab-run-form" &&
      input.form.dataset.agent === c.selectedAgent
    ) {
      const draft = c.runDrafts.get(c.selectedAgent) || {
        task: "",
        estimatedCost: "",
      };
      if (Object.hasOwn(draft, input.name))
        c.runDrafts.set(c.selectedAgent, {
          ...draft,
          [input.name]: input.value,
        });
      return true;
    }
    if (event.target.id !== "collab-draft" || !active()) return false;
    const room = composerRoom(event.target.form);
    if (!room) return false;
    if (room.id === sentDraftRoom) sentDraftRoom = "";
    c.drafts.set(room.id, event.target.value);
    return true;
  }

  function composition(event) {
    if (event.target.id !== "collab-draft" || !active()) return;
    if (event.type === "compositionstart") {
      composing = event.target;
    } else if (composing === event.target) {
      handleInput(event);
      composing = null;
      if (renderDeferred) {
        renderDeferred = false;
        const owner = c;
        setTimeout(() => {
          if (current(owner)) redraw();
        }, 0);
      }
    }
  }

  function deferRender() {
    if (
      !active() ||
      !composing?.isConnected ||
      composing !== document.activeElement
    )
      return false;
    if (composing.form.dataset.room !== selected()) return false;
    renderDeferred = true;
    return true;
  }

  function preserveThread(app) {
    if (!active() || !selected()) return;
    const old = app.querySelector(".collab-messages");
    const atEnd =
      !old || old.scrollHeight - old.clientHeight - old.scrollTop < 4;
    const top = old?.scrollTop;
    for (const item of old?.querySelectorAll("[data-progress]") || []) {
      if (item.open) c.openProgress.add(item.dataset.progress);
      else c.openProgress.delete(item.dataset.progress);
    }
    return () => {
      const thread = app.querySelector(".collab-messages");
      if (thread)
        thread.scrollTop =
          atEnd || thread.dataset.room !== old?.dataset.room
            ? thread.scrollHeight
            : top;
    };
  }

  return {
    sync,
    reset,
    handleClick,
    handleSubmit,
    handleInput,
    composition,
    deferRender,
    preserveThread,
  };
}
