import {
  activityCsv, activityFacets, checkOpsAlerts, findingTaskText, initialOps99State, isOps99View, opsActivityRows,
} from "./ops99-model.js";
import { DEFAULT_ACTIVITY_FILTERS, exportActivitiesJSON } from "./administration-model.js";
import { checkFindings } from "./monitoring-findings.js";
import { createWorkspaceContext } from "./workspace97-controller.js";
import { createRepairPolicyUI } from "./repair-policy-ui.js";
import { createProtectedPathsUI } from "./protected-paths-ui.js";
import { modelConfigBody } from "./collab-model.js";

export function createOps99Controller(options) {
  const { state, api, render, toast } = options;
  const namespace = () => get().namespace || state.snapshot?.monitoring?.namespaces?.[0];
  const context = createWorkspaceContext(options, "ops99", () => {
    const o = initialOps99State();
    if (state.consoleRoute?.view === "metrics") {
      o.rangeDays = state.consoleRoute.costDays;
      if (state.consoleRoute.workbench?.tab && state.consoleRoute.workbench.tab !== "metrics") o.metricsTab = "monitor";
    }
    return o;
  }, s => JSON.stringify([s.snapshot?.monitoring?.namespaces, s.snapshot?.project?.defaultBranch]));
  const { reset, get, isCurrent, handleError, watch } = context;
  const repairPolicy = createRepairPolicyUI(options, context);
  const protectedPaths = createProtectedPathsUI(options, context);
  let configRequest = 0;
  let findingsRequest = 0;
  let alertsRequest = 0;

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
    const ns = namespace();
    if (!ns) throw new Error("未配置可读取的命名空间。");
    const page = o.findingPage;
    const request = ++findingsRequest;
    const data = await watch(o, api.readMonitoringFindings({ namespace: ns, page }));
    if (!isCurrent(o) || request !== findingsRequest) return;
    checkFindings(data, state.snapshot.project.id, ns, page);
    o.findings = data;
    o.findingsState = "ready";
    o.findingsError = "";
  }

  async function loadAlerts(o) {
    const ns = namespace();
    if (!ns) throw new Error("未配置可读取的命名空间。");
    const request = ++alertsRequest;
    const [rules, alerts] = await Promise.all([
      watch(o, api.readWorkbench("alert-rules", { namespace: ns })),
      watch(o, api.readWorkbench("alerts", { namespace: ns })),
    ]);
    if (!isCurrent(o) || request !== alertsRequest) return;
    o.alertRules = checkOpsAlerts(rules, ns);
    o.activeAlerts = checkOpsAlerts(alerts, ns);
    o.alertState = "ready";
    o.alertError = "";
  }

  async function syncOps(manual = false) {
    const o = get();
    if (!isCurrent(o) || !isOps99View(state.view)) return;
    if (state.view === "metrics" && state.consoleRoute?.view === "metrics" && o.metricsRoute !== state.consoleRoute) {
      o.metricsRoute = state.consoleRoute;
      if (state.consoleRoute.workbench?.tab && state.consoleRoute.workbench.tab !== "metrics" && o.metricsTab !== "monitor") {
        o.metricsTab = "monitor"; render();
      }
    }
    const needSuper = ["metrics", "healing", "engines"].includes(state.view) &&
      o.superState !== "loading" && (manual || o.superState === "idle");
    const needFindings = state.view === "healing" &&
      o.findingsState !== "loading" && (manual || o.findingsState === "idle");
    const needAlerts = state.view === "healing" && o.healingTab === "alerts" &&
      o.alertState !== "loading" && (manual || o.alertState === "idle");
    if (!needSuper && !needFindings && !needAlerts) return;
    if (needSuper) o.superState = "loading";
    if (needFindings) o.findingsState = "loading";
    if (needAlerts) o.alertState = "loading";
    render();
    const selectedNamespace = namespace();
    const selectedPage = o.findingPage;
    const jobs = [
      [needSuper, "super", async () => { await loadSuper(o); if (isCurrent(o)) { o.superState = "ready"; o.superError = ""; } }],
      [needFindings, "findings", () => loadFindings(o)],
      [needAlerts, "alert", () => loadAlerts(o)],
    ].filter(([needed]) => needed);
    await Promise.all(jobs.map(async ([, key, read]) => {
      const pending = read();
      const request = key === "findings" ? findingsRequest : alertsRequest;
      try { await pending; }
      catch (error) {
        handleError(o, error, () => {
          if ((key === "findings" && request !== findingsRequest) ||
              (key === "alert" && request !== alertsRequest)) return;
          if (key !== "super" && (namespace() !== selectedNamespace ||
              (key === "findings" && o.findingPage !== selectedPage))) return;
          o[key + "State"] = "error";
          o[key + "Error"] = error.message || "读取失败";
          if (key === "findings") { o.findings = null; o.findingId = ""; }
          if (key === "alert") { o.alertRules = null; o.activeAlerts = null; }
        });
      }
      if (isCurrent(o)) render();
    }));
  }

  async function sync(manual = false) {
    await Promise.all([syncOps(manual), repairPolicy.sync(manual)]);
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

  function exportActivity(o, format = "csv") {
    if (!isCurrent(o)) return;
    const filters = { ...DEFAULT_ACTIVITY_FILTERS, ...state.activityFilters };
    const rows = opsActivityRows(state.snapshot, filters, o.actor, o.actionKind);
    if (!rows.length) return toast("当前筛选下没有可导出的记录。");
    const contents = format === "csv" ? activityCsv(rows) : exportActivitiesJSON({ ...state.snapshot, activity: rows });
    const blob = new Blob([contents], { type: format === "csv" ? "text/csv;charset=utf-8" : "application/json;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = url;
    link.download = `heal-activity-${state.mode}-${new Date().toISOString().slice(0, 10)}.${format}`;
    link.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
    toast(`已导出当前筛选的 ${rows.length} 条记录（${format.toUpperCase()}）。`);
  }

  async function openConfig(o, id) {
    if (!id || !isCurrent(o)) return;
    const request = ++configRequest;
    const selected = () => isCurrent(o) && o.configAgent === id && request === configRequest;
    o.configAgent = id;
    o.configToken = String(request);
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
      handleError(o, error, () => {
        if (!selected()) return;
        o.configState = "error";
        o.configError = error?.message || "配置读取失败";
      });
    }
    render();
  }

  const writable = o => isCurrent(o) && !state.pendingAction && state.snapshot?.storage?.status !== "read-only";
  const editable = (o, id) => writable(o) && o.configAgent === id && o.configState === "ready";

  function handleClick(event, button) {
    const action = button?.dataset?.action || "";
    if (state.view === "activity" && ["administration-export", "export"].includes(action)) {
      if (!button.disabled && button.isConnected !== false) exportActivity(get(), "json");
      event.preventDefault?.();
      return true;
    }
    if (!action.startsWith("ops99-")) return false;
    if (button.disabled || button.isConnected === false) return true;
    const o = get();
    const id = button.dataset.id || "";
    const value = button.dataset.value || "";
    if (action === "ops99-metrics-tab" && ["cost", "monitor"].includes(value)) o.metricsTab = value;
    else if (action === "ops99-healing-tab" && ["incidents", "postmortem", "alerts", "policy"].includes(value)) {
      o.healingTab = value; void sync();
    }
    else if (action === "ops99-engines-tab" && ["rules", "pool", "limits", "policy"].includes(value)) o.enginesTab = value;
    else if (action === "ops99-repair-refresh") { void repairPolicy.sync(true); return true; }
    else if (action === "ops99-namespace" || action === "ops99-finding-page") {
      if (!isCurrent(o)) return true;
      if (action === "ops99-namespace") {
        if (!state.snapshot.monitoring.namespaces.includes(value)) return true;
        o.namespace = value; o.findingPage = 1;
        alertsRequest++; o.alertState = "idle"; o.alertRules = null; o.activeAlerts = null;
      } else {
        const page = Number(value);
        if (!Number.isSafeInteger(page) || page < 1 || page > Math.max(1, Math.ceil((o.findings?.total || 0) / 15))) return true;
        o.findingPage = page;
      }
      findingsRequest++; o.findings = null; o.findingsState = "idle"; o.findingId = ""; o.dispatchNote = "";
      void sync();
    }
    else if (action === "ops99-refresh") { void sync(true); return true; }
    else if (action === "ops99-range") o.rangeDays = [1, 7, 30].includes(Number(value)) ? Number(value) : 7;
    else if (action === "ops99-cost-view" && ["chart", "table"].includes(value)) o.costView = value;
    else if (action === "ops99-finding-filter") o.findingFilter = value || "all";
    else if (action === "ops99-finding") { o.findingId = id; o.dispatchNote = ""; }
    else if (action === "ops99-finding-close") o.findingId = "";
    else if (action === "ops99-activity-reset") { o.actor = "all"; o.actionKind = "all"; state.activityPage = 1; }
    else if (action === "ops99-activity") o.activityId = id;
    else if (action === "ops99-activity-close") o.activityId = "";
    else if (action === "ops99-export-csv" || action === "ops99-export-json") { exportActivity(o, action.endsWith("json") ? "json" : "csv"); return true; }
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
    if (protectedPaths.handleSubmit(event)) return true;
    if (repairPolicy.handleSubmit(event)) return true;
    const form = event.target;
    const o = get();
    if (form.id === "ops99-activity-filters") {
      event.preventDefault();
      if (form.isConnected === false || !isCurrent(o)) return true;
      const data = new FormData(form);
      const facets = activityFacets(state.snapshot);
      const actor = data.get("actor"), actionKind = data.get("actionKind");
      o.actor = facets.actors.includes(actor) ? actor : "all";
      o.actionKind = facets.actions.includes(actionKind) ? actionKind : "all";
      state.activityPage = 1; render();
      return true;
    }
    if (form.id === "ops99-dispatch-form") {
      event.preventDefault();
      if (form.isConnected === false || !writable(o) || o.findingsState !== "ready" || o.findingId !== form.dataset.id) return true;
      const row = (o.findings?.items || []).find((item) => item.id === form.dataset.id);
      const data = new FormData(form);
      const agentId = data.get("agentId")?.toString() || "";
      if (!row || row.status !== "firing" || row.taskId || !data.get("confirm") ||
          row.namespace !== namespace() || !o.agents.some(agent => agent.id === agentId && agent.status !== "offline")) return true;
      o.dispatchAgent = agentId;
      void act(o, "dispatch",
        async () => {
          const result = await api.superagentCreateRun({ agentId, task: findingTaskText(row) });
          if (!result?.run || typeof result.run.id !== "string" || !result.run.id ||
              result.run.agentId !== agentId || result.run.status !== "queued")
            throw new Error("诊断 Run 回执尚未确认，请先到 Agents 页核对，勿重复派活。");
          return result;
        },
        (result) => {
          if (o.findingId !== row.id) return;
          o.dispatchNote = `诊断 Run ${result.run?.id || ""} · ${result.run?.status || "状态待核对"}。此回执不表示已关联修复或告警恢复。`;
          toast("已创建诊断 Run", "success");
        });
      return true;
    }
    if (form.id === "ops99-config-form") {
      event.preventDefault();
      if (form.isConnected === false || !editable(o, form.dataset.agent) ||
          !o.configToken || form.dataset.token !== o.configToken) return true;
      const cfg = o.configByAgent[form.dataset.agent];
      if (!cfg || cfg.agentId !== form.dataset.agent ||
          !["provider", "model", "budgetPerRun", "budgetDaily"].every(name => Object.hasOwn(cfg, name)) ||
          typeof cfg.freeTier !== "boolean" || !cfg.params ||
          !["temperature", "contextLimit", "toolPermissions"].every(name => Object.hasOwn(cfg.params, name)) ||
          !Array.isArray(cfg.params.toolPermissions)) {
        toast("完整模型配置尚未读取，请重新打开配置后再保存", "error");
        return true;
      }
      const data = new FormData(form);
      let body;
      try { body = { ...modelConfigBody(data), params: cfg.params, freeTier: cfg.freeTier }; }
      catch (error) { toast(error.message, "error"); return true; }
      void act(o, "config", () => api.superagentPutModelConfig(form.dataset.agent, body),
        () => toast("模型配置已保存", "success"));
      return true;
    }
    return false;
  }

  return { reset, sync, handleClick, handleSubmit };
}
