import {
  activityCsv, findingTaskText, initialOps99State, isOps99View, opsActivityRows,
} from "./ops99-model.js";
import { DEFAULT_ACTIVITY_FILTERS } from "./administration-model.js";
import { checkFindings } from "./monitoring-findings.js";
import { createWorkspaceContext } from "./workspace97-controller.js";

/** Ops #99 controller: superagent usage/config, findings, dispatch, CSV. */
export function createOps99Controller(options) {
  const { state, api, render, toast } = options;
  const namespace = (s) => s.snapshot?.monitoring?.namespaces?.[0];
  const { reset, get, isCurrent, handleError, watch } = createWorkspaceContext(options, "ops99", () => {
    const o = initialOps99State();
    if (state.consoleRoute?.view === "metrics") o.rangeDays = state.consoleRoute.costDays;
    return o;
  }, namespace);
  let configRequest = 0;

  async function loadSuper(o) {
    const [agents, runs] = await Promise.all([
      watch(o, api.superagentAgents()), watch(o, api.superagentRuns()),
    ]);
    if (!isCurrent(o)) return;
    o.agents = agents.agents || [];
    o.runs = runs.runs || [];
    // Per-agent usage/config; one failure must not blank the whole page.
    await Promise.all(o.agents.map(async (agent) => {
      const previous = o.configByAgent[agent.id];
      const [usage, config] = await Promise.allSettled([
        watch(o, api.superagentUsage(agent.id)), watch(o, api.superagentModelConfig(agent.id)),
      ]);
      if (!isCurrent(o) || previous !== o.configByAgent[agent.id]) return;
      o.usageByAgent[agent.id] = usage.status === "fulfilled" ? usage.value.usage : null;
      o.configByAgent[agent.id] = config.status === "fulfilled" ? config.value.config : null;
    }));
  }

  async function loadFindings(o) {
    const ns = namespace(state);
    const data = ns ? await api.readMonitoringFindings({ namespace: ns, page: 1 })
      : { items: [], enabled: false, total: 0 };
    if (!isCurrent(o)) return;
    if (ns) checkFindings(data, state.snapshot.project.id, ns, 1);
    o.findings = data;
    o.findingsState = "ready";
    o.findingsError = "";
  }

  async function sync(manual = false) {
    const o = get();
    if (!isCurrent(o) || !isOps99View(state.view)) return;
    if (o.superState === "loading" || o.findingsState === "loading") return;
    const needSuper = ["metrics", "healing", "engines"].includes(state.view) &&
      (manual || o.superState === "idle" || o.superState === "error");
    const needFindings = state.view === "healing" &&
      (manual || o.findingsState === "idle" || o.findingsState === "error");
    if (!needSuper && !needFindings) return;
    if (needSuper) o.superState = "loading";
    if (needFindings) o.findingsState = "loading";
    render();
    try {
      if (needSuper) {
        await loadSuper(o);
        if (!isCurrent(o)) return;
        o.superState = "ready";
        o.superError = "";
      }
      if (needFindings) await loadFindings(o);
    } catch (error) {
      handleError(o, error, () => {
        if (needSuper && o.superState === "loading") {
          o.superState = "error";
          o.superError = error.message || "读取失败";
        }
        if (needFindings && o.findingsState === "loading") {
          o.findingsState = "error";
          o.findingsError = error.message || "读取失败";
          o.findings = null;
          o.findingId = "";
        }
      });
    } finally {
      if (isCurrent(o)) render();
    }
  }

  async function act(o, label, fn, done) {
    if (o.busy || !isCurrent(o)) return;
    o.busy = label;
    render();
    try {
      const result = await fn();
      if (!isCurrent(o)) return;
      done(result);
      o.superState = "idle";
      await sync(true);
    } catch (error) {
      handleError(o, error, () => toast(error?.message || "操作失败", "error"));
    } finally {
      o.busy = "";
      if (isCurrent(o)) render();
    }
  }

  function exportCsv(o) {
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

  async function openConfig(o, id) {
    if (!id || !isCurrent(o)) return;
    const request = ++configRequest;
    const selected = () => isCurrent(o) && o.configAgent === id && request === configRequest;
    o.configAgent = id;
    o.configState = "loading";
    o.configError = "";
    render();
    try {
      const [cfg, usage] = await Promise.all([
        watch(o, api.superagentModelConfig(id)), watch(o, api.superagentUsage(id)),
      ]);
      if (!selected()) return;
      o.configByAgent[id] = cfg.config;
      o.usageByAgent[id] = usage.usage;
      o.configState = "ready";
    } catch (error) {
      if (!selected()) return;
      o.configState = "error";
      o.configError = error?.message || "配置读取失败";
    }
    render();
  }

  const editable = (o, id) => isCurrent(o) && o.configAgent === id && o.configState === "ready";

  function handleClick(event, button) {
    const action = button?.dataset?.action || "";
    if (!action.startsWith("ops99-")) return false;
    const o = get();
    const id = button.dataset.id || "";
    const value = button.dataset.value || "";
    if (action === "ops99-range") o.rangeDays = [1, 7, 30].includes(Number(value)) ? Number(value) : 7;
    else if (action === "ops99-cost-view" && ["chart", "table"].includes(value)) o.costView = value;
    else if (action === "ops99-monitor") {
      const panel = document.getElementById("ops99-monitor");
      panel.focus({ preventScroll: true });
      panel.scrollIntoView({ block: "start" });
      return true;
    } else if (action === "ops99-finding-filter") o.findingFilter = value || "all";
    else if (action === "ops99-finding") { o.findingId = id; o.dispatchNote = ""; }
    else if (action === "ops99-finding-close") o.findingId = "";
    else if (action === "ops99-actor") o.actor = value || "all";
    else if (action === "ops99-action-kind") o.actionKind = value || "all";
    else if (action === "ops99-activity") o.activityId = id;
    else if (action === "ops99-activity-close") o.activityId = "";
    else if (action === "ops99-export-csv") { exportCsv(o); return true; }
    else if (action === "ops99-config-open") {
      void openConfig(o, id);
      return true;
    } else if (action === "ops99-config-close") o.configAgent = "";
    else if (action === "ops99-key-rotate") {
      if (!editable(o, id)) return true;
      const key = document.querySelector('#ops99-config-form [name="apiKey"]')?.value?.trim();
      if (!key) toast("先在 API Key 输入框填新 Key 再轮换", "error");
      else void act(o, "rotate", () => api.superagentRotateKey(id, { apiKey: key }),
        () => toast("Key 已轮换", "success"));
      return true;
    } else if (action === "ops99-key-revoke") {
      if (!editable(o, id)) return true;
      if (window.confirm("撤销 Key 后该 Agent 停派活，确定？"))
        void act(o, "revoke-key", () => api.superagentRevokeKey(id),
          () => toast("Key 已撤销", "success"));
      return true;
    }
    render();
    return true;
  }

  function handleSubmit(event) {
    const form = event.target;
    const o = get();
    if (form.id === "ops99-dispatch-form") {
      event.preventDefault();
      if (!isCurrent(o) || o.findingId !== form.dataset.id) return true;
      const row = (o.findings?.items || []).find((item) => item.id === form.dataset.id);
      const agentId = new FormData(form).get("agentId")?.toString() || "";
      if (!row || !agentId) return true;
      o.dispatchAgent = agentId;
      void act(o, "dispatch",
        () => api.superagentCreateRun({ agentId, task: findingTaskText(row) }),
        (result) => {
          if (o.findingId !== row.id) return;
          o.dispatchNote = `已派活，Run ${result.run?.id || ""} ${result.run?.status || "queued"}。`;
          toast("已派给 Agent", "success");
        });
      return true;
    }
    if (form.id === "ops99-config-form") {
      event.preventDefault();
      if (!editable(o, form.dataset.agent)) return true;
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
      void act(o, "config", () => api.superagentPutModelConfig(form.dataset.agent, body),
        () => toast("模型配置已保存", "success"));
      return true;
    }
    return false;
  }

  return { reset, sync, handleClick, handleSubmit };
}
