import {
  initialCollabState, isCollabView, toggleMention, mergeMessages, pairingCommand,
} from "./collab-model.js";

/** SuperAgent collaboration controller: rooms/agents/dm over the real API,
 * SSE live updates with polling fallback (HUB-SUPER-006). */
export function createCollabController({ state, api, render, toast, go }) {
  state.collab = initialCollabState();
  const c = state.collab;
  let source = null;
  let pollTimer = null;
  let countdownTimer = null;
  let loading = null;

  const active = () => isCollabView(state.view) && state.mode !== "demo";

  async function loadMessages(roomId) {
    if (!roomId) return;
    const data = await api.superagentMessages(roomId);
    c.messagesByRoom[roomId] = mergeMessages(c.messagesByRoom[roomId], data.messages);
    if (Number.isSafeInteger(data.lastSeq)) c.lastSeq = Math.max(c.lastSeq, data.lastSeq);
  }

  async function load() {
    if (loading) return loading;
    c.loading = true;
    loading = (async () => {
      try {
        const [rooms, agents, runs] = await Promise.all([
          api.superagentRooms(), api.superagentAgents(), api.superagentRuns(),
        ]);
        c.rooms = rooms.rooms || [];
        c.agents = agents.agents || [];
        c.runs = runs.runs || [];
        c.selectedRoom ||= c.rooms.find((r) => r.type !== "dm")?.id || "";
        c.selectedDm ||= c.rooms.find((r) => r.type === "dm")?.id || "";
        await Promise.all([loadMessages(c.selectedRoom), loadMessages(c.selectedDm)]);
        c.loaded = true;
        c.error = "";
      } catch (error) {
        c.error = error?.message || "协作服务不可用";
        c.loaded = true;
      } finally {
        c.loading = false;
        loading = null;
        if (active()) render();
      }
    })();
    return loading;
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
        if ((data.events || []).length) await load();
      } catch { /* keep polling quietly */ }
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
    source.onopen = () => { c.stream = "live"; if (active()) render(); };
    source.onmessage = (event) => {
      try {
        const data = JSON.parse(event.data);
        if (Number.isSafeInteger(data.seq)) c.lastSeq = Math.max(c.lastSeq, data.seq);
      } catch { /* heartbeat comment */ }
      void load();
    };
    source.onerror = () => {
      source?.close();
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
    if (c.busy) return;
    c.busy = label;
    render();
    try {
      const result = await fn();
      await load();
      if (done) done(result);
    } catch (error) {
      toast(error?.message || "操作失败", "error");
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
      void loadMessages(id).then(render);
      render();
    } else if (action === "collab-dm-select") {
      c.selectedDm = id;
      void loadMessages(id).then(render);
      render();
    } else if (action === "collab-mention") {
      c.mentions = toggleMention(c.mentions, id);
      render();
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
          if (c.configAgent !== id) return;
          c.config = cfg.config;
          c.usage = usage.usage;
          render();
        })
        .catch((error) => toast(error?.message || "配置读取失败", "error"));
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
      const text = new FormData(form).get("text")?.toString().trim();
      if (!text) return true;
      const roomId = form.dataset.room;
      const mentions = [...c.mentions];
      void act("send", () => api.superagentPostMessage(roomId, { text, mentions }), () => {
        c.mentions = [];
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

  return { sync, handleClick, handleSubmit };
}
