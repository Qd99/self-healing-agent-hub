import { initialWorkspace97State } from "./workspace97-model.js";

/** Workspace #97 controller: drawer/convert/new + collab cost/online sync. */
export function createWorkspace97Controller({ state, api, render, toast, go, runMutation, refreshReport }) {
  state.workspace97 = initialWorkspace97State();
  const ws = state.workspace97;
  let syncing = false;

  async function sync() {
    if (!["overview", "tasks", "requirements"].includes(state.view)) return;
    if (state.mode === "demo" || !state.snapshot || state.authRequired) return;
    if (state.collab?.loaded || syncing) return;
    const collab = state.collab;
    syncing = true;
    try {
      const [agents, runs] = await Promise.all([
        api.superagentAgents(), api.superagentRuns(),
      ]);
      if (collab && state.collab === collab && !collab.loaded) {
        state.collab.agents = agents.agents || [];
        state.collab.runs = runs.runs || [];
        state.collab.loaded = true;
        render();
      }
    } catch { /* decision line falls back to engine counts */ }
    finally { syncing = false; }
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

  function createTask(title, priority) {
    if (state.mode !== "live") { toast("演示模式请用「发起巡检」创建模拟任务"); return; }
    void runMutation("trigger", () => api.triggerTask({
      title: title.slice(0, 160), type: "architecture-violation",
      priority, branch: state.snapshot.project.defaultBranch,
    }), {
      onSuccess() {
        ws.convertNumber = null; ws.newOpen = false;
        toast("已转成 Hub 任务", "success");
        go("tasks");
      },
      onError(error) { toast(error.message, "error"); },
    });
  }

  function handleClick(event, button) {
    const action = button?.dataset?.action || "";
    if (!action.startsWith("ws97-")) return false;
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
      ws.approvalTaskId = id; state.approvalComment = ""; state.approvalError = ""; render();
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
    if (form.id === "ws97-convert-form") {
      event.preventDefault();
      const number = Number(form.dataset.number);
      const item = state.workbench?.data?.items?.find((i) => i.number === number);
      if (!item) { toast("需求已不在当前页，请刷新后重试", "error"); return true; }
      createTask(`需求 #${number}：${item.title}`,
        String(new FormData(form).get("priority") || "medium"));
      return true;
    }
    if (form.id === "ws97-new-form") {
      event.preventDefault();
      const data = new FormData(form);
      const title = String(data.get("title") || "").trim();
      if (title) createTask(title, String(data.get("priority") || "medium"));
      return true;
    }
    return false;
  }

  return { sync, handleClick, handleSubmit, toggleReport, closeReport, onFullscreenChange };
}
