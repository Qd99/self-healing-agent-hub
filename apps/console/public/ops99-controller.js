import {
  activityCsv, findingTaskText, initialOps99State, isOps99View, opsActivityRows,
} from "./ops99-model.js";
import { DEFAULT_ACTIVITY_FILTERS } from "./administration-model.js";

/** Ops #99 controller: superagent usage/config, findings, dispatch, CSV. */
export function createOps99Controller({ state, api, render, toast }) {
  state.ops99 = initialOps99State();
  const o = state.ops99;
  let syncing = "";

  async function loadSuper() {
    const [agents, runs] = await Promise.all([api.superagentAgents(), api.superagentRuns()]);
    o.agents = agents.agents || [];
    o.runs = runs.runs || [];
    // Per-agent usage/config; one failure must not blank the whole page.
    await Promise.all(o.agents.map(async (agent) => {
      const [usage, config] = await Promise.allSettled([
        api.superagentUsage(agent.id), api.superagentModelConfig(agent.id),
      ]);
      o.usageByAgent[agent.id] = usage.status === "fulfilled" ? usage.value.usage : null;
      o.configByAgent[agent.id] = config.status === "fulfilled" ? config.value.config : null;
    }));
  }

  async function loadFindings() {
    const namespace = state.snapshot?.monitoring?.namespaces?.[0];
    if (!namespace) {
      o.findings = { items: [], enabled: false, total: 0 };
      o.findingsState = "ready";
      o.findingsError = "";
      return;
    }
    const data = await api.readMonitoringFindings({ namespace, page: 1 });
    o.findings = data;
    o.findingsState = "ready";
    o.findingsError = "";
  }

  async function sync(manual = false) {
    if (!isOps99View(state.view) || state.mode === "demo" || !state.snapshot || state.authRequired)
      return;
    if (syncing) return;
    const needSuper = ["metrics", "healing", "engines"].includes(state.view) &&
      (manual || o.superState === "idle" || o.superState === "error");
    const needFindings = state.view === "healing" &&
      (manual || o.findingsState === "idle" || o.findingsState === "error");
    if (!needSuper && !needFindings) return;
    syncing = state.view;
    if (needSuper) o.superState = "loading";
    if (needFindings) o.findingsState = "loading";
    render();
    try {
      if (needSuper) {
        await loadSuper();
        o.superState = "ready";
        o.superError = "";
      }
      if (needFindings) await loadFindings();
    } catch (error) {
      if (needSuper && o.superState === "loading") {
        o.superState = "error";
        o.superError = error.message || "读取失败";
      }
      if (needFindings && o.findingsState === "loading") {
        o.findingsState = "error";
        o.findingsError = error.message || "读取失败";
      }
    } finally {
      syncing = "";
      render();
    }
  }

  async function act(label, fn, done) {
    if (o.busy) return;
    o.busy = label;
    render();
    try {
      const result = await fn();
      if (done) done(result);
      o.superState = "idle";
      await sync(true);
    } catch (error) {
      toast(error?.message || "操作失败", "error");
    } finally {
      o.busy = "";
      render();
    }
  }

  function exportCsv() {
    const filters = { ...DEFAULT_ACTIVITY_FILTERS, ...state.activityFilters };
    const rows = opsActivityRows(state.snapshot, filters, o.actor, o.actionKind);
    if (!rows.length) return toast("当前筛选下没有可导出的记录。");
    const blob = new Blob([activityCsv(rows)], { type: "text/csv;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = url;
    link.download = `heal-activity-${state.mode}-${new Date().toISOString().slice(0, 10)}.csv`;
    link.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
    toast(`已导出当前筛选的 ${rows.length} 条记录（CSV）。`);
  }

  function handleClick(event, button) {
    const action = button?.dataset?.action || "";
    if (!action.startsWith("ops99-")) return false;
    const id = button.dataset.id || "";
    const value = button.dataset.value || "";
    if (action === "ops99-range") o.rangeDays = [1, 7, 30].includes(Number(value)) ? Number(value) : 7;
    else if (action === "ops99-finding-filter") o.findingFilter = value || "all";
    else if (action === "ops99-finding") { o.findingId = id; o.dispatchNote = ""; }
    else if (action === "ops99-finding-close") o.findingId = "";
    else if (action === "ops99-actor") o.actor = value || "all";
    else if (action === "ops99-action-kind") o.actionKind = value || "all";
    else if (action === "ops99-activity") o.activityId = id;
    else if (action === "ops99-activity-close") o.activityId = "";
    else if (action === "ops99-export-csv") { exportCsv(); return true; }
    else if (action === "ops99-config-open") {
      o.configAgent = id;
      o.configState = "loading";
      o.configError = "";
      render();
      void Promise.all([api.superagentModelConfig(id), api.superagentUsage(id)])
        .then(([cfg, usage]) => {
          if (o.configAgent !== id) return;
          o.configByAgent[id] = cfg.config;
          o.usageByAgent[id] = usage.usage;
          o.configState = "ready";
          render();
        })
        .catch((error) => {
          o.configState = "error";
          o.configError = error?.message || "配置读取失败";
          render();
        });
      return true;
    } else if (action === "ops99-config-close") o.configAgent = "";
    else if (action === "ops99-key-rotate") {
      const key = document.querySelector('#ops99-config-form [name="apiKey"]')?.value?.trim();
      if (!key) toast("先在 API Key 输入框填新 Key 再轮换", "error");
      else void act("rotate", () => api.superagentRotateKey(id, { apiKey: key }),
        () => toast("Key 已轮换", "success"));
      return true;
    } else if (action === "ops99-key-revoke") {
      if (window.confirm("撤销 Key 后该 Agent 停派活，确定？"))
        void act("revoke-key", () => api.superagentRevokeKey(id),
          () => toast("Key 已撤销", "success"));
      return true;
    }
    render();
    return true;
  }

  function handleSubmit(event) {
    const form = event.target;
    if (form.id === "ops99-dispatch-form") {
      event.preventDefault();
      const row = (o.findings?.items || []).find((item) => item.id === form.dataset.id);
      const agentId = new FormData(form).get("agentId")?.toString() || "";
      if (!row || !agentId) return true;
      o.dispatchAgent = agentId;
      void act("dispatch",
        () => api.superagentCreateRun({ agentId, task: findingTaskText(row) }),
        (result) => {
          o.dispatchNote = `已派活，Run ${result.run?.id || ""} ${result.run?.status || "queued"}。`;
          toast("已派给 Agent", "success");
        });
      return true;
    }
    if (form.id === "ops99-config-form") {
      event.preventDefault();
      const data = new FormData(form);
      const num = (name) => {
        const v = data.get(name)?.toString().trim();
        return v ? Number(v) : null;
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
