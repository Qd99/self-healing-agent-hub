import { parseConsoleRoute, consoleHref, linkedView, createFilterHistory } from "./console-route.js";
import { createPrototypeShell } from "./prototype-shell.js";
import { paintConsoleWithPanel } from "./grafana-frame.js";
import { expandedWidth, railWidth } from "./navigation.js";
import { visibleActivity } from "./v20/shared/activity-ledger.js";
import { createWorkbenchController } from "./workbench-controller.js";
import { createApiClient } from "./api-client.js";
import { createDemoSnapshot, applyDemoAction } from "./data.js";
import { createTaskController } from "./task-controller.js";
import { createAdministrationController } from "./administration-controller.js";
import { renderActivityDetail } from "./administration-views.js";
import { createMonitoringController } from "./monitoring-controller.js";
import { createCollabController } from "./collab-controller.js";
import { createWorkspace97Controller } from "./workspace97-controller.js";
import { paintDeliveryCanvas, rememberDeliveryPopover } from "./v20/app/delivery-canvas-paint.js";
import { changeDeliverySelection, createDeliveryCanvasController } from "./v20/app/delivery-canvas-controller.js";
import { createRnd98Controller } from "./rnd98-controller.js";
import { createOps99Controller } from "./ops99-controller.js";
import { createKr100Controller } from "./kr100-controller.js";
import { createAutoloopWorkspace } from "./autoloop-workspace.js";
import { createCiController } from "./ci-controller.js";
import { createJenkinsWorkspaceController } from "./jenkins-workspace-controller.js";
import { canImportJenkinsBuild } from "./jenkins-workspace-model.js";
import { createTracePipelines } from "./trace-pipelines.js";
import { installInteractionFeedback } from "./interaction.js";
import { uiStatus } from "./ui.js";
import { getApprovalFlow } from "./approvals.js";
import { firstPendingApprovalId, taskApprovalQueue } from "./approval-views.js";
import {
  pages,
  renderShell,
  renderTaskDetail,
  renderCreate,
  renderRuleDetail,
} from "./views.js";

const api = createApiClient();
const app = document.querySelector("#app");
const detailDialog = document.querySelector("#detail-dialog");
const createDialog = document.querySelector("#create-dialog");
const bulkDialog = document.querySelector("#bulk-dialog");
const mobileViewport = window.matchMedia("(max-width: 900px)");
const toastElement = document.querySelector("#toast");
const requestedMode =
  new URLSearchParams(location.search).get("demo") === "1"
    ? "demo"
    : document.querySelector('meta[name="console-default-mode"]').content;
const readTheme = () => {
  try {
    return localStorage.getItem("heal-theme") || "light";
  } catch {
    return "light";
  }
};
const readSidebar = () => {
  try {
    return localStorage.getItem("heal-sidebar-collapsed") === "1";
  } catch {
    return false;
  }
};
const readSidebarWidth = () => {
  try {
    const width = Number(localStorage.getItem("heal-sidebar-width"));
    return width >= 160 && width <= 360 ? width : null;
  } catch {
    return null;
  }
};
const chatFocusView = () => state.view === "rooms" || state.view === "dm";
const sidebarEffectivelyCollapsed = () => state.sidebarCollapsed;
const initialTrace = { traceSelected: "", traceTab: "waterfall", traceSpan: "",
  traceQuery: "", traceSpanQuery: "", traceStatus: "all", traceOnlyAnomaly: false, traceCollapsed: {} };
const initialApproval = {
  approvalTaskId: "",
  approvalNodeId: "",
  approvalTab: "flow",
  approvalFilter: "pending",
  approvalError: "",
  approvalComment: "",
};
const initialRoute = parseConsoleRoute(location.hash, pages);
const state = {
  ...initialTrace,
  view: initialRoute.view,
  consoleRoute: initialRoute,
  mode: requestedMode === "demo" ? "demo" : "live",
  presentation: document.documentElement?.dataset?.consoleUi === "v20" ? "v20" : "legacy",
  theme: readTheme() === "dark" ? "dark" : "light",
  snapshot: null,
  error: "",
  loading: true,
  refreshing: false,
  pendingAction: "",
  authRequired: false,
  authError: "",
  authPending: false,
  createDraft: null,
  createError: "",
  createMode: "task",
  jenkinsQuery: "",
  jenkinsStatus: "all",
  jenkinsPage: 1,
  jenkinsPageSize: 10,
  jenkinsWorkspace: null,
  ciImportDraft: null,
  ciImportError: "",
  ciImportResult: null,
  ciVerificationFeedback: null,
  overviewTab: "focus",
  reportScreen: false,
  days: 7,
  expandedTask: "",
  selectedTask: "",
  detailTab: "trace",
  reconciliationDraft: null,
  reconciliationError: "",
  reconciliationSuccess: "",
  mobileNav: false,
  sidebarCollapsed: readSidebar(),
  sidebarWidth: readSidebarWidth(),
  navExpandedInChat: false,
  ...initialApproval,
  approvalScope: "requirements",
  approvalProjectOnly: false,
  flowZoom: 1,
};
let demoSnapshot = null;
let abortController = null;
let loadSequence = 0;
let toastTimer;
let lastFocus = null;
const prototypeShell = createPrototypeShell({ state, pages, go, render });
installInteractionFeedback();
const taskController = createTaskController({
  state,
  render,
  toast,
  bulkDialog,
  setSnapshot,
  api,
  runMutation,
});
const administrationController = createAdministrationController({
  state,
  render,
  toast,
  openRule,
  openActivity,
  setSnapshot,
  api,
  runMutation,
});
const monitoringController = createMonitoringController({
  state,
  render,
  toast,
  api,
  runMutation,
});
const ciController = createCiController({
  state,
  api,
  runMutation,
  refreshWorkspace,
});
const tracePipelines = createTracePipelines({ state, api, render, requireAuthentication });
const jenkinsController = createJenkinsWorkspaceController({
  state, api, render: () => render(), requireAuthentication,
  focus: (id) => document.getElementById(id)?.focus({ preventScroll: true }),
});
const filterHistory = createFilterHistory(history);
const workbenchController = createWorkbenchController({
  go,
  restoreFilters: filterHistory.restore,
  state, api, render, runMutation, requireAuthentication: expireWorkspaceSession,
  refreshSnapshot: (options) => loadData(state.mode, options),
});
const collabController = createCollabController({ state, api, render, toast, requireAuthentication: expireWorkspaceSession, go });
const workspace97Controller = createWorkspace97Controller({ state, api, render, toast, requireAuthentication, go, runMutation,
  refreshReport: () => loadData(state.mode, { background: true }) });
document.addEventListener("fullscreenchange", workspace97Controller.onFullscreenChange);
const deliveryCanvas = createDeliveryCanvasController({
  read: (id, options) => api.readDeliveryEvidence(id, options),
  render: () => {
    state.deliveryCanvas = deliveryCanvas.state();
    if (state.view === "delivery") paintDeliveryCanvas(app, state.snapshot, state.deliveryCanvas);
  },
  onUnauthorized: error => { expireWorkspaceSession(error); render(); },
});
const rnd98Controller = createRnd98Controller({ state, api, render, toast, requireAuthentication, runMutation,
  onSelectRun: () => void workbenchController.sync() });
const ops99Controller = createOps99Controller({ state, api, render, toast, requireAuthentication, runMutation });
const kr100Controller = createKr100Controller({ state, api, render, toast, requireAuthentication });
const autoloopWorkspace = createAutoloopWorkspace({ state, api, render, requireAuthentication: expireWorkspaceSession });
let workspaceEpoch = 0;
function resetWorkspaceData() {
  prototypeShell.close();
  workspaceEpoch++;
  filterHistory.clear();
  Object.assign(state, initialApproval);
  state.aiDetailOpen = false;
  if (state.reportScreen) workspace97Controller.closeReport();
  deliveryCanvas.bind(null);
  jenkinsController.reset();
  workbenchController.reset();
  collabController.reset();
  workspace97Controller.reset();
  rnd98Controller.reset();
  ops99Controller.reset();
  kr100Controller.reset();
  autoloopWorkspace.reset();
  resetTrace();
}
restoreLinkedRoute(initialRoute);
app.addEventListener("toggle", event => {
  const panel = event.target;
  if (panel.isConnected && panel.dataset?.routePanel === state.view && state.consoleRoute.expanded !== panel.open) {
    state.consoleRoute.expanded = panel.open;
    saveLinkedRoute();
  }
  if (panel.isConnected && panel.matches(".rw-task-approval-entry"))
    state.workspace97.taskApprovalOpen = panel.open;
  workbenchController.handleToggle(event);
}, true);
for (const type of ["pointerdown", "compositionstart"])
  app.addEventListener(type, jenkinsController.holdPicker, true);
for (const type of ["pointerup", "pointercancel", "click", "change", "focusout", "compositionend", "keydown"])
  window.addEventListener(type, jenkinsController.finishPicker);
window.addEventListener("blur", jenkinsController.finishPicker);
const flowResizeObserver = typeof ResizeObserver === "function" ? new ResizeObserver((entries) => {
  for (const { target } of entries) fitFlowCanvas(target);
}) : null;

function fitFlowCanvas(canvas) {
  const space = canvas.querySelector(".af-canvas-space");
  if (!space) return;
  // Fit desktop workflows to the available pane; retain readable nodes on phones.
  const fit = Math.min(1, Math.max(0.75, (canvas.clientWidth - 16) / 930));
  space.style.setProperty("--af-fit", String(fit));
}

let panelOwner = null;
function render(manualRefresh = false) {
  if (jenkinsController.deferRender() || collabController.deferRender()) return;
  const active = document.activeElement;
  const focusId = active?.id;
  const selection =
    active && typeof active.selectionStart === "number"
      ? [active.selectionStart, active.selectionEnd]
      : null;
  const flowScroll =
    document.querySelector(".af-canvas-scroll")?.scrollLeft || 0;
  const inTrace = state.view === "trace";
  const traceFocus = inTrace && active?.closest?.(".trace-page");
  const scrollSelector = state.view === "jenkins"
    ? "#jenkins-job-results, #jenkins-log-output"
    : inTrace
    ? "[data-trace-scroll]"
    : state.view === "requirements" || (state.view === "approvals" && state.approvalScope === "requirements")
      ? "[data-requirement-scroll]"
      : null;
  const paneScroll = scrollSelector
    ? Array.from(
        app.querySelectorAll(scrollSelector),
        ({ id, dataset, scrollTop, scrollLeft }) => ({
          id,
          key: dataset?.requirementScroll ?? dataset?.jobQuery ?? dataset?.logKey,
          scrollTop,
          scrollLeft,
        }),
      )
    : [];
  if (
    inTrace &&
    !state.snapshot?.tasks.some(({ task }) => task.id === state.traceSelected)
  ) {
    resetTrace();
    state.traceSelected = state.snapshot?.tasks[0]?.task.id ?? "";
  }
  taskController.reconcile();
  administrationController.reconcile();
  monitoringController.reconcile();
  document.documentElement.dataset.theme = state.theme;
  document.documentElement.dataset.view = state.view;
  prototypeShell.track();
  if (state.reportScreen && (state.view !== "overview" || state.authRequired || !state.snapshot))
    workspace97Controller.closeReport();
  document.documentElement.dataset.reportScreen = String(state.reportScreen);
  if (!chatFocusView()) state.navExpandedInChat = false;
  const navCollapsed = sidebarEffectivelyCollapsed() && !mobileViewport.matches;
  applySidebarLayout(navCollapsed, state.sidebarWidth);
  state.consoleUpdated = api.consoleUpdated;
  const expandedBuildTasks = state.view === "overview"
    ? new Set(Array.from(app.querySelectorAll(".home-build-group[open] [data-id]"), (item) => item.dataset.id))
    : null;
  const restoreThread = chatFocusView() && collabController.preserveThread(app);
  deliveryCanvas.bind(state.view === "delivery" && state.mode === "live" && !state.error && !state.authRequired
    && state.snapshot?.auth?.required === true ? state.snapshot : null);
  state.deliveryCanvas = deliveryCanvas.state();
  const restoreDelivery = state.view === "delivery" && rememberDeliveryPopover(app);
  const nextPanelOwner = state.view === "metrics" && !state.authRequired && state.workbench?.embedPanelId
    ? state.workbench : null;
  const html = renderShell(expandedBuildTasks?.size ? { ...state, expandedBuildTasks } : state);
  paintConsoleWithPanel(app, html, nextPanelOwner !== null && nextPanelOwner === panelOwner);
  panelOwner = nextPanelOwner;
  if (state.aiDetailOpen) {
    const dialog = document.getElementById("ai-detail-dialog");
    if (dialog) dialog.showModal();
    else state.aiDetailOpen = false;
  }
  if (restoreDelivery) restoreDelivery();
  if (restoreThread) restoreThread();
  taskController.afterRender();
  workspace97Controller.syncIssues(app, manualRefresh);
  const mobileOpen = mobileViewport.matches && state.mobileNav;
  document.body.classList.toggle("nav-overlay-open", mobileOpen);
  const sidebar = document.querySelector(".sidebar"),
    shell = document.querySelector(".shell");
  shell.inert = mobileOpen;
  if (mobileOpen) {
    sidebar.setAttribute("role", "dialog");
    sidebar.setAttribute("aria-modal", "true");
  }

  const canvas = document.querySelector(".af-canvas-scroll");
  flowResizeObserver?.disconnect();
  if (canvas) {
    fitFlowCanvas(canvas);
    canvas.scrollLeft = flowScroll;
    flowResizeObserver?.observe(canvas);
  }
  for (const previous of paneScroll) {
    const replacement = document.getElementById(previous.id);
    if (replacement && (replacement.dataset?.requirementScroll ?? replacement.dataset?.jobQuery ?? replacement.dataset?.logKey) === previous.key) {
      replacement.scrollTop = previous.scrollTop;
      replacement.scrollLeft = previous.scrollLeft;
    }
  }
  if (state.view === "jenkins" && state.jenkinsWorkspace?.following) {
    const output = document.getElementById("jenkins-log-output");
    if (output) output.scrollTop = output.scrollHeight;
  }
  if (mobileViewport.matches) {
    const selected = ':is(.r98-chips, .o99-chips, .k100-chips) > [aria-pressed="true"]';
    for (const chip of app.querySelectorAll(selected)) {
      const row = chip.parentElement;
      if (row.scrollWidth <= row.clientWidth) continue;
      const bounds = row.getBoundingClientRect();
      const item = chip.getBoundingClientRect();
      if (item.left < bounds.left) row.scrollLeft += Math.floor(item.left - bounds.left);
      if (item.right > bounds.right) row.scrollLeft += Math.ceil(item.right - bounds.right);
    }
  }
  if (focusId && !active?.isConnected) {
    const replacement = document.getElementById(focusId) ?? (
      traceFocus
        ? document.querySelector('.trace-tabs [aria-pressed="true"]')
        : null
    );
    replacement?.focus({ preventScroll: true });
    if (selection && replacement?.setSelectionRange)
      try {
        replacement.setSelectionRange(...selection);
      } catch {}
  }
}
function toast(message, tone = "neutral") {
  clearTimeout(toastTimer);
  toastElement.innerHTML = uiStatus({
    label: message,
    tone,
    icon:
      tone === "success"
        ? "CircleCheck"
        : tone === "error"
          ? "CircleAlert"
          : "Info",
  });
  toastElement.classList.add("show");
  toastTimer = setTimeout(() => toastElement.classList.remove("show"), 3500);
}
function currentTask() {
  return state.snapshot?.tasks.find((t) => t.task.id === state.selectedTask);
}
function refreshDetail() {
  if (!detailDialog.open) return;
  const active = document.activeElement;
  const focused = detailDialog.contains(active) ? active : null;
  const scrollSelector = ".detail-content, .diff-lines, .log-lines";
  const scroll = [...detailDialog.querySelectorAll(scrollSelector)].map(
    (element) => [element.scrollTop, element.scrollLeft],
  );
  const receiptOpen = detailDialog.querySelector(".task-receipts")?.open;
  const ciDisclosures = [".ci-candidate", ".ci-contexts"].filter(
    (selector) => detailDialog.querySelector(selector)?.open,
  );
  const selection =
    focused && typeof focused.selectionStart === "number"
      ? [focused.selectionStart, focused.selectionEnd]
      : null;
  const item = currentTask();
  const rule = state.snapshot?.rules.find(
    (entry) => entry.id === state.selectedRule,
  );
  const activity = state.selectedActivity && visibleActivity(state.snapshot).find(
    (entry) => entry.id === state.selectedActivity,
  );
  if (item) detailDialog.innerHTML = renderTaskDetail(item, state);
  else if (rule) detailDialog.innerHTML = renderRuleDetail(rule, state);
  else if (activity)
    detailDialog.innerHTML = renderActivityDetail(activity, state);
  else if (state.selectedActivity) {
    state.selectedActivity = ""; detailDialog.innerHTML = ""; detailDialog.close(); return;
  }
  if (receiptOpen) {
    const receipts = detailDialog.querySelector(".task-receipts");
    if (receipts) receipts.open = true;
  }
  for (const selector of ciDisclosures) {
    const disclosure = detailDialog.querySelector(selector);
    if (disclosure) disclosure.open = true;
  }
  if (focused) {
    const replacement = [
      ...detailDialog.querySelectorAll(
        "[data-action],a[href],input,textarea,select,button,summary",
      ),
    ].find((element) =>
      focused.id
        ? element.id === focused.id
        : element.tagName === focused.tagName &&
          ["action", "tab", "command", "id"].every(
            (key) => element.dataset[key] === focused.dataset[key],
          ) &&
          element.getAttribute("href") === focused.getAttribute("href"),
    );
    replacement?.focus({ preventScroll: true });
    if (selection && replacement?.setSelectionRange)
      try {
        replacement.setSelectionRange(...selection);
      } catch {}
  }
  [...detailDialog.querySelectorAll(scrollSelector)].forEach(
    (element, index) => {
      if (!scroll[index]) return;
      [element.scrollTop, element.scrollLeft] = scroll[index];
    },
  );
}
function refreshCreate() {
  if (createDialog.open) createDialog.innerHTML = renderCreate(state);
}
function refreshWorkspace({ manualRefresh = false } = {}) {
  render(manualRefresh);
  refreshDetail();
  refreshCreate();
  void workbenchController.sync(["trace", "metrics"].includes(state.view) && manualRefresh);
  void tracePipelines.sync(manualRefresh);
  jenkinsController.sync(manualRefresh);
  collabController.sync();
  void workspace97Controller.sync();
  void rnd98Controller.sync(manualRefresh);
  void ops99Controller.sync(manualRefresh);
  void kr100Controller.sync(manualRefresh);
  return autoloopWorkspace.sync(manualRefresh);
}
function closeDetail() {
  if (detailDialog.open) detailDialog.close();
  state.selectedTask = "";
  state.selectedRule = "";
  state.selectedActivity = "";
  state.reconciliationDraft = null;
}
function closeCreate() {
  if (createDialog.open) createDialog.close();
}
function restoreFocus() {
  const replacement = lastFocus?.id ? document.getElementById(lastFocus.id) : null;
  if (lastFocus?.isConnected) lastFocus.focus();
  else if (replacement) replacement.focus({ preventScroll: true });
  else document.querySelector("#main-content")?.focus({ preventScroll: true });
}
detailDialog.addEventListener("close", () => {
  state.reconciliationDraft = null;
  restoreFocus();
});
createDialog.addEventListener("close", restoreFocus);
detailDialog.addEventListener("cancel", () => {
  state.selectedTask = "";
});

function openTask(id, tab = "trace") {
  const item = state.snapshot?.tasks.find((t) => t.task.id === id);
  if (!item) {
    toast("这项任务已不存在。");
    return;
  }
  state.selectedTask = id;
  state.reconciliationDraft = null;
  state.reconciliationError = "";
  state.reconciliationSuccess = "";
  state.ciVerificationFeedback = null;
  state.selectedRule = "";
  state.selectedActivity = "";
  state.detailTab = ["trace", "diff", "evidence", "logs"].includes(tab)
    ? tab
    : "trace";
  if (!detailDialog.open) lastFocus = document.activeElement;
  detailDialog.innerHTML = renderTaskDetail(item, state);
  if (!detailDialog.open) detailDialog.showModal();
  detailDialog.querySelector('[data-action="close-detail"]')?.focus();
}
function openRule(id) {
  const rule = state.snapshot?.rules.find((item) => item.id === id);
  if (!rule) return;
  state.selectedTask = "";
  state.selectedRule = id;
  state.selectedActivity = "";
  if (!detailDialog.open) lastFocus = document.activeElement;
  detailDialog.innerHTML = renderRuleDetail(rule, state);
  if (!detailDialog.open) detailDialog.showModal();
  detailDialog.querySelector('[data-action="close-detail"]')?.focus();
}
function openActivity(id) {
  const entry = visibleActivity(state.snapshot).find((item) => item?.id === id);
  if (!entry) {
    toast("这条操作记录已不存在。");
    return;
  }
  state.selectedTask = "";
  state.selectedRule = "";
  state.selectedActivity = id;
  if (!detailDialog.open) lastFocus = document.activeElement;
  detailDialog.innerHTML = renderActivityDetail(entry, state);
  if (!detailDialog.open) detailDialog.showModal();
  detailDialog.querySelector('[data-action="close-detail"]')?.focus();
}
function openCreate(kind = "task") {
  if (kind === "ci") {
    if (!state.snapshot || state.pendingAction || state.authRequired) return;
    lastFocus = document.activeElement;
    state.createMode = "ci";
    const sourceId = state.snapshot.integrations?.jenkins?.sourceId;
    if (state.ciImportDraft?.sourceId !== sourceId) {
      state.ciImportDraft = { sourceId, buildNumber: "" };
      state.ciImportError = "";
      state.ciImportResult = null;
    }
    createDialog.innerHTML = renderCreate(state);
    createDialog.showModal();
    createDialog.querySelector("#ci-build-number")?.focus();
    return;
  }
  if (
    !state.snapshot?.capabilities.trigger ||
    state.pendingAction ||
    state.authRequired
  ) {
    toast("当前会话没有创建任务的权限。");
    return;
  }
  lastFocus = document.activeElement;
  state.createMode = "task";
  state.createDraft ||= {
    title: "",
    type: "type-error",
    priority: "medium",
    branch: state.snapshot.project.defaultBranch,
  };
  createDialog.innerHTML = renderCreate(state);
  createDialog.showModal();
  createDialog.querySelector("#task-title").focus();
}
function resetTrace() {
  Object.assign(state, initialTrace);
}
function setView(view) {
  if (state.view === "tasks" && view !== "tasks" && state.taskHistoryScope) {
    state.taskHistoryScope = false;
    taskController.reset();
  }
  if (state.view === "trace" && view !== "trace") {
    tracePipelines.reset();
    resetTrace();
  }
  state.view = view;
}
function restoreLinkedRoute(route) {
  state.consoleRoute = route;
  state.aiDetailOpen = false;
  if (!linkedView(route.view)) return;
  if (state.ops99 && route.view === "metrics") state.ops99.rangeDays = route.costDays;
  if (state.rnd98 && route.view === "tests") state.rnd98.resultFilter = route.testResult;
  workbenchController.reset();
}

function closeAiDetail() {
  state.aiDetailOpen = false;
  render();
  document.getElementById("ai-detail-open")?.focus({ preventScroll: true });
}
app.addEventListener("cancel", event => {
  if (event.target.id !== "ai-detail-dialog") return;
  event.preventDefault();
  closeAiDetail();
}, true);

function saveLinkedRoute() {
  if (!linkedView(state.view)) return;
  const href = consoleHref(state);
  state.consoleRoute = parseConsoleRoute(href, pages);
  if (location.hash !== href) history.pushState(null, "", href);
  filterHistory.save(state.workbench);
}

function scrollToPageStart() {
  document.querySelector("#main-content")?.scrollTo?.({ top: 0 });
  if (mobileViewport.matches) app.scrollTop = 0;
  else window.scrollTo({ top: 0 });
}

function go(view) {
  if (!pages[view]) return;
  closeDetail();
  closeCreate();
  state.mobileNav = false;
  taskController.onNavigate();
  administrationController.onNavigate();
  const href = consoleHref({ view });
  if (location.hash !== href) history.pushState(null, "", href);
  setView(view);
  restoreLinkedRoute(parseConsoleRoute("#" + view, pages));
  refreshWorkspace();
  scrollToPageStart();
  document.querySelector("#main-content")?.focus({ preventScroll: true });
}
function reconcileTaskSelection() {
  if (state.view !== "approvals" || state.approvalScope !== "tasks") return;
  const id = taskApprovalQueue(state).selected?.entry.task.id || "";
  if (id !== state.approvalTaskId) {
    Object.assign(state, initialApproval, { approvalTaskId: id, approvalFilter: state.approvalFilter });
  }
}

function selectApproval(id, nodeId) {
  const item = state.snapshot?.tasks.find((t) => t.task.id === id);
  if (!item) {
    toast("这项审批请求已不存在。");
    return;
  }
  const flow = getApprovalFlow(item);
  if (state.view !== "approvals") state.approvalProjectOnly = state.view === "overview";
  if (state.approvalTaskId !== id) state.approvalComment = "";
  state.approvalScope = "tasks";
  state.approvalTaskId = id;
  state.approvalNodeId = nodeId || flow.currentNodeId || "";
  state.approvalTab = "flow";
  state.approvalError = "";
  if (flow.status !== "pending" || !flow.currentNodeId) state.approvalFilter = "all";
  else if (state.view === "overview") state.approvalFilter = "pending";
  go("approvals");
  document
    .querySelector(".af-node.is-selected")
    ?.focus({ preventScroll: true });
}
window.addEventListener("hashchange", () => {
  const route = parseConsoleRoute(location.hash, pages);
  setView(route.view);
  restoreLinkedRoute(route);
  state.mobileNav = false;
  taskController.onNavigate();
  administrationController.onNavigate();
  closeDetail();
  closeCreate();
  refreshWorkspace();
  scrollToPageStart();
});

function verifySnapshot(s) {
  if (
    !s ||
    s.apiVersion !== 1 ||
    s.mode !== "live" ||
    !s.project ||
    typeof s.project.repo !== "string" ||
    typeof s.project.id !== "string" ||
    typeof s.project.defaultBranch !== "string" ||
    !s.capabilities ||
    !s.safety ||
    !s.triggers ||
    !Array.isArray(s.tasks) ||
    !Array.isArray(s.rules) ||
    !Array.isArray(s.engines) ||
    !Array.isArray(s.activity)
  )
    throw new Error("管理接口返回的格式不符合 v1 数据契约。");
  const known = [
    "pending",
    "running",
    "completed",
    "failed",
    "cancelled",
    "skipped",
  ];
  for (const t of s.tasks) {
    if (
      !t.task?.id ||
      !t.task.payload ||
      !t.task.metadata ||
      !known.includes(t.status?.status) ||
      typeof t.title !== "string" ||
      !Array.isArray(t.trace) ||
      !Array.isArray(t.diff)
    )
      throw new Error("任务数据缺少必要字段，请检查接口契约。");
  }
  for (const r of s.rules) {
    if (!r.id || typeof r.name !== "string" || !r.match || !r.processor)
      throw new Error("路由规则格式不完整。");
  }
  return s;
}
function setSnapshot(next) {
  if (!next || next.mode !== state.mode) return false;
  if (next.mode === "live") {
    verifySnapshot(next);
    if (
      state.snapshot?.mode === "live" &&
      state.snapshot.project.id === next.project.id &&
      Number.isSafeInteger(state.snapshot.revision) &&
      Number.isSafeInteger(next.revision) &&
      next.revision < state.snapshot.revision
    )
      return false;
    api.setSnapshot(next);
    state.authRequired = false;
    state.authError = "";
  } else demoSnapshot = next;
  const ownershipChanged = state.snapshot && (
    state.snapshot.project.id !== next.project.id ||
    state.snapshot.project.repo !== next.project.repo ||
    state.snapshot.csrfToken !== next.csrfToken ||
    state.snapshot.auth?.actor !== next.auth?.actor
  );
  if (ownershipChanged) {
    taskController.reset(true);
    administrationController.reset();
    closeDetail();
    closeCreate();
    state.createDraft = null;
    ciController.reset();
    resetWorkspaceData();
  }
  if (state.approvalTaskId) {
    const selected = (entry) => entry.task.id === state.approvalTaskId;
    const before = getApprovalFlow(state.snapshot.tasks.find(selected));
    const after = getApprovalFlow(next.tasks.find(selected));
    if (!after.taskId || before.round !== after.round ||
        before.status !== after.status || before.currentNodeId !== after.currentNodeId) {
      state.approvalComment = "";
      state.approvalError = "";
      state.approvalNodeId = "";
      if (!after.taskId) state.approvalTaskId = "";
    }
  }
  state.snapshot = next;
  if (!ownershipChanged) reconcileTaskSelection();
  state.error = "";
  return true;
}
function expireWorkspaceSession(error) {
  loadSequence += 1;
  abortController?.abort();
  api.clearSession();
  state.snapshot = null;
  state.loading = state.refreshing = false;
  requireAuthentication(error);
}
function requireAuthentication(error) {
  resetWorkspaceData();
  state.authRequired = true;
  state.authError = error?.message || "登录已过期，请重新输入管理令牌。";
  state.resumeCreate = createDialog.open || state.resumeCreate;
  if (detailDialog.open) detailDialog.close();
  closeCreate();
  if (bulkDialog.open) bulkDialog.close();
}
async function loadData(mode = state.mode, { background = false } = {}) {
  if (state.authPending) return;
  if (state.pendingAction && mode !== state.mode) return;
  const seq = ++loadSequence;
  abortController?.abort();
  const controller = new AbortController();
  abortController = controller;
  const changed = mode !== state.mode;
  if (changed) {
    closeDetail();
    closeCreate();
    taskController.reset(true);
    administrationController.reset();
    state.snapshot = null;
    state.authRequired = false;
    state.createDraft = null;
    ciController.reset();
    resetWorkspaceData();
  }
  state.mode = mode;
  state.loading = !state.snapshot;
  state.refreshing = Boolean(state.snapshot);
  if (!background) state.error = "";
  if (!background) render();
  if (mode === "demo") {
    demoSnapshot ||= createDemoSnapshot();
    setSnapshot(demoSnapshot);
    state.loading = false;
    state.refreshing = false;
    refreshWorkspace();
    return;
  }
  try {
    const snapshot = await api.getSnapshot({ signal: controller.signal });
    if (seq !== loadSequence) return;
    setSnapshot(snapshot);
  } catch (error) {
    if (seq !== loadSequence || error.name === "AbortError") return;
    state.error = error.message;
    if (error.status === 401) requireAuthentication(error);
  } finally {
    if (seq === loadSequence) {
      state.loading = false;
      state.refreshing = false;
      await refreshWorkspace({ manualRefresh: !background });
    }
  }
}
async function runMutation(key, request, { onSuccess, onError, isCurrent } = {}) {
  if (state.pendingAction || state.authRequired || state.mode !== "live")
    return null;
  const mode = state.mode;
  const projectId = state.snapshot?.project.id;
  state.pendingAction = key;
  state.error = "";
  refreshWorkspace();
  try {
    const result = await request();
    if (
      state.mode !== mode ||
      state.snapshot?.project.id !== projectId ||
      (isCurrent && !isCurrent())
    )
      return null;
    if (result.snapshot) setSnapshot(result.snapshot);
    const showSuccess = onSuccess?.(result) !== false;
    if (showSuccess && result.message) toast(result.message, "success");
    return result;
  } catch (error) {
    if (isCurrent && !isCurrent()) return null;
    onError?.(error);
    if (error.status === 401) requireAuthentication(error);
    if (error.status === 409) await loadData(state.mode, { background: true });
    toast(error.message, "error");
    return null;
  } finally {
    state.pendingAction = "";
    refreshWorkspace();
  }
}
async function authenticate(form) {
  if (state.authPending) return;
  const token = String(new FormData(form).get("token") || "").trim();
  if (!token) return;
  loadSequence += 1;
  abortController?.abort();
  abortController = null;
  state.loading = false;
  state.refreshing = false;
  state.authPending = true;
  state.authError = "";
  jenkinsController.reset();
  render();
  try {
    const result = await api.createSession(token);
    setSnapshot(result.snapshot);
    state.loading = false;
    if (state.resumeCreate) {
      state.resumeCreate = false;
      openCreate(state.createMode);
    }
    toast(result.message || "已连接管理服务", "success");
  } catch (error) {
    state.authRequired = true;
    state.authError = error.message;
  } finally {
    state.authPending = false;
    refreshWorkspace();
    if (state.authRequired) document.getElementById("session-token")?.focus();
  }
}

function runDemoAction(command, id, payload) {
  try {
    if (state.mode !== "demo") throw new Error("演示操作只能在演示模式运行。");
    const next = applyDemoAction(state.snapshot, {
      type: command,
      id,
      payload,
    });
    setSnapshot(next);
    render();
    refreshDetail();
    if (detailDialog.open)
      detailDialog.querySelector('[data-action="close-detail"]')?.focus();
    toast(state.snapshot.activity[0].message);
    return state.snapshot;
  } catch (error) {
    toast(error.message);
    return null;
  }
}

function setDashboardPeriod(value) {
  const days = Number(value);
  state.days = [1, 7, 30].includes(days) ? days : 7;
  render();
  document.querySelector("#period")?.focus({ preventScroll: true });
}

document.addEventListener("click", (event) => {
  if (event.target.closest(".skip-link")) {
    event.preventDefault();
    document.querySelector("#main-content")?.focus();
    return;
  }
  const navLink = event.target.closest(':is(.sidebar, .mobile-groups, .mobile-head) a[href^="#"]');
  if (navLink) {
    event.preventDefault();
    const view = parseConsoleRoute(navLink.getAttribute("href"), pages).view;
    if (view === "approvals") state.approvalScope = "requirements";
    go(view);
    document.querySelector("#main-content")?.focus({ preventScroll: true });
    return;
  }
  const button = event.target.closest("[data-action]");
  if (button?.dataset.action === "ai-detail-open") {
    state.aiDetailOpen = true;
    render();
    return;
  }
  if (button?.dataset.action === "ai-detail-close") {
    closeAiDetail();
    return;
  }
  if (taskController.handleClick(event, button)) return;
  if (prototypeShell.click(event, button)) return;
  if (administrationController.handleClick(event, button)) return;
  if (monitoringController.handleClick(event, button)) return;
  if (button?.dataset.action === "approval-scope" && state.view === "approvals") {
    state.approvalScope = button.dataset.value === "requirements" ? "requirements" : "tasks";
    if (state.approvalScope === "tasks") {
      state.approvalProjectOnly = true;
      reconcileTaskSelection();
    }
    refreshWorkspace(); return;
  }
  if (collabController.handleClick(event, button)) return;
  if (workspace97Controller.handleClick(event, button)) return;
  if (state.view === "delivery" && button?.dataset.action === "delivery-read" && !button.disabled) {
    void deliveryCanvas.refresh();
    return;
  }
  if (rnd98Controller.handleClick(event, button)) {
    if (button.dataset.action === "rnd98-result") saveLinkedRoute();
    return;
  }
  if (ops99Controller.handleClick(event, button)) {
    if (button.dataset.action === "ops99-range") saveLinkedRoute();
    return;
  }
  if (kr100Controller.handleClick(event, button)) return;
  if (!button || button.disabled) return;
  if (button.dataset.action === "jenkins-open-trace" && state.view === "jenkins") {
    const { job, build } = button.dataset;
    const list = state.jenkinsWorkspace?.builds;
    const selected = list?.items.find(item => String(item.number) === build);
    if (job === list?.jobName && selected) {
      tracePipelines.open(job, selected.number, { timestamp: selected.timestampMs });
      go("trace");
    } else toast("构建或流水线已变化，请刷新记录后再查看全链路。", "warning");
    return;
  }
  if (tracePipelines.click(button)) {
    if (button.dataset.action === "trace-pipeline-run") void workbenchController.sync();
    return;
  }
  if (workbenchController.handleClick(event, button)) {
    if (["wb-tab", "wb-detail-filter", "wb-select", "wb-page", "wb-map-case"].includes(button.dataset.action)) saveLinkedRoute();
    return;
  }
  if (jenkinsController.handleClick(event, button)) return;
  const { action, id, tab, view, mode, command, theme } = button.dataset;
  if (action === "reload-console" && state.consoleUpdated && !state.pendingAction) {
    if (window.confirm("刷新会清除未保存的输入，确定已保存并加载新版工作台吗？"))
      location.reload();
    return;
  }
  if (action === "sidebar-toggle") {
    toggleSidebar();
    document
      .querySelector('[data-action="sidebar-toggle"]')
      ?.focus({ preventScroll: true });
  } else if (action === "nav-report") {
    if (!state.snapshot || state.authRequired) return;
    if (state.view !== "overview") go("overview");
    workspace97Controller.toggleReport();
  } else if (action === "theme") {
    state.theme = theme === "dark" ? "dark" : "light";
    try {
      localStorage.setItem("heal-theme", state.theme);
    } catch {}
    render();
    refreshDetail();
    document.querySelector(".sidebar-theme")?.focus({ preventScroll: true });
  } else if (action === "open-nav") {
    state.mobileNav = true;
    render();
    document.querySelector(".sidebar-close")?.focus();
  } else if (action === "close-nav") {
    event.preventDefault();
    state.mobileNav = false;
    render();
    document.querySelector(".mobile-menu")?.focus();
  } else if (action === "open-requirement-inbox") {
    state.approvalScope = "requirements";
    go("approvals");
  } else if (action === "navigate") {
    if (state.view === "overview" && view === "approvals") {
      state.approvalScope = "tasks";
      state.approvalProjectOnly = true;
      const first = firstPendingApprovalId(state);
      if (!first || first !== state.approvalTaskId) Object.assign(state, initialApproval);
      state.approvalTaskId = first;
      state.approvalFilter = "pending";
      state.approvalTab = "flow";
      state.approvalNodeId = "";
    }
    if (state.view === "overview" && view === "tasks")
      taskController.applyReportFilter({ dimension: "all", days: 0 });
    go(view);
  } else if (action === "dashboard-period") {
    setDashboardPeriod(button.dataset.period);
  } else if (action === "dashboard-filter") {
    if (
      taskController.applyReportFilter({
        dimension: button.dataset.dimension,
        value: button.dataset.value,
        days: state.days,
      })
    )
      go("tasks");
  } else if (action === "monitoring-configure") {
    go("monitoring");
    const field = [
      "monitor-baseUrl",
      "monitor-datasourceUid",
      "monitor-namespaces",
    ].includes(button.dataset.field)
      ? button.dataset.field
      : "monitor-baseUrl";
    document.getElementById(field)?.focus({ preventScroll: true });
  } else if (action === "select-approval") selectApproval(id);
  else if (action === "flow-node") {
    const nodeId = button.dataset.nodeId;
    if (state.view !== "approvals" || state.approvalTaskId !== id)
      selectApproval(id, nodeId);
    else {
      state.approvalNodeId = nodeId;
      state.approvalError = "";
      render();
      document
        .querySelector(".af-node.is-selected")
        ?.focus({ preventScroll: true });
    }
  } else if (action === "approval-tab") {
    state.approvalTab = ["flow", "diff", "history"].includes(tab)
      ? tab
      : "flow";
    render();
    document
      .querySelector(
        `[data-action="approval-tab"][data-tab="${state.approvalTab}"]`,
      )
      ?.focus({ preventScroll: true });
  } else if (action === "approval-filter") {
    state.approvalFilter = button.dataset.filter === "all" ? "all" : "pending";
    if (state.approvalFilter === "pending") {
      state.approvalTaskId = firstPendingApprovalId(state);
      state.approvalNodeId = "";
      state.approvalComment = "";
    }
    state.approvalError = "";
    render();
    document
      .querySelector(
        `[data-action="approval-filter"][data-filter="${state.approvalFilter}"]`,
      )
      ?.focus({ preventScroll: true });
  } else if (action === "flow-zoom") {
    const direction = button.dataset.direction;
    state.flowZoom =
      direction === "reset"
        ? 1
        : Math.max(
            0.75,
            Math.min(
              1.25,
              Math.round(
                (state.flowZoom + (direction === "in" ? 0.1 : -0.1)) * 100,
              ) / 100,
            ),
          );
    render();
    document
      .querySelector(`[data-action="flow-zoom"][data-direction="${direction}"]`)
      ?.focus({ preventScroll: true });
  } else if (action === "overview-tab") {
    state.overviewTab = tab;
    render();
    document
      .querySelector(`[data-action="overview-tab"][data-tab="${tab}"]`)
      ?.focus();
  } else if (action === "expand-task") {
    state.expandedTask = state.expandedTask === id ? "" : id;
    render();
    document
      .querySelector(`[data-action="expand-task"][data-id="${CSS.escape(id)}"]`)
      ?.focus();
  } else if (action === "wb-open-trace") {
    resetTrace();
    state.traceSelected = id;
    go("trace");
  } else if (
    state.view === "trace" &&
    ["trace-select", "trace-tab", "trace-span", "trace-group", "trace-anomaly", "trace-reset", "copy-trace-id"].includes(action)
  ) {
    if (action === "trace-select" && state.traceSelected !== id) {
      resetTrace();
      state.traceSelected = id;
    } else if (action === "trace-tab" && state.traceTab !== tab) {
      state.traceTab = tab;
      state.traceSpan = "";
    } else if (action === "trace-span") {
      state.traceSpan = state.traceSpan === id ? "" : id;
    } else if (action === "trace-group") {
      state.traceCollapsed = { ...state.traceCollapsed, [id]: !state.traceCollapsed[id] };
    } else if (action === "trace-anomaly") {
      state.traceOnlyAnomaly = !state.traceOnlyAnomaly;
    } else if (action === "trace-reset") {
      state.traceQuery = "";
      state.traceSpanQuery = "";
      state.traceStatus = "all";
      state.traceOnlyAnomaly = false;
    } else if (action === "copy-trace-id") {
      void navigator.clipboard?.writeText(String(id ?? "")).catch(() => {});
    }
    render();
    if (action === "trace-select") void workbenchController.sync();
    document.getElementById(button.id)?.focus({ preventScroll: true });
  } else if (action === "open-task") openTask(id, tab);
  else if (action === "close-detail") closeDetail();
  else if (action === "detail-tab") {
    state.detailTab = tab;
    refreshDetail();
    detailDialog
      .querySelector(`[data-action="detail-tab"][data-tab="${tab}"]`)
      ?.focus();
  } else if (action === "new-task") openCreate();
  else if (action === "ci-import-open") openCreate("ci");
  else if (action === "ci-verify") ciController.verifyTask(id);
  else if (state.view === "jenkins" && action === "jenkins-page") {
    state.jenkinsPage = Math.max(1, Number(button.dataset.page) || 1);
    render();
    document.querySelector('.jenkins-records [aria-current="page"]')?.focus({ preventScroll: true });
  } else if (state.view === "jenkins" && action === "jenkins-status-filter") {
    state.jenkinsStatus = button.dataset.value;
    state.jenkinsPage = 1;
    render();
    document.getElementById(button.id)?.focus({ preventScroll: true });
  } else if (state.view === "jenkins" && action === "jenkins-reset") {
    state.jenkinsQuery = "";
    state.jenkinsStatus = "all";
    state.jenkinsPage = 1;
    render();
    document.getElementById("jenkins-search")?.focus({ preventScroll: true });
  }
  else if (action === "ci-open-task") {
    go("tasks");
    openTask(id);
  } else if (action === "close-create") closeCreate();
  else if (action === "mode") loadData(mode === "demo" ? "demo" : "live");
  else if (action === "refresh") {
    const expectedSequence = loadSequence + 1;
    const autoloopRefresh = state.view === "autoloop" && state.mode === "live";
    const refreshEpoch = workspaceEpoch;
    loadData().then(() => {
      if (loadSequence !== expectedSequence) return;
      if (autoloopRefresh && (state.view !== "autoloop" || workspaceEpoch !== refreshEpoch || state.authRequired)) return;
      const refreshError = state.error || (autoloopRefresh && state.autoloopWorkspace?.state !== "ready"
        ? state.autoloopWorkspace?.error?.message || "Autoloop 工作台尚未读取成功" : "");
      toast(
        refreshError
          ? `刷新失败：${refreshError}`
          : state.mode === "demo"
            ? "已刷新演示工作空间"
            : autoloopRefresh ? "已刷新 Autoloop 工作台" : "已刷新任务与管理服务数据",
        refreshError ? "error" : "success",
      );
      document
        .querySelector('[data-action="refresh"]')
        ?.focus({ preventScroll: true });
    });
  } else if (action === "session-logout") {
    void runMutation("session-logout", () => api.deleteSession(), {
      onSuccess() {
        loadSequence += 1;
        abortController?.abort();
        state.snapshot = null;
        state.authRequired = true;
        state.authError = "";
        state.createDraft = null;
        state.monitoringDirty = false;
        ciController.reset();
        resetWorkspaceData();
        closeDetail();
        closeCreate();
        taskController.reset(true);
      },
    });
  } else if (action === "task-action") {
    if (
      state.pendingAction ||
      state.authRequired ||
      !state.snapshot?.capabilities[command]
    )
      return;
    const entry = state.snapshot.tasks.find((item) => item.task.id === id);
    if (!entry || !["retry", "cancel"].includes(command)) return;
    if (command === "retry" && entry.reconciliation?.status === "required") {
      toast("任务待核对，请先记录核对结论。", "error");
      return;
    }
    if (state.mode === "live") {
      void runMutation(
        `task:${command}:${id}`,
        () => api.taskAction(id, command, { expectedRevision: entry.revision }),
        {
          onSuccess(result) {
            if (command === "retry" && result.taskId) openTask(result.taskId);
          },
        },
      );
    } else {
      const next = runDemoAction(command, id);
      if (next && command === "retry") openTask(next.tasks[0].task.id);
    }
  } else if (action === "search") {
    go("tasks");
    requestAnimationFrame(() =>
      document.querySelector("#task-search")?.focus(),
    );
  }
});

function captureReconciliationDraft(target) {
  const form = target.closest?.("#reconciliation-form");
  if (!form || !["outcome", "note"].includes(target.name)) return false;
  if (state.pendingAction) return true;
  const entry = currentTask();
  if (!entry || entry.task.id !== form.dataset.taskId) return true;
  state.reconciliationDraft ||= {
    taskId: entry.task.id,
    expectedRevision: entry.revision,
    outcome: "",
    note: "",
  };
  state.reconciliationDraft[target.name] = target.value;
  state.reconciliationError = "";
  state.reconciliationSuccess = "";
  return true;
}

function captureCiImportDraft(target) {
  if (!target.closest?.("#ci-import-form") || target.name !== "buildNumber")
    return false;
  if (state.pendingAction === "ci-import") return true;
  state.ciImportDraft ||= {
    sourceId: state.snapshot?.integrations?.jenkins?.sourceId,
  };
  state.ciImportDraft.buildNumber = target.value;
  state.ciImportResult = null;
  state.ciImportError = "";
  document.querySelector(".ci-import-result")?.remove?.();
  const error = document.querySelector("#ci-import-error");
  if (error) error.textContent = "";
  return true;
}
document.addEventListener("input", (event) => {
  if (state.view === "trace" && event.target.id === "trace-run-search") {
    state.traceQuery = String(event.target.value ?? "").slice(0, 120);
    if (!event.isComposing) render();
    return;
  }
  if (state.view === "trace" && event.target.id === "trace-span-search") {
    state.traceSpanQuery = String(event.target.value ?? "").slice(0, 120);
    if (!event.isComposing) render();
    return;
  }
  if (jenkinsController.handleInput(event)) return;
  if (workbenchController.handleInput(event)) {
    if (["wb-search", "adv-case-query"].includes(event.target.id)) filterHistory.save(state.workbench);
    return;
  }
  if (captureCiImportDraft(event.target)) return;
  if (captureReconciliationDraft(event.target)) return;
  if (event.target.closest?.("#create-form") && event.target.name) {
    if (state.pendingAction === "trigger") return;
    state.createDraft ||= {};
    state.createDraft[event.target.name] = event.target.value;
    return;
  }
  if (state.view === "jenkins" && event.target.id === "jenkins-search") {
    state.jenkinsQuery = event.target.value.slice(0, 200);
    state.jenkinsPage = 1;
    if (!event.isComposing) render();
    return;
  }
  if (administrationController.handleInput(event)) return;
  if (monitoringController.handleInput(event)) return;
  const form = event.target.form;
  if (["approval-comment", "resubmit-comment"].includes(event.target.id) ||
      (form?.id === "approval-decision-form" && event.target.name === "comment")) {
    if (form) state.approvalTaskId = form.dataset.taskId;
    state.approvalComment = event.target.value;
    return;
  }
  taskController.handleInput(event);
});
document.addEventListener("compositionend", (event) => {
  if (state.view === "trace" && ["trace-run-search", "trace-span-search"].includes(event.target.id)) {
    if (event.target.id === "trace-run-search") state.traceQuery = String(event.target.value ?? "").slice(0, 120);
    else state.traceSpanQuery = String(event.target.value ?? "").slice(0, 120);
    render();
    return;
  }
  if (jenkinsController.handleInput(event)) return;
  if(["wb-search","wb-comment-search"].includes(event.target.id)&&workbenchController.handleInput(event))return;
  if (state.view === "jenkins" && event.target.id === "jenkins-search") {
    state.jenkinsQuery = event.target.value.slice(0, 200);
    state.jenkinsPage = 1;
    render();
    return;
  }
  if (administrationController.handleCompositionEnd(event)) return;
  if (event.target.id === "task-search") taskController.handleInput(event);
});
document.addEventListener("change", (event) => {
  if (tracePipelines.change(event.target)) return;
  if (state.view === "trace" && event.target.id === "trace-run-status") {
    state.traceStatus = String(event.target.value ?? "all");
    render();
    return;
  }
  if (state.view === "delivery" && changeDeliverySelection(event, deliveryCanvas)) return;
  if (jenkinsController.handleChange(event)) return;
  if (workspace97Controller.handleChange(event)) return;
  if (workbenchController.handleChange(event)) {
    if (event.target.id === "wb-namespace") filterHistory.save(state.workbench);
    if (["worker-usage-range", "wb-range", "wb-metric", "wb-alert-status", "adv-metric", "adv-case-result"].includes(event.target.id))
      saveLinkedRoute();
    return;
  }
  if (captureCiImportDraft(event.target)) return;
  if (captureReconciliationDraft(event.target)) return;
  if (event.target.closest?.("#create-form") && event.target.name) {
    if (state.pendingAction === "trigger") return;
    state.createDraft ||= {};
    state.createDraft[event.target.name] = event.target.value;
    return;
  }
  if (state.view === "jenkins" && ["jenkins-status", "jenkins-page-size"].includes(event.target.id)) {
    if (event.target.id === "jenkins-status") state.jenkinsStatus = event.target.value;
    else state.jenkinsPageSize = [10, 20, 50].includes(Number(event.target.value)) ? Number(event.target.value) : 10;
    state.jenkinsPage = 1;
    render();
    return;
  }
  if (administrationController.handleChange(event)) return;
  if (monitoringController.handleChange(event)) return;
  if (taskController.handleChange(event)) return;
  if (event.target.id === "period") setDashboardPeriod(event.target.value);
});

document.addEventListener("submit", (event) => {
  if (collabController.handleSubmit(event)) return;
  if (workspace97Controller.handleSubmit(event)) return;
  if (rnd98Controller.handleSubmit(event)) return;
  if (ops99Controller.handleSubmit(event)) return;
  if (kr100Controller.handleSubmit(event)) return;
  if(workbenchController.handleSubmit(event))return;
  if (event.target.id === "ci-import-form") {
    event.preventDefault();
    if (state.view === "jenkins" && !canImportJenkinsBuild(state)) return;
    ciController.importBuild(Object.fromEntries(new FormData(event.target)));
    return;
  }
  if (event.target.id === "reconciliation-form") {
    event.preventDefault();
    const id = event.target.dataset.taskId;
    const entry = currentTask();
    if (
      !entry ||
      entry.task.id !== id ||
      state.mode !== "live" ||
      state.pendingAction ||
      state.authRequired ||
      !state.snapshot?.capabilities.reconcile ||
      entry.reconciliation?.status !== "required"
    )
      return;
    const values = Object.fromEntries(new FormData(event.target));
    const expectedRevision =
      state.reconciliationDraft?.expectedRevision ?? entry.revision;
    state.reconciliationDraft = {
      taskId: id,
      expectedRevision,
      outcome: String(values.outcome || ""),
      note: String(values.note || ""),
    };
    const { outcome } = state.reconciliationDraft;
    const note = state.reconciliationDraft.note.trim();
    state.reconciliationSuccess = "";
    if (
      !["no-changes", "changes-recorded"].includes(outcome) ||
      !note ||
      Array.from(note).length > 1000
    ) {
      state.reconciliationError =
        "请选择核对结论，并填写 1–1000 字的核对说明。";
      refreshDetail();
      return;
    }
    state.reconciliationError = "";
    void runMutation(
      `reconcile:${id}`,
      () => api.reconcileTask(id, { expectedRevision, outcome, note }),
      {
        onSuccess() {
          const required =
            state.snapshot?.tasks.find((item) => item.task.id === id)
              ?.reconciliation?.status === "required";
          const message = required
            ? "任务已有新证据，请核对最新记录后再次提交结论。"
            : "";
          if (required) toast(message, "warning");
          if (state.selectedTask !== id) return !required;
          state.reconciliationDraft = null;
          state.reconciliationError = message;
          state.reconciliationSuccess = required
            ? ""
            : "核对结论已保存，可根据任务当前状态决定是否重试。";
          return !required;
        },
        onError(error) {
          if (state.selectedTask === id)
            state.reconciliationError =
              error.message +
              (error.status === 409
                ? " 请关闭并重新打开详情，核对最新证据后再提交。"
                : "");
        },
      },
    );
    return;
  }
  if (event.target.id === "session-form") {
    event.preventDefault();
    void authenticate(event.target);
    return;
  }
  if (monitoringController.handleSubmit(event)) return;
  if (
    ["approval-decision-form", "approval-resubmit-form"].includes(
      event.target.id,
    )
  ) {
    event.preventDefault();
    const form = event.target;
    const values = Object.fromEntries(new FormData(form));
    const command =
      form.id === "approval-resubmit-form"
        ? "resubmit-approval"
        : event.submitter?.value;
    if (!["approve-gate", "reject-gate", "resubmit-approval"].includes(command))
      return;
    if (
      form.isConnected === false ||
      state.pendingAction ||
      state.authRequired ||
      !state.snapshot?.capabilities.approve
    )
      return;
    state.approvalTaskId = form.dataset.taskId;
    state.approvalComment = String(values.comment || "");
    if (state.mode === "live") {
      const id = form.dataset.taskId;
      const entry = state.snapshot.tasks.find((item) => item.task.id === id);
      if (!entry) return;
      const epoch = workspaceEpoch;
      const submitted = getApprovalFlow(entry);
      state.approvalError = "";
      const decision = {
        "approve-gate": "approve",
        "reject-gate": "reject",
        "resubmit-approval": "resubmit",
      }[command];
      const comment = state.approvalComment.trim();
      if (
        (decision !== "approve" && !comment) ||
        Array.from(comment).length > 500
      ) {
        state.approvalError = "请填写 1–500 字的原因或说明";
        render();
        return;
      }
      void runMutation(
        `approval:${id}`,
        () =>
          api.decideApproval(id, {
            decision,
            nodeId: form.dataset.nodeId,
            round: Number(values.round || form.dataset.round),
            comment,
            expectedRevision: entry.revision,
          }),
        {
          isCurrent: () => workspaceEpoch === epoch,
          onSuccess(result) {
            if (state.approvalTaskId !== id || (result.snapshot && result.snapshot !== state.snapshot))
              return false;
            const flow = getApprovalFlow(
              state.snapshot.tasks.find((item) => item.task.id === id),
            );
            state.approvalTaskId = id;
            state.approvalNodeId =
              flow.currentNodeId ||
              (decision === "reject" ? form.dataset.nodeId : "execute");
            if (flow.status !== "pending") state.approvalFilter = "all";
            state.approvalComment = "";
            state.approvalError = "";
          },
          onError(error) {
            if (state.approvalTaskId !== id) return;
            const current = getApprovalFlow(state.snapshot.tasks.find(item => item.task.id === id));
            if (current.round === submitted.round && current.status === submitted.status &&
                current.currentNodeId === submitted.currentNodeId)
              state.approvalError = error.message;
          },
        },
      );
      return;
    }
    try {
      if (state.mode !== "demo" || !state.snapshot?.capabilities.approve)
        throw new Error("当前没有演示审批权限。");
      const next = applyDemoAction(state.snapshot, {
        type: command,
        id: form.dataset.taskId,
        payload: {
          nodeId: form.dataset.nodeId,
          round: Number(values.round || form.dataset.round),
          comment: state.approvalComment,
        },
      });
      setSnapshot(next);
      state.approvalTaskId = form.dataset.taskId;
      const flow = getApprovalFlow(
        next.tasks.find((t) => t.task.id === state.approvalTaskId),
      );
      state.approvalNodeId =
        flow.currentNodeId ||
        (command === "reject-gate" ? form.dataset.nodeId : "execute");
      if (flow.status !== "pending") state.approvalFilter = "all";
      state.approvalError = "";
      state.approvalComment = "";
      render();
      document
        .querySelector(".af-node.is-selected")
        ?.focus({ preventScroll: true });
      toast(next.activity[0].message);
    } catch (error) {
      state.approvalError = error.message;
      render();
      document
        .querySelector("#approval-comment, #resubmit-comment")
        ?.focus({ preventScroll: true });
    }
    return;
  }
  if (event.target.id !== "create-form") return;
  event.preventDefault();
  const payload = Object.fromEntries(new FormData(event.target));
  state.createDraft = payload;
  if (
    state.pendingAction ||
    state.authRequired ||
    !state.snapshot?.capabilities.trigger
  )
    return;
  state.createError = "";
  if (state.mode === "live") {
    void runMutation("trigger", () => api.triggerTask(payload), {
      onSuccess(result) {
        state.createDraft = null;
        closeCreate();
        go("tasks");
        if (result.taskId) openTask(result.taskId);
      },
      onError(error) {
        state.createError = error.message;
      },
    });
    return;
  }
  const next = runDemoAction("trigger", undefined, payload);
  if (next) {
    state.createDraft = null;
    closeCreate();
    state.overviewTab = "running";
    go("overview");
    openTask(next.tasks[0].task.id);
  } else {
    const field = document.querySelector("#form-error");
    if (field) field.textContent = "任务未创建，请检查必填字段。";
  }
});
document.addEventListener("keydown", (event) => {
  if (state.reportScreen && event.key === "Escape") {
    event.preventDefault();
    workspace97Controller.toggleReport();
    return;
  }
  if (event.target.id === "sidebar-resize" && !mobileViewport.matches) {
    const width = sidebarEffectivelyCollapsed() ? railWidth : state.sidebarWidth ?? expandedWidth;
    const steps = { Home: railWidth, End: 360, ArrowLeft: width <= 160 ? railWidth : width - 16,
      ArrowRight: Math.max(160, width + 16) };
    if (Object.hasOwn(steps, event.key)) {
      event.preventDefault();
      setSidebarWidth(steps[event.key]);
      return;
    }
  }
  if (state.mobileNav && mobileViewport.matches) {
    if (event.key === "Escape") {
      event.preventDefault();
      state.mobileNav = false;
      render();
      document.querySelector(".mobile-menu")?.focus();
      return;
    }
    if (event.key === "Tab") {
      const focusables = [
        ...document.querySelectorAll(
          ".sidebar a, .sidebar button:not([disabled])",
        ),
      ].filter((el) => el.getClientRects().length);
      const first = focusables[0],
        last = focusables.at(-1);
      if (
        event.shiftKey &&
        (document.activeElement === first ||
          !document.activeElement.closest(".sidebar"))
      ) {
        event.preventDefault();
        last?.focus();
      } else if (
        !event.shiftKey &&
        (document.activeElement === last ||
          !document.activeElement.closest(".sidebar"))
      ) {
        event.preventDefault();
        first?.focus();
      }
    }
    return;
  }
  if (taskController.handleKeydown(event)) return;
  if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "k") {
    if (detailDialog.open || createDialog.open || bulkDialog.open) return;
    event.preventDefault();
    prototypeShell.openSearch();
  }
  const tabSelector =
    '[role="tab"], [data-action="overview-tab"], [data-action="trace-tab"]';
  const focused = event.target.closest(tabSelector);
  if (
    focused &&
    ["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)
  ) {
    event.preventDefault();
    const tabs = [
      ...focused
        .closest('[role="tablist"], [role="group"]')
        .querySelectorAll(tabSelector),
    ];
    const index = tabs.indexOf(focused);
    const next =
      event.key === "Home"
        ? 0
        : event.key === "End"
          ? tabs.length - 1
          : (index + (event.key === "ArrowRight" ? 1 : -1) + tabs.length) %
            tabs.length;
    tabs[next].click();
  }
});
for (const dialog of [detailDialog, createDialog, bulkDialog])
  dialog.addEventListener("click", (event) => {
    if (event.target !== dialog) return;
    const rect = dialog.getBoundingClientRect();
    if (
      event.clientX < rect.left ||
      event.clientX > rect.right ||
      event.clientY < rect.top ||
      event.clientY > rect.bottom
    )
      dialog.close();
  });
function applySidebarLayout(collapsed, width) {
  const root = document.documentElement;
  root.dataset.sidebar = collapsed ? "collapsed" : "expanded";
  if (mobileViewport.matches) {
    root.style.removeProperty("--sidebar");
    root.style.removeProperty("--nav-width");
    return;
  }
  // Preserve the shared ui.css sizing contract for legacy consumers.
  root.style.setProperty("--sidebar", collapsed ? "64px" : `${width ?? expandedWidth}px`);
  root.style.setProperty("--nav-width", `${collapsed ? railWidth : width ?? expandedWidth}px`);
}

function setSidebarCollapsed(collapsed) {
  state.sidebarCollapsed = collapsed;
  if (chatFocusView()) state.navExpandedInChat = !collapsed;
  try {
    localStorage.setItem("heal-sidebar-collapsed", collapsed ? "1" : "0");
  } catch {}
}
function toggleSidebar() {
  setSidebarCollapsed(!state.sidebarCollapsed);
  render();
}

function setSidebarWidth(width) {
  setSidebarCollapsed(width < 132);
  if (!state.sidebarCollapsed) state.sidebarWidth = Math.min(360, Math.max(160, width));
  try {
    if (state.sidebarWidth != null)
      localStorage.setItem("heal-sidebar-width", String(state.sidebarWidth));
  } catch {}
  render();
}

// Drag the sidebar edge to resize; dragging narrow collapses to the icon
// rail, double-click toggles. Width persists across sessions.
document.addEventListener("pointerdown", (event) => {
  const handle = event.target.closest?.("[data-sidebar-resize]");
  if (!handle || mobileViewport.matches || event.button !== 0 || event.isPrimary === false) return;
  event.preventDefault();
  const startX = event.clientX;
  const startWidth = event.target.closest(".sidebar")?.offsetWidth ?? startX;
  const pointer = event.pointerId;
  let moved = false;
  document.body.classList.add("sidebar-resizing");
  const move = (e) => {
    if (e.pointerId !== pointer) return;
    const width = Math.round(startWidth + e.clientX - startX);
    if (Math.abs(e.clientX - startX) > 3) moved = true;
    if (!moved) return;
    applySidebarLayout(width < 132, Math.min(360, Math.max(160, width)));
  };
  const up = (e) => {
    if (e.pointerId !== pointer) return;
    window.removeEventListener("pointermove", move);
    window.removeEventListener("pointerup", up);
    window.removeEventListener("pointercancel", up);
    document.body.classList.remove("sidebar-resizing");
    if (!moved) return;
    if (e.type === "pointercancel") {
      render();
      return;
    }
    setSidebarWidth(Math.round(startWidth + e.clientX - startX));
  };
  window.addEventListener("pointercancel", up);
  window.addEventListener("pointermove", move);
  window.addEventListener("pointerup", up);
});
document.addEventListener("dblclick", (event) => {
  if (mobileViewport.matches || !event.target.closest?.("[data-sidebar-resize]")) return;
  toggleSidebar();
});
mobileViewport.addEventListener("change", () => {
  if (!mobileViewport.matches) state.mobileNav = false;
  render();
});
render();
loadData();
// Poll only when it cannot interrupt input or a confirmation workflow.
setInterval(() => {
  const active = document.activeElement;
  if (
    state.mode !== "live" ||
    document.hidden ||
    state.pausedReport ||
    state.authRequired ||
    state.loading ||
    state.refreshing ||
    state.pendingAction ||
    state.monitoringDirty ||
    state.approvalComment ||
    state.reconciliationDraft ||
    createDialog.open ||
    bulkDialog.open ||
    (detailDialog.open && !state.selectedTask) ||
    active?.matches?.("input,textarea,select,[contenteditable='true']")
  )
    return;
  void loadData("live", { background: true });
}, 15000);
