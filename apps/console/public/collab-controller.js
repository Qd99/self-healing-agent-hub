import {
  initialCollabState, isCollabView, toggleMention, mergeMessages, pairingCommand,
  isDmMember, mentionableAgents,
} from "./collab-model.js";

/** SuperAgent collaboration controller: rooms/agents/dm over the real API,
 * SSE live updates with polling fallback (HUB-SUPER-006). */
export function createCollabController({ state, api, render, toast, go, requireAuthentication }) {
  let c = state.collab = initialCollabState(state.snapshot);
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

  const authorized = () => !state.authRequired && !state.authPending && state.mode === "live";
  const current = (owner = c) => state.collab === owner && authorized() && owner.matchesSnapshot(state.snapshot);
  const active = (owner = c) => current(owner) && state.pendingAction !== "session-logout" && isCollabView(state.view);
  const selected = () => state.view === "rooms" ? c.selectedRoom : state.view === "dm" ? c.selectedDm : "";
  const redraw = () => { if (active() && !deferRender()) render(); };

  function reset() {
    stopStream();
    requests.clear();
    loading = null;
    dirty = false;
    pendingSeq = 0;
    sentDraftRoom = "";
    if (state.collab === c) c = state.collab = initialCollabState(state.snapshot);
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
    let since = history ? history.at(-1)?.seq ?? 0 : undefined;
    try {
      for (;;) {
        const { messages } = await api.superagentMessages(roomId, since);
        if (!latest()) return false;
        if (!Array.isArray(messages)) throw new Error("消息响应格式无效");
        const next = messages.at(-1)?.seq;
        if (messages.length >= 500 && (!Number.isSafeInteger(next) || next <= (since ?? 0)))
          throw new Error("消息游标无效");
        c.messagesByRoom[roomId] = mergeMessages(c.messagesByRoom[roomId], messages);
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
            api.superagentRooms(), api.superagentAgents(), api.superagentRuns(),
          ]);
          if (!current(owner)) return;
          if (![rooms?.rooms, agents?.agents, runs?.runs].every(Array.isArray))
            throw new Error("协作响应格式无效");
          c.rooms = rooms.rooms;
          c.agents = agents.agents;
          c.runs = runs.runs;
          c.loaded = c.roomsLoaded = true;
          c.error = "";
          if (!c.rooms.some((r) => r.id === c.selectedRoom && r.type !== "dm"))
            c.selectedRoom = c.rooms.find((r) => r.type !== "dm")?.id || "";
          if (!c.rooms.some((r) => r.id === c.selectedDm && r.type === "dm"))
            c.selectedDm = c.rooms.find((r) => r.type === "dm")?.id || "";
          const results = await Promise.all([loadMessages(c.selectedRoom), loadMessages(c.selectedDm)]);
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
    const timer = pollTimer = setInterval(async () => {
      if (timer !== pollTimer) return;
      if (!active()) return stopStream();
      try {
        const data = await api.superagentEvents(c.lastSeq);
        if (timer === pollTimer && data.events?.length) observe(data.events.at(-1).seq);
      } catch (error) { if (timer === pollTimer) expired(error, owner); }
    }, 5000);
  }

  function startStream() {
    if (source || pollTimer) return;
    if (typeof EventSource === "undefined") return startPolling();
    try {
      source = new EventSource(`/api/healing/superagent/events/stream?since=${c.lastSeq}`);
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
      try { observe(JSON.parse(event.data).seq); } catch { /* ignore malformed event */ }
    };
    stream.onmessage = receive;
    for (const type of [
      "runtime.registered", "runtime.revoked", "agent.status", "run.created",
      "run.status", "run.progress", "approval.requested", "room.created",
      "room.message", "model.config_updated", "model.key_rotated", "model.key_revoked",
      "budget.rejected", "plan.created", "plan.node", "plan.completed", "plan.blocked",
    ]) stream.addEventListener(type, receive);
    stream.onerror = () => {
      if (source !== stream) return;
      stream.close();
      source = null;
      if (active()) { startPolling(); redraw(); }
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
      for (const type of ["compositionstart", "compositionend", "focusout"])
        document.addEventListener(type, composition, options);
    }
    void load();
    startStream();
    if (state.view === "agents" && c.pairing && !countdownTimer)
      countdownTimer = setInterval(() => {
        if (!active() || state.view !== "agents") { clearInterval(countdownTimer); countdownTimer = null; return; }
        render();
      }, 1000);
  }

  async function act(label, fn, done) {
    if (c.busy || !active()) return;
    const owner = c;
    c.busy = label;
    render();
    try {
      const result = await fn();
      if (!current(owner)) return;
      const refresh = load();
      // Sending is acknowledged by the POST. A busy event stream may keep
      // refreshing history while the user is already composing another message.
      if (label !== "send") await refresh;
      if (current(owner) && done) done(result);
    } catch (error) {
      if (active(owner) && !expired(error, owner)) toast(error?.message || "操作失败", "error");
    } finally {
      owner.busy = "";
      if (active(owner)) redraw();
    }
  }

  function composerRoom(form) {
    if (!active() || !form || form.isConnected === false || form.dataset.room !== selected()) return;
    return c.rooms.find((r) => r.id === form.dataset.room && (r.type === "dm") === (state.view === "dm"));
  }

  function handleClick(event, button) {
    const action = button?.dataset?.action || "";
    if (!action.startsWith("collab-")) return false;
    if (!active()) return true;
    const owner = c;
    const id = button.dataset.id || "";
    if (action === "collab-room-select" || action === "collab-dm-select") {
      const dm = action === "collab-dm-select";
      if (state.view !== (dm ? "dm" : "rooms") || !c.rooms.some((r) => r.id === id && (r.type === "dm") === dm))
        return true;
      if (dm) c.selectedDm = id;
      else c.selectedRoom = id;
      void loadMessages(id).then(() => { if (current(owner) && selected() === id) redraw(); });
      render();
    } else if (action === "collab-mention") {
      const room = composerRoom(button.form || button.closest?.("form"));
      if (!room || !mentionableAgents(c, room).some((a) => a.id === id)) return true;
      c.mentionsByRoom.set(room.id, toggleMention(c.mentionsByRoom.get(room.id), id));
      render();
    } else if (action === "collab-retry") {
      void load();
    } else if (action === "collab-agent-open") {
      c.selectedAgent = id;
      render();
    } else if (action === "collab-agent-close") {
      c.selectedAgent = "";
      render();
    } else if (action === "collab-pairing-create") {
      void act("pairing", () => api.superagentPairingCode({}), (result) => {
        c.pairing = result;
        sync();
        toast("配对码已生成，15 分钟内单次有效", "success");
      });
    } else if (action === "collab-pairing-copy") {
      const cmd = pairingCommand(c.pairing?.pairingCode || "", location.origin);
      const done = () => toast("命令已复制", "success");
      if (navigator.clipboard?.writeText) navigator.clipboard.writeText(cmd).then(done, () => toast(cmd));
      else toast(cmd);
    } else if (action === "collab-revoke") {
      if (window.confirm("撤销配对后该机器立即离线，确定？"))
        void act("revoke", () => api.superagentRevokeRuntime(id), () => toast("已撤销配对", "success"));
    } else if (action === "collab-dm-start") {
      const existing = c.rooms.find(
        (r) => r.type === "dm" && isDmMember(r, id),
      );
      if (existing) {
        c.selectedDm = existing.id;
        go("dm");
      } else {
        const agent = c.agents.find((a) => a.id === id);
        void act("dm", () => api.superagentCreateRoom({
          type: "dm", name: agent?.name || "私聊", memberAgentIds: [id],
        }), (result) => {
          c.selectedDm = result.room?.id || c.selectedDm;
          go("dm");
        });
      }
    } else if (action === "collab-config-open") {
      c.configAgent = id;
      c.config = null;
      c.usage = null;
      render();
      void Promise.all([api.superagentModelConfig(id), api.superagentUsage(id)])
        .then(([cfg, usage]) => {
          if (!current(owner) || c.configAgent !== id) return;
          c.config = cfg.config;
          c.usage = usage.usage;
          render();
        })
        .catch((error) => { if (active(owner) && c.configAgent === id && !expired(error, owner)) toast(error?.message || "配置读取失败", "error"); });
    } else if (action === "collab-config-close") {
      c.configAgent = "";
      render();
    } else if (action === "collab-key-rotate") {
      const key = document.querySelector('#collab-config-form [name="apiKey"]')?.value?.trim();
      if (!key) toast("先在 API Key 输入框填新 Key 再轮换", "error");
      else void act("rotate", () => api.superagentRotateKey(id, { apiKey: key }),
        () => toast("Key 已轮换", "success"));
    } else if (action === "collab-key-revoke") {
      if (window.confirm("撤销 Key 后该 Agent 停派活，确定？"))
        void act("revoke-key", () => api.superagentRevokeKey(id), () => toast("Key 已撤销", "success"));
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
      void act("send", () => api.superagentPostMessage(roomId, { text: draft.trim(), mentions }), () => {
        if (sentDraftRoom === roomId) c.drafts.delete(roomId);
        if (c.mentionsByRoom.get(roomId) === mentions) c.mentionsByRoom.delete(roomId);
      });
      return true;
    }
    if (form.id === "collab-config-form") {
      event.preventDefault();
      if (!active()) return true;
      const data = new FormData(form);
      const num = (name) => {
        const value = data.get(name)?.toString().trim();
        return value ? Number(value) : null;
      };
      const body = {
        provider: data.get("provider")?.toString().trim(),
        model: data.get("model")?.toString().trim(),
        budgetPerRun: num("budgetPerRun"),
        budgetDaily: num("budgetDaily"),
      };
      const key = data.get("apiKey")?.toString().trim();
      if (key) body.apiKey = key;
      void act("config", () => api.superagentPutModelConfig(form.dataset.agent, body),
        () => toast("模型配置已保存", "success"));
      return true;
    }
    return false;
  }

  function handleInput(event) {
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
        setTimeout(() => { if (current(owner)) redraw(); }, 0);
      }
    }
  }

  function deferRender() {
    if (!active() || !composing?.isConnected || composing !== document.activeElement) return false;
    if (composing.form.dataset.room !== selected()) return false;
    renderDeferred = true;
    return true;
  }

  function preserveThread(app) {
    if (!active() || !selected()) return;
    const old = app.querySelector(".collab-messages");
    const atEnd = !old || old.scrollHeight - old.clientHeight - old.scrollTop < 4;
    const top = old?.scrollTop;
    for (const item of old?.querySelectorAll("[data-progress]") || []) {
      if (item.open) c.openProgress.add(item.dataset.progress);
      else c.openProgress.delete(item.dataset.progress);
    }
    return () => {
      const thread = app.querySelector(".collab-messages");
      if (thread) thread.scrollTop = atEnd || thread.dataset.room !== old?.dataset.room ? thread.scrollHeight : top;
    };
  }

  return { sync, reset, handleClick, handleSubmit, handleInput, composition, deferRender, preserveThread };
}
