import {
  bindWorkspace, currentWorkspace, initialWorkspace97State, liveWorkspace, workspaceSummary,
} from "./workspace97-model.js";
import { conversionIssue } from "./requirement-pool.js";
import { taskPriorities, taskTypes } from "./v20/api/contract.generated.js";
import { createTaskIssueReader } from "./task-issue.js";
import { workbenchScope } from "./workbench-model.js";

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

  function selectConversion(ws, item) {
    ws.convertNumber = item?.number ?? null;
    ws.convertTitle = item?.title;
    ws.convertType = "";
    ws.convertPriority = "medium";
  }

  function formIssue(ws, form) {
    const number = Number(form.dataset.number);
    if (form.isConnected === false || !isCurrent(ws) || ws.convertNumber !== number) return null;
    const item = conversionIssue(state, number);
    return item && item.title === ws.convertTitle ? item : null;
  }

  function handleChange({ target }) {
    const { form, name, value } = target;
    if (target.id === "wb-req-sort") {
      const w = state.workbench;
      if (target.isConnected === false || state.view !== "requirements" ||
          w?.scope !== workbenchScope(state) || !["updated-desc", "priority-desc"].includes(value)) return true;
      w.reqSort = value;
      render();
      return true;
    }
    if (form?.id !== "ws97-convert-form") return false;
    const ws = get();
    if (!formIssue(ws, form)) return true;
    if (name === "type" && Object.hasOwn(taskTypes, value)) ws.convertType = value;
    if (name === "priority" && Object.hasOwn(taskPriorities, value)) ws.convertPriority = value;
    return true;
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
        selectConversion(ws, null); ws.newOpen = false;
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
    else if (action === "ws97-task-open") {
      if (button.isConnected === false) return true;
      if (ws.drawerTaskId !== id) ws.drawerTab = "detail";
      ws.drawerTaskId = id; render();
    }
    else if (action === "ws97-task-tab") {
      const tab = button.dataset.tab;
      if (button.isConnected === false || id !== ws.drawerTaskId ||
          !["detail", "history", "changes", "files"].includes(tab)) return true;
      ws.drawerTab = tab; render();
    }
    else if (action === "ws97-task-close") { ws.drawerTaskId = ""; render(); }
    else if (action === "ws97-approval-select") {
      ws.approvalTaskId = id;
      clearApproval();
      render();
    } else if (action === "ws97-requirement-convert") {
      if (button.isConnected === false || !isCurrent(ws) || !state.snapshot.capabilities?.trigger || state.pendingAction) return true;
      const item = conversionIssue(state, Number(id));
      if (!item) {
        toast("需求待确认，请刷新后重试", "error");
        return true;
      }
      if (ws.convertNumber !== item.number || ws.convertTitle !== item.title) selectConversion(ws, item);
      render();
    } else if (action === "ws97-requirement-convert-cancel") {
      selectConversion(ws, null); render();
    } else if (action === "ws97-requirement-reader") {
      const w = state.workbench;
      const open = ws.readerOpen || w?.mobileDetail || w?.issueEditing || w?.githubSyncOpen || w?.decisionDraft || w?.reviewDraft?.note;
      if (w?.scope === workbenchScope(state) && open) {
        if (w.issueEditing || w.decisionDraft || w.reviewDraft?.note) return true;
        w.mobileDetail = false;
        w.githubSyncOpen = false;
      }
      ws.readerOpen = !open;
      render();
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
      const item = formIssue(ws, form);
      if (!item) {
        toast("需求已变化或待确认，请刷新后重试", "error");
        return true;
      }
      const { number } = item;
      const { id: projectId, repo } = state.snapshot.project;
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

  return { reset, sync, syncIssues, handleClick, handleChange, handleSubmit, toggleReport, closeReport, onFullscreenChange };
}
