import {
  initialCollabState, isCollabView, toggleMention, mergeMessages, pairingCommand,
} from "./collab-model.js";

/** SuperAgent collaboration controller: rooms/agents/dm over the real API,
 * SSE live updates with polling fallback (HUB-SUPER-006). */
export function createCollabController({ state, api, render, toast, go, requireAuthentication }) {
  state.collab = initialCollabState();
  const c = state.collab;
  let source = null;
  let pollTimer = null;
  let countdownTimer = null;
  let loading = null;

  const requests = new Map();
  let dirty = false;
  let pendingSeq = 0;
  let composing = null;
  let renderDeferred = false;
  const current = () => state.collab === c && !state.authRequired && !state.authPending && state.mode === "live";
  const active = () => current() && isCollabView(state.view);

  function expired(error) {
    if (error?.status !== 401) return false;
    if (current()) requireAuthentication(error);
    return true;
  }

  async function loadMessages(roomId) {
    if (!roomId) return true;
    const request = Symbol();
    requests.set(roomId, request);
    let since = c.messagesByRoom[roomId]?.at(-1)?.seq || 0;
    try {
      for (;;) {
        const { messages } = await api.superagentMessages(roomId, since);
        if (!current() || requests.get(roomId) !== request) return false;
        if (!Array.isArray(messages)) throw new Error("消息响应格式无效");
        c.messagesByRoom[roomId] = mergeMessages(c.messagesByRoom[roomId], messages);
        c.errorsByRoom.delete(roomId);
        if (messages.length < 500) return true;
        const next = messages.at(-1).seq;
        if (!Number.isSafeInteger(next) || next <= since) throw new Error("消息游标无效");
        since = next;
      }
    } catch (error) {
      if (!expired(error) && current() && requests.get(roomId) === request)
        c.errorsByRoom.set(roomId, error?.message || "消息读取失败");
      return false;
    }
  }

  async function load() {
    dirty = true;
    if (loading) return loading;
    c.loading = true;
    loading = (async () => {
      try {
        do {
          dirty = false;
          const through = pendingSeq;
          const [rooms, agents, runs] = await Promise.all([
            api.superagentRooms(), api.superagentAgents(), api.superagentRuns(),
          ]);
          if (!current()) return;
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
          if (results.every(Boolean)) c.lastSeq = through;
          if (dirty && active()) render();
        } while (dirty && active());
      } catch (error) {
        if (!expired(error) && current()) c.error = error?.message || "协作服务不可用";
      } finally {
        c.loading = false;
        loading = null;
        if (active()) render();
      }
    })();
    return loading;
  }

  function observe(seq) {
    if (!active() || !Number.isSafeInteger(seq) || seq <= c.lastSeq) return;
    if (loading && pendingSeq >= seq) return;
    pendingSeq = Math.max(pendingSeq, seq);
    void load();
  }

  function stopStream() {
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
    pollTimer = setInterval(async () => {
      if (!active()) return stopStream();
      try {
        const data = await api.superagentEvents(c.lastSeq);
        if (data.events?.length) observe(data.events.at(-1).seq);
      } catch (error) { expired(error); }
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
      if (active()) render();
    };
    // The Hub emits named SSEs. Each one invalidates the durable room, agent
    // and run reads. Commit the cursor only after those reads succeed.
    const receive = (event) => {
      if (source !== stream) return;
      try { observe(JSON.parse(event.data).seq); } catch { /* ignore malformed event */ }
    };
    for (const type of [
      "runtime.registered", "runtime.revoked", "agent.status", "run.created",
      "run.status", "run.progress", "approval.requested", "room.created",
      "room.message", "model.config_updated", "model.key_rotated", "model.key_revoked",
      "budget.rejected", "plan.created", "plan.node", "plan.completed", "plan.blocked",
    ]) source.addEventListener(type, receive);
    stream.onerror = () => {
      if (source !== stream) return;
      stream.close();
      source = null;
      if (active()) { startPolling(); render(); }
    };
  }

  function sync() {
    if (!active()) return stopStream();
    void load();
    startStream();
    if (state.view === "agents" && c.pairing && !countdownTimer)
      countdownTimer = setInterval(() => {
        if (state.view !== "agents") { clearInterval(countdownTimer); countdownTimer = null; return; }
        render();
      }, 1000);
  }

  async function act(label, fn, done) {
    if (c.busy || !active()) return;
    c.busy = label;
    render();
    try {
      const result = await fn();
      if (!current()) return;
      const refresh = load();
      // Sending is acknowledged by the POST. A busy event stream may keep
      // refreshing history while the user is already composing another message.
      if (label !== "send") await refresh;
      if (current() && done) done(result);
    } catch (error) {
      if (!expired(error) && active()) toast(error?.message || "操作失败", "error");
    } finally {
      c.busy = "";
      if (active()) render();
    }
  }

  function handleClick(event, button) {
    const action = button?.dataset?.action || "";
    if (!action.startsWith("collab-")) return false;
    const id = button.dataset.id || "";
    if (action === "collab-room-select") {
      c.selectedRoom = id;
      void loadMessages(id).then(() => { if (active()) render(); });
      render();
    } else if (action === "collab-dm-select") {
      c.selectedDm = id;
      void loadMessages(id).then(() => { if (active()) render(); });
      render();
    } else if (action === "collab-mention") {
      const room = button.closest("form").dataset.room;
      c.mentionsByRoom.set(room, toggleMention(c.mentionsByRoom.get(room), id));
      render();
    } else if (action === "collab-retry") {
      if (active()) void load();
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
        (r) => r.type === "dm" && (r.memberAgentIds || []).includes(id),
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
          if (!current() || c.configAgent !== id) return;
          c.config = cfg.config;
          c.usage = usage.usage;
          render();
        })
        .catch((error) => { if (!expired(error) && active()) toast(error?.message || "配置读取失败", "error"); });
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
      const draft = new FormData(form).get("text")?.toString() || "";
      if (!draft.trim() || !active()) return true;
      const roomId = form.dataset.room;
      const mentions = c.mentionsByRoom.get(roomId) || [];
      c.drafts.set(roomId, draft);
      void act("send", () => api.superagentPostMessage(roomId, { text: draft.trim(), mentions }), () => {
        if (c.drafts.get(roomId) === draft) c.drafts.delete(roomId);
        if (c.mentionsByRoom.get(roomId) === mentions) c.mentionsByRoom.delete(roomId);
      });
      return true;
    }
    if (form.id === "collab-config-form") {
      event.preventDefault();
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
    c.drafts.set(event.target.form.dataset.room, event.target.value);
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
        setTimeout(() => { if (active()) render(); }, 0);
      }
    }
  }

  function deferRender() {
    if (!active() || !composing?.isConnected || composing !== document.activeElement) return false;
    if (composing.form.dataset.room !== (state.view === "rooms" ? c.selectedRoom : c.selectedDm)) return false;
    renderDeferred = true;
    return true;
  }

  function preserveThread(app) {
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

  return { sync, reset: stopStream, handleClick, handleSubmit, handleInput, composition, deferRender, preserveThread };
}
