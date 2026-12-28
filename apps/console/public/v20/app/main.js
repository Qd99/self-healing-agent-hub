import { renderHealing } from "../domains/healing/index.js";
import { createV20Client } from "../api/client.js";
import { taskPriorities, taskTypes } from "../api/contract.generated.js";
import { createSessionController } from "../session/controller.js";
import { e, renderSession } from "../shared/view.js";
import { listTable, panel, text } from "../shared/workspace.js";
import {
  overviewModel,
  renderCreateTask,
  renderOverview,
  projectTaskList,
  renderProjectTasks,
  renderTaskDetail,
  renderTaskOperations,
  renderTasks,
  taskDetail,
  taskListModel,
  taskOffers,
} from "../domains/tasks/index.js";
import { projectScope, retainDeliveryExpansion } from "../shared/delivery-model.js";
import { renderDelivery } from "../domains/delivery/index.js";
import {
  renderSettings,
} from "../domains/operations/index.js";
import { renderOverviewSources } from "../domains/overview/index.js";
import { activityPageModel, renderAudit } from "../domains/activity/index.js";
import { knowledgePages, renderKnowledgePage } from "../domains/knowledge/index.js";
import { renderWorkersPage } from "../domains/workers/index.js";
import { renderRadarPage } from "../domains/radar/index.js";
import * as autoloopViews from "../domains/autoloop/index.js";
import {
  ensureGovernanceStyle,
  governanceTabFromKey,
  isGovernanceTab,
  renderGovernanceChoices,
  renderTestingGovernance,
  renderTests,
} from "../domains/analysis/index.js";
import { historyNavigation, renderAlertHistory } from "../domains/monitor/index.js";
import { renderRequirements, requirementRecord } from "../domains/approvals/index.js";
import { renderMonitor } from "../domains/observability/index.js";
import { renderTrace } from "../domains/trace/index.js";
import { paintDeliveryCanvas } from "./delivery-canvas-paint.js";
import { changeDeliverySelection, createDeliveryCanvasController } from "./delivery-canvas-controller.js";
import { createTracePager } from "./trace-pager.js";
import { governanceHref, isLegacyHash, parseRoute, routeHref } from "./routes.js";
import {
  advancedPage,
  jenkinsBuildBinding,
  createWorkspaceLoader,
  monitorSelection,
  requirementsSelection,
  workspaceRequests,
} from "./workspace-resources.js";
import { renderJenkins } from "../domains/jenkins/index.js";
import { renderConnectionSources } from "../domains/settings/index.js";
import { renderShell } from "./layout.js";
import { canOperate, commandFor } from "./commands.js";

/** Composition root: views only receive the current UI models and commands. */
export function mountConsole({
  root,
  detailDialog,
  host = globalThis.window,
  api = createV20Client(),
  storage,
  now,
}) {
  const doc = root.ownerDocument;
  let route = parseRoute(host.location.hash),
    query = "",
    page = 1,
    auditQuery = "",
    auditScope = "current",
    auditPage = 1,
    deliveryQuery = "",
    deliveryStatus = "all",
    expandedDelivery = new Set(),
    governanceTab = "info",
    governanceFilter = "",
    governancePaint = null;
  let sessionState = { status: "loading", snapshot: null, error: null };
  let creating = false,
    disposed = false,
    readCycle = 0,
    busy = false,
    feedback = {},
    monitorReceipt = null;
  const freshFilters = () => ({query:"",state:"all",page:1});
  let projectFilters = freshFilters();
  const drafts = new Map(),
    selected = new Map();
  const getPreference = (key) => {
    try {
      return host.localStorage?.getItem(key);
    } catch {
      return null;
    }
  };
  const setPreference = (key, value) => {
    try {
      host.localStorage?.setItem(key, value);
    } catch {
      /* Optional. */
    }
  };
  let theme =
    getPreference("heal-v20-theme") ||
    (host.matchMedia?.("(prefers-color-scheme: dark)").matches
      ? "dark"
      : "light");
  if (!["light", "dark"].includes(theme)) theme = "light";
  let collapsed = getPreference("heal-v20-sidebar") === "collapsed";
  const localTask = (taskId) =>
    routeHref({ page: "tasks", taskId, scope: route.scope });
  const can = (action, kind) => canOperate(sessionState, action, kind);
  const isTab = (name) => route.page === name;
  const taskList = () =>
    taskListModel(sessionState.snapshot, { query, page, scope: route.scope });
  const draft = (action, id) => drafts.get(`${action}:${id ?? ""}`) ?? {};
  const deliveryCanvas = createDeliveryCanvasController({
    read: (id, options) => api.readExisting(id, options),
    render: () => {
      if (isTab("delivery")) paintDeliveryCanvas(root, sessionState.snapshot, deliveryCanvas.state(), { deliveryQuery, deliveryStatus });
    },
    onUnauthorized: () => session.refresh(),
  });
  const tracePager = createTracePager(api, render);
  const workspace = createWorkspaceLoader({
    api,
    onChange: () => { if (!patchGovernanceChoices()) render(); },
    onUnauthorized: () => {
      void session.refresh();
    },
  });
  // A list completion or local filter must not discard a reader's native
  // disclosure, selection or keyboard focus in an unchanged exact detail.
  function patchGovernanceChoices() {
    const p = governancePaint, ws = workspace.state();
    if (!p || p.route !== route || p.snapshot !== sessionState.snapshot ||
        sessionState.snapshot?.capabilities?.testingGovernanceRead !== true ||
        p.tab !== governanceTab || p.detail !== ws.governanceDetail ||
        (p.list === ws.governanceList && p.filter === governanceFilter)) return false;
    const choices = root.querySelector("#gov-choices");
    if (!choices) return false;
    const refocus = doc.activeElement?.id === "gov-choose";
    choices.innerHTML = renderGovernanceChoices(ws.governanceList,route.governance,governanceHref,governanceFilter,ws.governanceDetail);
    if (refocus) doc.getElementById("gov-choose")?.focus({ preventScroll: true });
    p.list = ws.governanceList;
    p.filter = governanceFilter;
    return true;
  }
  function syncWorkspace() {
    const { snapshot, status, writePending } = sessionState;
    deliveryCanvas.bind(route.page === "delivery" && status === "ready" && !writePending ? snapshot : null);
    const scoped = snapshot && route.page === "trace" && status === "ready" && !writePending;
    const project = scoped ? projectScope(snapshot.project) : null;
    const workflow = route.record?.startsWith("workflow:") ? route.record.slice(9) : undefined;
    tracePager.bind(scoped ? JSON.stringify([project, snapshot.auth?.actor, route.record, readCycle]) : null,
      project, workflow);
    if (!snapshot) {
      workspace.dispose();
      return;
    }
    if (status !== "ready" || writePending) return;
    workspace.change(
      JSON.stringify([
        snapshot.project.id,
        snapshot.project.repo,
        snapshot.auth?.actor,
        route.page,
        route.record,
        route.governance,
        route.record === "unattended" && snapshot.capabilities?.testingGovernanceRead === true,
        readCycle,
        snapshot.configRevisions?.monitoring,
        route.page === "jenkins" ? jenkinsBuildBinding(snapshot) : null,
      ]),
      workspaceRequests(route, snapshot),
    );
  }
  function resetDelivery() {
    deliveryQuery = "";
    deliveryStatus = "all";
    expandedDelivery.clear();
    for (const detail of root.querySelectorAll("details[data-delivery-id][open]"))
      detail.open = false;
  }
  function onSession(next) {
    const previous = sessionState;
    sessionState = next;
    if (
      !next.snapshot ||
      projectScope(next.snapshot.project) !== projectScope(previous.snapshot?.project) ||
      next.snapshot.auth?.actor !== previous.snapshot?.auth?.actor
    ) {
      resetDelivery();
      auditQuery = ""; auditScope = "current"; auditPage = 1;
      governanceTab = "info";
      governanceFilter = "";
      governancePaint = null;
      projectFilters = freshFilters();
      selected.clear();
    }
    if (next.snapshot?.capabilities?.testingGovernanceRead !== true) {
      governanceTab = "info";
      governanceFilter = "";
      governancePaint = null;
    }
    if (!next.snapshot) {
      creating = false;
      selected.clear();
      drafts.clear();
      monitorReceipt = null;
      feedback = {};
    }
    if (
      next.status === "ready" &&
      (previous.status !== "ready" ||
        next.loadedAt !== previous.loadedAt ||
        next.snapshot?.revision !== previous.snapshot?.revision)
    )
      readCycle++;
    syncWorkspace();
    render();
  }
  const session = createSessionController({
    api,
    storage,
    now,
    onChange: onSession,
  });
  function pageContent(s) {
    const ws = workspace.state(),
      context = { taskHref: localTask, can };
    switch (route.page) {
      case "overview":
        return (
          renderOverview(overviewModel(s), context) +
          renderOverviewSources(s, ws.autoloop, { fresh: sessionState.status === "ready" && !sessionState.writePending }) +
          autoloopViews.renderAutoloopOverview(ws.autoloop)
        );
      case "tasks":
        if (route.taskView === "project") return renderProjectTasks(s, projectFilters,
          sessionState.status === "ready" && !sessionState.writePending);
        return '<p class="v-note">管理快照 · <a href="#tasks?view=project">查看当前项目任务（只读）</a></p>' + renderTasks(taskList(), {
          ...context,
          selected,
          canBulkCancel: can("taskBulk", "cancel"),
          canBulkRetry: can("taskBulk", "retry"),
        });
      case "requirements":
        return renderRequirements(
          ws,
          requirementsSelection(route.record),
          s,
          localTask,
          sessionState.status === "ready" && !sessionState.writePending,
        );
      case "trace": {
        const page = tracePager.view(ws.trace);
        return renderTrace({ ...ws, trace: page.source }, { ...route, views: autoloopViews, page });
      }
      case "tests":
        if (route.record === "unattended") {
          if (s.capabilities?.testingGovernanceRead !== true)
            return panel("测试", '<p>此入口未启用。</p><a href="#tests">返回测试页</a>');
          ensureGovernanceStyle(doc);
          governancePaint = { route, snapshot:s, tab:governanceTab, detail:ws.governanceDetail, list:ws.governanceList, filter:governanceFilter };
          return renderTestingGovernance(ws, route.governance, governanceHref, governanceTab, governanceFilter);
        }
        return renderTests(ws, advancedPage(route.record));
      case "delivery":
        return renderDelivery(s, { ...context, deliveryQuery, deliveryStatus, expanded: expandedDelivery, deliveryCanvas: deliveryCanvas.state() });
      case "jenkins":
        return renderJenkins(s, { ...context, draft: draft("jenkinsImport"),
          jenkinsBuilds: !jenkinsBuildBinding(s) ? { state: "unbound" } :
            sessionState.status === "ready" ? ws.jenkinsBuilds :
            { state: sessionState.status === "stale" ? "error" : "loading" },
        });
      case "monitor":
        if (route.record === "history") return renderAlertHistory(sessionState.status === "ready" ?
          ws.alertHistory : { state: sessionState.status === "stale" ? "error" : "loading" });
        return historyNavigation() + renderMonitor(
          ws,
          monitorSelection(route.record, s.monitoring?.namespaces ?? []),
          s.monitoring?.namespaces,
        );
      case "healing":
        return renderHealing(s, { ...context, autoloop: ws.autoloop, views: autoloopViews });
      case "workers":
        return renderWorkersPage(s, ws, autoloopViews, advancedPage(route.record), sessionState.status === "ready" && !sessionState.writePending);
      case "audit": {
        const model = activityPageModel(s, { auditQuery, auditScope, auditPage });
        auditPage = model.page;
        return renderAudit(s, { model, auditQuery, autoloop: ws.autoloop, views: autoloopViews });
      }
      case "knowledge":
        return renderKnowledgePage(ws, s.project, knowledgePages(route.record), sessionState.status === "ready" && !sessionState.writePending);
      case "radar":
        return renderRadarPage(ws, advancedPage(route.record), s.project, sessionState.status === "ready" && !sessionState.writePending);
      case "settings":
        return renderConnectionSources(s, sessionState.status) + renderSettings(s, ws, {
          ...context,
          draft: draft("monitoringUpdate"),
          monitoringCheck:
            monitorReceipt && monitorReceipt.config === JSON.stringify(s.monitoring)
              ? monitorReceipt.check
              : null,
        });
      default:
        return "";
    }
  }
  const note = () =>
    feedback.message
      ? `<div class="v-banner ${feedback.error ? "is-error" : ""}" role="${feedback.error ? "alert" : "status"}">${e(feedback.message)}</div>`
      : "";
  function bulkReport(report) {
    const rows = [
      ...report.applied.map((item) => [
        text(item.title),
        text(item.newId ? `已重试 · ${item.newId}` : "已受理"),
      ]),
      ...report.skipped.map((item) => [
        text(item.title),
        text(item.reason, "未受理"),
      ]),
    ];
    return panel("逐项回执", listTable(["任务", "结果"], rows));
  }
  function render() {
    if (disposed) return;
    const active = doc.activeElement;
    const governanceFocus = route.governance && ["v20-main", "gov-detail-title"].includes(active?.id) ? active.id : null;
    const focusedGovTab = route.governance && active?.dataset?.governanceTab;
    const filterCaret = route.governance && active?.id === "gov-filter" ? active.selectionStart : null;
    const focusedGovHref = route.governance && active?.closest?.(".gov-board") && active.getAttribute("href");
    const restore =
      active && root.contains(active) && active.id === "v20-task-query";
    const caret = restore ? active.selectionStart : null;
    const s = sessionState,
      snapshot = s.snapshot;
    doc.documentElement.dataset.theme = theme;
    // Preserve an in-flight form's DOM while unrelated read panels finish loading.
    const form = active?.closest?.("form[data-command], form[data-local]");
    if (
      form &&
      root.contains(form) &&
      !busy &&
      snapshot &&
      s.status === "ready" &&
      !s.writePending &&
      form.dataset.command === "monitoringUpdate"
    )
      return;
    for (const detail of root.querySelectorAll("details[data-delivery-id]")) {
      if (detail.open) expandedDelivery.add(detail.dataset.deliveryId);
      else expandedDelivery.delete(detail.dataset.deliveryId);
    }
    if (!snapshot) expandedDelivery.clear();
    else if (expandedDelivery.size)
      expandedDelivery = retainDeliveryExpansion(snapshot, expandedDelivery);
    governancePaint = null;
    root.innerHTML = renderShell({
      route,
      snapshot,
      session: s,
      theme,
      collapsed,
      canCreate:
        route.taskView !== "project" && ["overview", "tasks"].includes(route.page) &&
        can("taskCreate") &&
        !busy,
      feedback:
        !creating && !route.taskId
          ? note() + (feedback.report ? bulkReport(feedback.report) : "")
          : "",
      content: snapshot ? pageContent(snapshot) : renderSession(s),
    });
    if (governanceFocus) doc.getElementById(governanceFocus)?.focus({ preventScroll: true });
    else if (isGovernanceTab(focusedGovTab)) doc.getElementById("gov-tab-" + governanceTab)?.focus({ preventScroll: true });
    else if (filterCaret != null) {
      const filter = doc.getElementById("gov-filter");
      filter?.focus({ preventScroll: true });
      filter?.setSelectionRange?.(filterCaret, filterCaret);
    }
    else if (focusedGovHref) [...root.querySelectorAll(".gov-board a")].find(a =>
      a.getAttribute("href") === focusedGovHref)?.focus({ preventScroll: true });
    if (restore) {
      const input = root.querySelector("#v20-task-query");
      input?.focus({ preventScroll: true });
      if (caret !== null) {
        try {
          input?.setSelectionRange(caret, caret);
        } catch {
          /* Search without selection API. */
        }
      }
    }
    let body = "";
    if (snapshot && creating)
      body = renderCreateTask(
        snapshot,
        taskTypes,
        taskPriorities,
        draft("taskCreate"),
        !can("taskCreate") || busy,
      );
    else if (snapshot && route.taskId) {
      const item = snapshot.tasks.find((x) => x.task.id === route.taskId);
      body =
        renderTaskDetail(taskDetail(snapshot, route.taskId)) +
        renderTaskOperations(
          item,
          taskOffers(item, (action) => !busy && can(action)),
          {
            ...draft("approvalDecide", route.taskId),
            ...draft("taskReconcile", route.taskId),
          },
        );
    }
    if (!body) {
      if (detailDialog.open) detailDialog.close();
      detailDialog.innerHTML = "";
      return;
    }
    detailDialog.innerHTML = note() + body;
    if (!detailDialog.open) detailDialog.showModal();
  }
  function setRoute(next, writeHash = true) {
    if (next.taskView !== route.taskView) { projectFilters = freshFilters(); selected.clear(); }
    if (next.scope !== route.scope) resetDelivery();
    if (next.page !== route.page || next.scope !== route.scope) {
      page = 1;
      query = "";
      selected.clear();
    }
    if (
      next.page !== route.page ||
      next.taskId !== route.taskId ||
      next.taskView !== route.taskView ||
      next.record !== route.record
    ) {
      creating = false;
      feedback = {};
    }
    const focusGovernance = next.page === "tests" && next.record === "unattended" && sessionState.snapshot?.capabilities?.testingGovernanceRead === true;
    if (next.record !== route.record || next.page !== route.page || next.governance?.page !== route.governance?.page)
      governanceFilter = "";
    if (next.record !== route.record || next.page !== route.page ||
      next.governance?.page !== route.governance?.page || next.governance?.batchId !== route.governance?.batchId ||
      next.governance?.revision !== route.governance?.revision) governanceTab = "info";
    route = next;
    if (writeHash) host.location.hash = routeHref(next);
    syncWorkspace();
    render();
    if (focusGovernance) {
      const heading = doc.getElementById(next.governance?.batchId ? "gov-detail-title" : "v20-main");
      heading?.focus({ preventScroll: true });
      if (next.governance?.batchId && host.matchMedia?.("(max-width: 900px)").matches)
        heading?.scrollIntoView?.({ block: "nearest" });
    }
  }
  function closeDetail() {
    const id = route.taskId;
    creating = false;
    feedback = {};
    if (id) setRoute({ ...route, taskId: null });
    else render();
    const link =
      id &&
      [...root.querySelectorAll("a")].find(
        (a) => a.getAttribute("href") === localTask(id),
      );
    (link || doc.getElementById("v20-main"))?.focus({ preventScroll: true });
  }
  function values(form) {
    return Object.fromEntries(
      [...new FormData(form).entries()]
        .filter(([, v]) => typeof v === "string")
        .map(([key, v]) => [key, v.trim()]),
    );
  }
  function setDraft(form, value) {
    const key = `${form.dataset.command}:${form.dataset.id ?? ""}`;
    if (!drafts.has(key) && drafts.size >= 50)
      drafts.delete(drafts.keys().next().value);
    drafts.set(key, value);
    return key;
  }
  async function submit(event) {
    const form = event.target;
    event.preventDefault();
    if (form.id === "v20-login-form") {
      const input = form.elements.namedItem("token"),
        token = input.value;
      input.value = "";
      form.reset();
      return session.login(token);
    }
    if (form.dataset?.local && sessionState.snapshot) {
      const value = values(form);
      const local = form.dataset.local;
      if (local === "project-task-filter" && route.taskView === "project") {
        projectFilters = {query: String(value.q ?? "").slice(0,200),state: value.state || "all",page:1};
        return render();
      }
      if (local === "delivery" && isTab("delivery")) {
        deliveryQuery = (value.deliveryQuery ?? "").slice(0, 200);
        deliveryStatus = value.deliveryStatus || "all";
        return render();
      }
      if (local === "audit" && isTab("audit")) {
        auditQuery = String(value.query ?? "").slice(0, 200);
        auditPage = 1;
        return render();
      }
      if (local === "requirements" && isTab("requirements"))
        return setRoute({
          ...route,
          record: requirementRecord(
            requirementsSelection(`${value.mode}:${value.state}:${value.page}`),
          ),
        });
      if (local === "monitor" && isTab("monitor")) {
        const args = monitorSelection(
          `${value.metric}:${value.range}:${value.namespace ?? ""}`,
          sessionState.snapshot.monitoring?.namespaces ?? [],
        );
        return setRoute({
          ...route,
          record: `${args.metric}:${args.range}:${args.namespace ?? ""}`,
        });
      }
      if (local === "trace" && isTab("trace"))
        return setRoute({
          ...route,
          record: /^[A-Za-z0-9][A-Za-z0-9._:-]{0,159}$/.test(
            value.workflow || "",
          )
            ? `workflow:${value.workflow}`
            : undefined,
        });
      if (local === "advanced-page" && isTab("tests"))
        return setRoute({ ...route, record: String(advancedPage(value.page)) });
      return;
    }
    if (route.taskView === "project" || !form.dataset?.command || !sessionState.snapshot || busy) return;
    const action = form.dataset.command,
      id = form.dataset.id;
    const submitted = values(form),
      key = setDraft(form, submitted);
    if (action === "taskBulk")
      submitted.type = event.submitter?.value || submitted.type;
    let command;
    try {
      command = commandFor(sessionState, {
        action,
        id,
        values: submitted,
        selected: [...selected.values()],
      });
    } catch (error) {
      feedback = { message: error.message, error: true };
      return render();
    }
    if (command.confirmation && host.confirm?.(command.confirmation) !== true)
      return;
    busy = true;
    feedback = {};
    try {
      const result = await session.execute(command.action, command.options);
      if (!result || disposed) return;
      drafts.delete(key);
      if (result.check)
        monitorReceipt = {
          config: JSON.stringify(result.monitoring),
          check: result.check,
        };
      if (action === "monitoringUpdate") monitorReceipt = null;
      if (action === "taskBulk") selected.clear();
      if (action === "taskCreate" || action === "taskRetry")
        setRoute({ page: "tasks", scope: "all", taskId: result.taskId });
      feedback = {
        message: result.message || "已收到服务端回执。",
        report: result.report,
      };
    } catch (error) {
      feedback = {
        message:
          error.status >= 500
            ? "接口暂不可用，请刷新核对后再操作。"
            : error.message || "操作未完成，请核对后再操作。",
        error: true,
      };
    } finally {
      busy = false;
      render();
    }
  }
  function selectGovernanceTab(tab) {
    if (!isGovernanceTab(tab) || !route.governance?.batchId ||
        sessionState.snapshot?.capabilities?.testingGovernanceRead !== true) return;
    if (governanceTab !== tab) {
      governanceTab = tab;
      render();
    }
    doc.getElementById("gov-tab-" + tab)?.focus({ preventScroll: true });
  }
  function governanceKey(event) {
    const current = event.target.dataset?.governanceTab;
    if (!current) return;
    const next = governanceTabFromKey(current, event.key);
    if (next) {
      event.preventDefault();
      selectGovernanceTab(next);
    }
  }
  async function click(event) {
    const tab = event.target.closest?.("[data-governance-tab]");
    if (tab) return selectGovernanceTab(tab.dataset.governanceTab);
    const btn = event.target.closest?.("[data-action]");
    if (btn && !btn.disabled) {
      const name = btn.dataset.action;
      if (name === "trace-page-next" && isTab("trace") && sessionState.status === "ready")
        return tracePager.next(workspace.state().trace);
      if (name === "trace-page-first" && isTab("trace")) {
        tracePager.reset(); return render();
      }
      if (route.taskView === "project" && ["project-task-next","project-task-prev"].includes(name)) {
        const view = projectTaskList(sessionState.snapshot, projectFilters);
        projectFilters.page = Math.max(1, Math.min(view.pageCount, view.page + (name === "project-task-next" ? 1 : -1)));
        return render();
      }
      if (name === "audit-page" && isTab("audit")) {
        auditPage = Number(btn.dataset.page);
        return render();
      }
      if (name === "audit-scope" && isTab("audit")) {
        if (!["current", "history"].includes(btn.dataset.scopeKey)) return;
        auditScope = btn.dataset.scopeKey; auditPage = 1; auditQuery = "";
        return render();
      }
      if (name === "refresh") {
        readCycle++;
        return session.refresh();
      }
      if (["logout", "retry-logout"].includes(name)) return session.logout();
      if (name === "confirm-logout")
        return session.logout({ currentSession: true });
      if (name === "close-detail") return closeDetail();
      if (name === "delivery-read" && isTab("delivery")) return deliveryCanvas.refresh();
      if (name === "clear-delivery" && isTab("delivery")) {
        resetDelivery();
        return render();
      }
      if (name === "open-create" && route.taskView !== "project" && can("taskCreate")) {
        creating = true;
        feedback = {};
        return render();
      }
      if (name === "skip-main") {
        event.preventDefault();
        doc.getElementById("v20-main")?.focus();
        return;
      }
      if (name === "theme") {
        theme = theme === "light" ? "dark" : "light";
        setPreference("heal-v20-theme", theme);
        return render();
      }
      if (name === "collapse") {
        collapsed = !collapsed;
        setPreference("heal-v20-sidebar", collapsed ? "collapsed" : "expanded");
        return render();
      }
      if (name === "discard-monitor-draft") {
        if (host.confirm?.("确认放弃未保存的监控配置？") !== true) return;
        drafts.delete("monitoringUpdate:");
        feedback = {};
        readCycle++;
        return session.refresh();
      }
      if (name === "clear-selection") {
        selected.clear();
        return render();
      }
      if (name === "select-page" && isTab("tasks") && route.taskView !== "project") {
        for (const row of taskList().items)
          if (selected.size < 100)
            selected.set(row.id, { id: row.id, revision: row.revision });
        return render();
      }
    }
    const scope = event.target.closest?.("[data-scope]");
    if (scope)
      return setRoute({
        page: "tasks",
        taskId: null,
        scope: scope.dataset.scope,
      });
    const pager = event.target.closest?.("[data-page]");
    if (pager && !pager.disabled) {
      page = Number(pager.dataset.page);
      render();
    }
  }
  function input(event) {
    if (event.isComposing) return;
    if (isTab("delivery") && changeDeliverySelection(event, deliveryCanvas)) return;
    const el = event.target;
    if (route.governance && sessionState.snapshot?.capabilities?.testingGovernanceRead === true) {
      if (el.id === "gov-filter") {
        const value = el.value.slice(0,200);
        if (value !== governanceFilter) {
          governanceFilter = value;
          if (!patchGovernanceChoices()) render();
        }
        return;
      }
      if (el.id === "gov-choose") {
        const source = workspace.state().governanceList;
        if (source?.state !== "ready") return;
        const pageData = source.value, clear = governanceHref(route.governance.page);
        const value = el.value;
        if (value !== routeHref(route) && (value === clear || pageData.items?.some(row =>
          value === governanceHref(pageData.page,row.batchId,row.revision)))) setRoute(parseRoute(value));
        return;
      }
    }
    if (el.id === "v20-task-query") {
      const next = el.value.slice(0, 200);
      if (next !== query) {
        query = next;
        page = 1;
        selected.clear();
        render();
      }
      return;
    }
    const id = el.dataset?.selectTask;
    if (id && isTab("tasks") && route.taskView !== "project" && sessionState.snapshot) {
      const row = taskList().items.find((x) => x.id === id);
      if (!el.checked) selected.delete(id);
      else if (row && selected.size < 100)
        selected.set(id, { id, revision: row.revision });
      return render();
    }
    const form = el.closest?.("form[data-command]");
    if (form) setDraft(form, values(form));
  }
  function normalizeHash() {
    const current = parseRoute(host.location.hash);
    if (isLegacyHash(host.location.hash) || !host.location.hash) {
      const url = routeHref(current);
      if (host.history?.replaceState) host.history.replaceState(null, "", url);
      else host.location.hash = url;
    }
    return current;
  }
  const changed = () => setRoute(normalizeHash(), false);
  const cancelled = (event) => {
    event.preventDefault();
    closeDetail();
  };
  const rootEvents = {
    click,
    keydown: governanceKey,
    submit,
    input,
    change: input,
    compositionend: input,
  };
  const dialogEvents = {
    click,
    submit,
    input,
    change: input,
    cancel: cancelled,
  };
  for (const [name, fn] of Object.entries(rootEvents))
    root.addEventListener(name, fn);
  for (const [name, fn] of Object.entries(dialogEvents))
    detailDialog.addEventListener(name, fn);
  host.addEventListener("hashchange", changed);
  route = normalizeHash();
  render();
  const ready = session.start();
  return {
    ready,
    dispose() {
      disposed = true;
      tracePager.reset();
      deliveryCanvas.bind(null);
      session.dispose();
      workspace.dispose();
      for (const [name, fn] of Object.entries(rootEvents))
        root.removeEventListener(name, fn);
      for (const [name, fn] of Object.entries(dialogEvents))
        detailDialog.removeEventListener(name, fn);
      host.removeEventListener("hashchange", changed);
      if (detailDialog.open) detailDialog.close();
      detailDialog.innerHTML = "";
      root.innerHTML = "";
    },
  };
}

if (typeof document !== "undefined" && document.getElementById("v20-app"))
  mountConsole({
    root: document.getElementById("v20-app"),
    detailDialog: document.getElementById("v20-task-detail"),
  });
