import {
  bindWorkspace, currentWorkspace, initialWorkspace97State, liveWorkspace, workspaceSummary,
} from "./workspace97-model.js";
import { workbenchScope } from "./workbench-model.js";
import { taskTypes } from "./v20/api/contract.generated.js";
import { createTaskIssueReader, matchesIssueSource, validIssueNumber } from "./task-issue.js";

// Each reset replaces the local state, even when the next login opens the same project.
export function createWorkspaceContext({ state, render, requireAuthentication }, name, initial, source) {
  function reset() {
    state[name] = bindWorkspace(state, initial(), source);
  }
  reset();

  function get() {
    if (!currentWorkspace(state, name)) reset();
    return state[name];
  }
  const isCurrent = (owner) => owner === get() && liveWorkspace(state);

  function handleError(owner, error, report) {
    if (!isCurrent(owner)) return;
    if (error?.status !== 401) return report?.(error);
    if (requireAuthentication) requireAuthentication(error);
    else {
      state.authRequired = true;
      state.authError = error.message;
    }
    if (state[name] === owner) reset();
    render();
  }

  // Observe each rejection, including a 401 after a sibling already failed.
  function watch(owner, request) {
    return Promise.resolve(request).catch((error) => {
      handleError(owner, error);
      throw error;
    });
  }

  return { reset, get, isCurrent, handleError, watch };
}

/** Workspace #97 controller: drawer/convert/new + collab cost/online sync. */
export function createWorkspace97Controller(options) {
  const { state, api, render, toast, go, runMutation, refreshReport } = options;
  function clearApproval() {
    state.approvalComment = "";
    state.approvalError = "";
  }
  const context = createWorkspaceContext(options, "workspace97", () => {
    clearApproval();
    return initialWorkspace97State();
  }, s => s.snapshot?.auth?.actor);
  const { reset, get, isCurrent, watch } = context;
  const syncIssues = createTaskIssueReader(options, context);

  async function sync() {
    const ws = get();
    if (!["overview", "tasks", "requirements"].includes(state.view)) return;
    if (!isCurrent(ws) || workspaceSummary(state) || ws.loading) return;
    ws.loading = true;
    try {
      const [agents, runs] = await Promise.all([
        watch(ws, api.superagentAgents()), watch(ws, api.superagentRuns()),
      ]);
      if (!isCurrent(ws)) return;
      ws.summary = { loaded: true, agents: agents.agents || [], runs: runs.runs || [] };
      render();
    } catch { /* decision line falls back to engine counts */ }
    finally { ws.loading = false; }
  }

  let requestedFullscreen = false;

  function closeReport() {
    state.reportScreen = false;
    state.pausedReport = null;
    if (requestedFullscreen && document.fullscreenElement === document.documentElement)
      void document.exitFullscreen().catch(() => {});
    requestedFullscreen = false;
  }

  function toggleReport() {
    if (state.reportScreen) {
      closeReport();
    } else {
      if (state.view !== "overview" || !state.snapshot || state.authRequired) return;
      state.reportScreen = true;
      state.mobileNav = false;
      if (!document.fullscreenElement && document.fullscreenEnabled) {
        requestedFullscreen = true;
        void document.documentElement.requestFullscreen().then(() => {
          if (!state.reportScreen && document.fullscreenElement === document.documentElement)
            void document.exitFullscreen().catch(() => {});
        }, () => { requestedFullscreen = false; });
      }
    }
    render();
    document.getElementById(state.reportScreen ? "report-close" : "report-open")?.focus();
  }

  function onFullscreenChange() {
    if (state.reportScreen && requestedFullscreen && !document.fullscreenElement) toggleReport();
  }

  function createTask(ws, title, data, issueBinding) {
    if (state.mode !== "live") { toast("演示模式请用「发起巡检」创建模拟任务"); return; }
    if (!isCurrent(ws) || !state.snapshot.capabilities?.trigger || state.pendingAction) return;
    const type = data.get("type");
    if (typeof type !== "string" || !Object.hasOwn(taskTypes, type)) {
      toast("请选择任务类型", "error");
      return;
    }
    const priority = String(data.get("priority") || "medium");
    const branch = state.snapshot.project.defaultBranch;
    void runMutation("trigger", () => api.triggerTask({
      title: title.slice(0, 160), type, priority, branch, ...(issueBinding && { issueBinding }),
    }), {
      isCurrent: () => isCurrent(ws),
      onSuccess() {
        if (!isCurrent(ws)) return false;
        ws.convertNumber = null; ws.newOpen = false;
        toast("已转成 Hub 任务", "success");
        go("tasks");
      },
      onError(error) { if (isCurrent(ws)) toast(error.message, "error"); },
    });
  }

  function handleClick(event, button) {
    const action = button?.dataset?.action || "";
    if (!action.startsWith("ws97-")) return false;
    const ws = get();
    const id = button.dataset.id || "";
    if (action === "ws97-report-screen") toggleReport();
    else if (action === "ws97-report-pause" && state.reportScreen) {
      if (state.pausedReport) {
        state.pausedReport = null;
        void refreshReport();
      } else {
        state.pausedReport = { snapshot: state.snapshot, reportTime: Date.now() };
      }
      render();
      globalThis.document?.getElementById("report-pause")?.focus();
    }
    else if (action === "ws97-task-open") { ws.drawerTaskId = id; render(); }
    else if (action === "ws97-task-close") { ws.drawerTaskId = ""; render(); }
    else if (action === "ws97-approval-select") {
      ws.approvalTaskId = id;
      clearApproval();
      render();
    } else if (action === "ws97-requirement-convert") {
      ws.convertNumber = Number(id); render();
    } else if (action === "ws97-requirement-convert-cancel") {
      ws.convertNumber = null; render();
    } else if (action === "ws97-requirement-new") {
      ws.newOpen = !ws.newOpen; render();
    }
    return true;
  }

  function handleSubmit(event) {
    const form = event.target;
    const ws = get();
    if (form.id === "ws97-convert-form") {
      event.preventDefault();
      const number = Number(form.dataset.number);
      const w = state.workbench;
      if (!isCurrent(ws) || ws.convertNumber !== number || state.view !== "requirements" || w?.view !== state.view ||
          w.scope !== workbenchScope(state) || w.tab !== "github-issues") return true;
      const item = w.data?.items?.find((i) => i.number === number);
      const { id: projectId, repo } = state.snapshot.project;
      if (!item || !validIssueNumber(number) || !matchesIssueSource(w.data, repo)) {
        toast("需求已不在当前页，请刷新后重试", "error");
        return true;
      }
      createTask(ws, `需求 #${number}：${item.title}`, new FormData(form), { projectId, repo, number });
      return true;
    }
    if (form.id === "ws97-new-form") {
      event.preventDefault();
      if (!ws.newOpen || state.view !== "requirements") return true;
      const data = new FormData(form);
      const title = String(data.get("title") || "").trim();
      if (title) createTask(ws, title, data);
      return true;
    }
    return false;
  }

  return { reset, sync, syncIssues, handleClick, handleSubmit, toggleReport, closeReport, onFullscreenChange };
}
