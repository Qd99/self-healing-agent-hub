import { createV20Client } from "../api/client.js";
import { createEventStream } from "../api/sse.js";
import { createSessionController } from "../session/controller.js";
import { e, icon, renderSession } from "../shared/view.js";
import { can, readonlyReason } from "../shared/can.js";
import { createRequestLock } from "../shared/can.js";
import {
  collectApprovals,
  decisionBody,
  latestHandler,
  pendingCount,
  renderApprovalModal,
  renderApprovalsPage,
  renderInspector,
  inspectorEmptyCopy,
} from "../domains/approvals/index.js";
import { overviewState, renderOverviewPage } from "../domains/overview/index.js";
import {
  exportSummary,
  renderBulkDialog,
  renderCreateTaskDialog,
  renderMuseTasks,
  renderTaskInspector,
  retryBlocked,
  tasksPageState,
} from "../domains/tasks/index.js";
import { loadChatState, renderChatPage, renderRoomNav } from "../domains/chat/index.js";
import {
  loadAgentsState,
  renderAgentsPage,
  renderRevokeDialog,
} from "../domains/agents/index.js";
import {
  readFullConfig,
  renderConfigDrawer,
  renderRotateDialog,
  saveMergedConfig,
  writeAllowed,
} from "../domains/config/index.js";
import { renderConnectionSources } from "../domains/settings/index.js";
import {
  loadRequirements,
  loadIssueDraft,
  renderRequirementsPage,
} from "../domains/requirements/index.js";
import { loadTrace, renderTracePage } from "../domains/trace/index.js";
import {
  checkMonitoring,
  loadMetrics,
  monitoringBody,
  renderMetricsPage,
  saveMonitoring,
} from "../domains/metrics/index.js";
import {
  ackAlert,
  escalateAlert,
  loadHealing,
  renderHealingPage,
  repairFinding,
  resolveAlert,
  silenceAlert,
} from "../domains/healing/index.js";
import {
  loadEngine,
  renderEnginePage,
  saveBudget,
  saveTrust,
  simulateRule,
  toggleRule,
} from "../domains/engine/index.js";
import {
  importJenkins,
  loadJenkins,
  loadJenkinsDetail,
  loadJenkinsConsole,
  renderJenkinsConfirm,
  renderJenkinsInspector,
  renderJenkinsPage,
  triggerJenkins,
  classifyJenkinsJob,
} from "../domains/jenkins/index.js";
import {
  exportActivity,
  activityMuseModel,
  renderActivityPage,
} from "../domains/activity/index.js";
import { loadTests, renderTestsPage, triggerEval } from "../domains/tests/index.js";
import {
  loadDelivery,
  mutateDelivery,
  renderDeliveryConfirm,
  renderDeliveryPage,
} from "../domains/delivery/index.js";
import {
  loadKnowledge,
  renderKnowledgeMusePage,
  saveKnowledgeDoc,
} from "../domains/knowledge/index.js";
import { loadRadar, registerRadar, renderRadarPageMuse } from "../domains/radar/index.js";
import {
  isMuseLegacyHash,
  museGroups,
  museHref,
  museRegistry,
  parseMuseRoute,
} from "./muse-routes.js";

const TAB_KEY = "heal-muse-tabs";
const THEME_KEY = "heal-muse-theme";
const SIDE_KEY = "heal-muse-sidebar";
const WIDTH_KEY = "heal-muse-side-w";

export function isDemoMode(search = globalThis.location?.search ?? "") {
  return new URLSearchParams(search).get("demo") === "1";
}

function readPref(host, key, fallback = null) {
  try {
    return host.localStorage?.getItem(key) ?? fallback;
  } catch {
    return fallback;
  }
}
function writePref(host, key, value) {
  try {
    host.localStorage?.setItem(key, value);
  } catch {
    /* Optional. */
  }
}

function skeleton(title, detail) {
  return `<section class="muse-skel"><h1>${e(title)}</h1><p>${e(detail)}</p></section>`;
}

function formValues(form, names) {
  const values = {};
  for (const name of names) {
    const field = form.elements?.namedItem?.(name);
    values[name] = field?.value ?? "";
  }
  return values;
}

export function mountMuse({
  root,
  host = globalThis.window,
  api = createV20Client(),
  storage,
  now,
  fetch: fetchImpl,
} = {}) {
  const doc = root.ownerDocument;
  const demo = isDemoMode(host.location?.search ?? "");
  let route = parseMuseRoute(host.location.hash);
  let sessionState = { status: "loading", snapshot: null, error: null };
  let theme =
    readPref(host, THEME_KEY) ||
    (host.matchMedia?.("(prefers-color-scheme: dark)").matches ? "dark" : "light");
  if (!["light", "dark"].includes(theme)) theme = "light";
  let collapsed = readPref(host, SIDE_KEY) === "collapsed";
  let sideWidth = Number(readPref(host, WIDTH_KEY, "232")) || 232;
  let tabs = [];
  try {
    tabs = JSON.parse(readPref(host, TAB_KEY, "[]"));
  } catch {
    tabs = [];
  }
  if (!Array.isArray(tabs) || !tabs.length) tabs = [{ page: "overview" }];
  let closedTabs = [];
  let paletteOpen = false;
  let paletteQuery = "";
  let configOpen = Boolean(route.openConfig);
  let inspectorTab = 0;
  let inspectorOpen = true;
  let navOpen = false;
  let approvalUi = {
    status: "待处理",
    query: "",
    sla: "全部",
    selectedId: route.approvalId,
    conflict: null,
  };
  let modal = null;
  let busy = false;
  let sse = { status: "connecting", attempt: 0, lastEventAt: 0 };
  let streamStarted = false;
  let disposed = false;
  const clock = () => (typeof now === "function" ? now() : Date.now());
  const writeLock = createRequestLock();
  let taskUi = {
    query: "",
    page: route.pageNo || 1,
    view: route.view || "list",
    selected: new Map(),
    createOpen: false,
    createDraft: {},
    bulkType: null,
    error: null,
  };
  let overviewDays = route.days || 7;
  let metricsState = { state: "unconfigured" };
  let chatState = { rooms: [], room: null, messages: [], runs: [], error: null };
  let dmState = { rooms: [], room: null, messages: [], runs: [], error: null };
  let chatDraft = "";
  let agentsState = { agents: [], runtimes: [], error: null };
  let pairing = { step: 1, code: null, expiresAt: null, copied: false };
  let revokeTarget = null;
  let rotateOpen = false;
  let configState = {
    agents: [],
    agentId: null,
    config: null,
    usage: null,
    loadedAt: null,
    error: null,
    rotatedOnce: null,
    pendingKey: "",
  };
  let pageError = null;
  let monitorOpen = Boolean(route.openMonitor);
  let phase3 = {
    requirements: {},
    trace: {},
    metrics: {},
    healing: {},
    engine: {},
    jenkins: {},
  };
  let reqUi = { issueNumber: null };
  let metricsUi = { monitorOpen, conflict: null, check: null, draft: null, draftRevision: null };
  let healingUi = { confirm: null };
  let engineUi = { conflict: null, simType: "lint-error" };
  let jenkinsUi = {
    buildNumber: "",
    jobName: "all",
    status: "all",
    query: "",
    selected: null,
    logOpen: false,
    part: "logs",
    page: 1,
    stageId: null,
    consoleStart: 0,
    confirm: null,
    notice: "",
    noticeError: false,
  };
  let jenkinsSeq = 0;
  let jenkinsAbort = null;
  let activityUi = { query: "", page: 1, pageSize: 15, exportText: "" };
  const jenkinsLock = createRequestLock();
  const deliveryLock = createRequestLock();
  let phase4 = { tests: {}, delivery: {}, knowledge: {}, radar: {} };
  let testsUi = { tab: "runs" };
  let deliveryUi = { confirm: null };
  let knowledgeUi = { query: "", selectedId: null, editing: false };

  const persistTabs = () => writePref(host, TAB_KEY, JSON.stringify(tabs));
  const openTab = (page) => {
    if (!tabs.some((tab) => tab.page === page)) tabs.push({ page });
    persistTabs();
  };
  const writable = () => writeAllowed(sessionState.snapshot);

  async function callSuper(method, ...args) {
    if (typeof api.superagent === "function") return api.superagent(method, ...args);
    if (typeof api[method] === "function") return api[method](...args);
    throw Object.assign(new Error("协作接口未接入"), { status: 501 });
  }
  const superApi = { superagent: callSuper };

  const stream = createEventStream({
    ...(fetchImpl ? { fetchImpl } : {}),
    onStatus(next) {
      sse = next;
      const bar = root.querySelector("[data-sse-status]");
      if (bar) paintStatus(bar);
    },
    onEvent() {
      if (route.page === "activity" && sessionState.snapshot) void session.refresh();
    },
  });
  const session = createSessionController({
    api,
    storage,
    now,
    onChange(next) {
      sessionState = next;
      if (next.snapshot && !streamStarted) {
        streamStarted = true;
        stream.start();
      } else if (!next.snapshot && streamStarted) {
        streamStarted = false;
        stream.stop();
      }
      render();
      if (next.snapshot) void loadRouteData();
    },
  });

  async function loadJenkinsLog() {
    const selected = jenkinsUi.selected;
    const snapshot = sessionState.snapshot;
    if (!selected || !snapshot) return render();
    const feed = phase3.jenkins?.feeds?.[selected.jobName]?.value;
    const build = (feed?.items ?? []).find(
      (item) => item.number === selected.number && item.timestampMs === selected.timestampMs,
    );
    const stageId = jenkinsUi.stageId || build?.stages?.[0]?.id || null;
    jenkinsUi.stageId = stageId;
    const part = jenkinsUi.part || "logs";
    const source = feed?.sourceFingerprint || build?.sourceFingerprint;
    const jobQuery =
      selected.jobName && selected.jobName !== snapshot.integrations?.jenkins?.jobName
        ? { job: selected.jobName }
        : {};
    jenkinsAbort?.abort();
    jenkinsAbort = new AbortController();
    const seq = ++jenkinsSeq;
    let detail;
    if (part === "console" || (part === "logs" && !stageId)) {
      detail = await loadJenkinsConsole(
        api,
        {
          projectId: snapshot.project.id,
          source,
          number: selected.number,
          timestampMs: selected.timestampMs,
          start: jenkinsUi.consoleStart || 0,
          ...jobQuery,
        },
        { signal: jenkinsAbort.signal },
      );
      if (detail.state === "ready") detail = { ...detail, value: { ...detail.value, part: "console" } };
    } else {
      const query = {
        projectId: snapshot.project.id,
        source,
        number: selected.number,
        timestampMs: selected.timestampMs,
        part,
        ...jobQuery,
        ...(part === "logs" ? { stageId, ...(jenkinsUi.page > 1 ? { page: jenkinsUi.page } : {}) } : {}),
      };
      detail = await loadJenkinsDetail(
        { readExisting: (...args) => api.readExisting(...args) },
        query,
        { signal: jenkinsAbort.signal },
      );
      if (
        part === "logs" &&
        (detail.state === "forbidden" ||
          detail.value?.state === "forbidden" ||
          detail.value?.state === "not-collected")
      ) {
        const fallback = await loadJenkinsConsole(
          api,
          {
            projectId: snapshot.project.id,
            source,
            number: selected.number,
            timestampMs: selected.timestampMs,
            start: jenkinsUi.consoleStart || 0,
            ...jobQuery,
          },
          { signal: jenkinsAbort.signal },
        );
        if (fallback.state === "ready" && fallback.value?.data?.text) {
          detail = {
            ...fallback,
            value: { ...fallback.value, part: "console", fallbackFrom: detail.value?.state || detail.state },
          };
          jenkinsUi.part = "console";
        }
      }
    }
    if (seq !== jenkinsSeq || detail.state === "aborted") return;
    phase3.jenkins = { ...phase3.jenkins, detail };
    render();
  }

  async function loadRouteData() {
    if (!sessionState.snapshot) return;
    pageError = null;
    try {
      if (route.page === "overview" && typeof api.readExisting === "function") {
        try {
          const value = await api.readExisting("metricsRead", {
            query: { metric: "cpu", range: overviewDays === 1 ? "1h" : "7d" },
          });
          metricsState = { state: "ready", value };
        } catch {
          metricsState = { state: "unconfigured" };
        }
      }
      if (route.page === "chat" || route.page === "dm") {
        const loaded = await loadChatState(superApi, {
          roomId: route.roomId,
          dm: route.page === "dm",
        });
        if (route.page === "dm") dmState = loaded;
        else chatState = loaded;
      }
      if (route.page === "agents" || configOpen) {
        agentsState = await loadAgentsState(superApi);
        configState.agents = agentsState.agents;
        if (configOpen) await loadSelectedConfig(configState.agentId || agentsState.agents[0]?.id);
      }
      if (typeof api.hub === "function" || typeof api.readExisting === "function") {
        if (route.page === "requirements") {
          phase3.requirements = await loadRequirements({
            hub: (...args) => api.hub(...args),
            superagent: (...args) => callSuper(...args),
            readExisting: (...args) => api.readExisting(...args),
          });
          if (reqUi.issueNumber)
            phase3.requirements.draft = await loadIssueDraft(
              { readExisting: (...args) => api.readExisting(...args) },
              reqUi.issueNumber,
            );
        }
        if (route.page === "trace")
          phase3.trace = await loadTrace({
            hub: (...args) => (api.hub ? api.hub(...args) : Promise.reject(new Error("高级查询未接入"))),
            readExisting: (...args) => api.readExisting(...args),
          });
        if (route.page === "metrics")
          phase3.metrics = await loadMetrics({
            hub: (...args) => (api.hub ? api.hub(...args) : Promise.reject(Object.assign(new Error("AI 指标未接入"), { status: 422 }))),
            readExisting: (...args) => api.readExisting(...args),
          });
        if (route.page === "healing")
          phase3.healing = await loadHealing(
            {
              hub: (...args) => (api.hub ? api.hub(...args) : Promise.reject(Object.assign(new Error("告警源未接入"), { status: 422 }))),
            },
            sessionState.snapshot,
          );
        if (route.page === "engine")
          phase3.engine = await loadEngine({
            hub: (...args) => (api.hub ? api.hub(...args) : Promise.reject(new Error("引擎策略未接入"))),
          });
        if (route.page === "jenkins") {
          jenkinsAbort?.abort();
          jenkinsAbort = new AbortController();
          const seq = ++jenkinsSeq;
          const loaded = await loadJenkins(
            { readExisting: (...args) => api.readExisting(...args) },
            sessionState.snapshot,
            jenkinsUi,
            { signal: jenkinsAbort.signal, sequence: seq },
          );
          if (seq !== jenkinsSeq || loaded?.aborted) return;
          phase3.jenkins = loaded;
          if (jenkinsUi.logOpen && jenkinsUi.selected) await loadJenkinsLog();
        }
        if (route.page === "tests")
          phase4.tests = await loadTests(
            {
              hub: (...args) => api.hub(...args),
              readExisting: (...args) => api.readExisting(...args),
            },
            sessionState.snapshot,
            route,
          );
        if (route.page === "delivery")
          phase4.delivery = await loadDelivery({
            hub: (...args) => api.hub(...args),
            readExisting: (...args) => api.readExisting(...args),
          });
        if (route.page === "knowledge")
          phase4.knowledge = await loadKnowledge(
            {
              hub: (...args) => api.hub(...args),
              readExisting: (...args) => api.readExisting(...args),
            },
            knowledgeUi,
          );
        if (route.page === "radar")
          phase4.radar = await loadRadar({
            hub: (...args) => api.hub(...args),
            readExisting: (...args) => api.readExisting(...args),
          });
      }
    } catch (error) {
      pageError = error.message || "读取失败";
      if (route.page === "chat") chatState = { ...chatState, error: pageError };
      if (route.page === "dm") dmState = { ...dmState, error: pageError };
      if (route.page === "agents") agentsState = { ...agentsState, error: pageError };
      if (route.page === "tasks") taskUi.error = pageError;
    }
    render();
  }

  async function loadSelectedConfig(agentId) {
    if (!agentId) {
      configState = { ...configState, agentId: null, config: null, usage: null, loadedAt: null };
      return;
    }
    try {
      const config = await readFullConfig(superApi, agentId);
      let usage = null;
      try {
        usage = (await callSuper("superagentUsage", agentId)).usage;
      } catch {
        usage = { costTotal: 0, runCount: 0 };
      }
      configState = {
        ...configState,
        agentId,
        config,
        usage,
        loadedAt: config?.updatedAt ?? null,
        error: config ? null : "尚未读取到完整模型配置。",
        rotatedOnce: null,
      };
    } catch (error) {
      configState = {
        ...configState,
        agentId,
        config: null,
        loadedAt: null,
        error: error.message || "读取模型配置失败",
      };
    }
  }

  function paintStatus(bar) {
    const snap = sessionState.snapshot;
    const connected = sse.status === "connected";
    bar.className = `muse-status ${connected ? "is-live" : "is-down"}`;
    const link = connected
      ? "已连接"
      : sse.status === "reconnecting" || sse.attempt
        ? `已断开 / 重连中（第 ${sse.attempt} 次）`
        : "已断开";
    const last = sessionState.loadedAt
      ? new Intl.DateTimeFormat(undefined, {
          year: "numeric",
          month: "2-digit",
          day: "2-digit",
          hour: "2-digit",
          minute: "2-digit",
          second: "2-digit",
          hour12: false,
        }).format(new Date(sessionState.loadedAt))
      : "尚无快照";
    const online = (snap?.engines ?? []).filter((engine) => engine.implemented).length;
    const storage = snap?.storage
      ? `${snap.storage.status}${snap.storage.bytes != null ? ` · ${snap.storage.bytes} B` : ""}`
      : "存储未知";
    bar.innerHTML = `<span data-sse-status><i class="dot" aria-hidden="true"></i> ${e(link)}</span><span>最后快照 ${e(last)}</span><span>在线引擎 ${e(online)}</span><span>${e(storage)}${snap?.storage?.status === "read-only" ? " · 只读" : ""}</span><span>今日成本 未提供</span><span>${demo ? "demo" : "live"} · ${e(snap?.project?.id || "未登录")}</span>`;
  }

  function pageContent(snapshot) {
    switch (route.page) {
      case "overview":
        return renderOverviewPage(
          overviewState(snapshot, { days: overviewDays, now: clock() }, metricsState),
          { error: pageError },
        );
      case "tasks": {
        const state = tasksPageState(snapshot, {
          query: taskUi.query,
          scope: route.scope,
          source: route.source,
          page: taskUi.page,
          view: taskUi.view === "project" ? "list" : taskUi.view,
          taskId: route.taskId,
          day: route.day,
        });
        return renderMuseTasks(state.model, snapshot, taskUi, { error: taskUi.error });
      }
      case "requirements":
        return renderRequirementsPage(snapshot, phase3.requirements, reqUi);
      case "approvals":
        return renderApprovalsPage(snapshot, approvalUi, sessionState);
      case "metrics":
        return renderMetricsPage(snapshot, phase3.metrics, metricsUi);
      case "engine":
        return renderEnginePage(snapshot, phase3.engine, engineUi);
      case "trace":
        return renderTracePage(snapshot, phase3.trace);
      case "healing":
        return renderHealingPage(snapshot, phase3.healing, healingUi);
      case "jenkins":
        return renderJenkinsPage(snapshot, phase3.jenkins, jenkinsUi);
      case "activity":
        return renderActivityPage(snapshot, activityUi, sse);
      case "tests":
        return renderTestsPage(snapshot, phase4.tests, { ...testsUi, record: route.record });
      case "delivery":
        return renderDeliveryPage(snapshot, phase4.delivery);
      case "knowledge":
        return renderKnowledgeMusePage(snapshot, phase4.knowledge, knowledgeUi);
      case "radar":
        return renderRadarPageMuse(snapshot, phase4.radar);
      case "chat":
        return renderChatPage(chatState, snapshot, { draft: chatDraft, conflict: approvalUi.conflict }, {
          writable: writable(),
          approvals: collectApprovals(snapshot),
        });
      case "dm":
        return renderChatPage(dmState, snapshot, { draft: chatDraft, conflict: approvalUi.conflict }, {
          dm: true,
          writable: writable(),
          approvals: collectApprovals(snapshot),
        });
      case "agents":
        return renderAgentsPage(agentsState, pairing, snapshot, {
          demo,
          now: clock(),
          writable: writable(),
        });
      default:
        return skeleton(
          museRegistry[route.page]?.title || "页面",
          "此路由已登记。当前展示真实空态骨架，不填充演示数据。",
        );
    }
  }

  function renderShell(content) {
    const snapshot = sessionState.snapshot;
    const pending = snapshot ? pendingCount(snapshot) : 0;
    const nav = museGroups
      .map((group) => {
        const links = Object.entries(museRegistry)
          .filter(([, item]) => item.group === group)
          .map(([id, item]) => {
            const badge =
              id === "approvals" && pending
                ? `<span class="cnt" id="apprCnt">${pending}</span>`
                : "";
            const sub =
              id === "chat"
                ? renderRoomNav(chatState.rooms, chatState.room?.id)
                : id === "dm"
                  ? renderRoomNav(dmState.rooms, dmState.room?.id, { dm: true })
                  : "";
            return `<a class="${route.page === id ? "sel" : ""}" href="${museHref({ page: id })}" data-route="${e(id)}">${icon(item.icon, 15)}<span>${e(item.title)}</span>${badge}</a>${sub}`;
          })
          .join("");
        return `<h3>${e(group)}</h3>${links}`;
      })
      .join("");
    const tabHtml = tabs
      .map((tab) => {
        const item = museRegistry[tab.page] || museRegistry.overview;
        return `<button class="muse-tab ${route.page === tab.page ? "sel" : ""}" data-action="tab-switch" data-page="${e(tab.page)}">${e(item.title)}<span class="tx" data-action="tab-close" data-page="${e(tab.page)}">×</span></button>`;
      })
      .join("");
    const approvalItems = snapshot ? collectApprovals(snapshot) : [];
    if (route.page === "approvals" && !approvalUi.selectedId)
      approvalUi.selectedId =
        approvalItems.find((item) => item.status === "pending")?.id ||
        approvalItems[0]?.id ||
        null;
    const selected =
      route.page === "approvals"
        ? approvalItems.find((item) => item.id === approvalUi.selectedId)
        : null;
    let inspector = "";
    if (inspectorOpen && snapshot) {
      if (route.page === "tasks") {
        const row = route.taskId
          ? tasksPageState(snapshot, { taskId: route.taskId, query: taskUi.query, scope: route.scope, source: route.source, day: route.day }).selectedRow
          : null;
        inspector = `<aside class="muse-inspector" aria-label="检查器">${renderTaskInspector(row, inspectorTab, snapshot)}</aside>`;
      } else if (route.page === "jenkins") {
        inspector = `<aside class="muse-inspector" aria-label="检查器">${renderJenkinsInspector(snapshot, phase3.jenkins, jenkinsUi)}</aside>`;
      } else {
        inspector = `<aside class="muse-inspector" aria-label="检查器">${renderInspector(selected, inspectorTab, snapshot, inspectorEmptyCopy(route.page))}</aside>`;
      }
    }
    return `<div class="muse-app ${collapsed ? "is-collapsed" : ""} ${navOpen ? "nav-open" : ""}" style="--side-w:${sideWidth}px">
      <aside class="muse-sidebar" aria-label="主导航">
        <a class="muse-brand" href="#overview"><span class="mark">≋</span><span>heal.</span></a>
        <div class="muse-search"><button type="button" data-action="palette-open">搜索或跳转 ⌘K</button></div>
        <nav class="muse-nav">${nav}</nav>
        <div class="muse-sidefoot">
          <span class="avatar">${e((snapshot?.auth?.actor || "管").slice(0, 1))}</span>
          <b>${e(snapshot?.auth?.actor || "未登录")}</b>
          <button class="gear" id="sideGear" data-action="config-open" title="账号与工作空间" aria-label="打开配置">⚙</button>
        </div>
        <div class="muse-resize" data-resize="sidebar"></div>
      </aside>
      <div class="muse-main">
        <header class="muse-topbar">
          <button class="muse-topbtn" data-action="nav-toggle" aria-label="切换导航">☰</button>
          <div class="muse-tabs">${tabHtml}<button class="muse-topbtn" data-action="tab-restore" title="恢复关闭的标签">＋</button></div>
          <div class="muse-topacts">
            <button class="muse-topbtn" data-action="refresh">刷新</button>
            <button class="muse-topbtn" data-action="theme" aria-label="${theme === "light" ? "切换到深色主题" : "切换到浅色主题"}">${theme === "light" ? "深色" : "浅色"}</button>
            <button class="muse-topbtn" data-action="inspector-toggle">检查器</button>
            ${snapshot ? `<button class="muse-topbtn" data-action="logout">退出</button>` : ""}
          </div>
        </header>
        <div class="muse-body ${inspector ? "" : "no-inspector"}">
          <main class="muse-page" id="v20-main" tabindex="-1">${
            snapshot && readonlyReason(snapshot)
              ? `<div class="muse-banner is-warn">${e(readonlyReason(snapshot))}</div>`
              : ""
          }${content}</main>
          ${inspector}
        </div>
      </div>
      <footer class="muse-status" data-sse-status></footer>
    </div>
    ${paletteOpen ? renderPalette() : ""}
    ${configOpen ? renderConfig(snapshot) : ""}
    ${modal ? renderApprovalModal(modal.item, modal, busy) : ""}
    ${taskUi.createOpen && snapshot ? renderCreateTaskDialog(snapshot, taskUi.createDraft, !can(snapshot, "trigger") || busy) : ""}
    ${taskUi.bulkType ? renderBulkDialog(taskUi.bulkType, taskUi.selected.size, busy) : ""}
    ${revokeTarget ? renderRevokeDialog(revokeTarget) : ""}
    ${rotateOpen ? renderRotateDialog() : ""}
    ${deliveryUi.confirm ? renderDeliveryConfirm(deliveryUi.confirm, busy) : ""}
    ${jenkinsUi.confirm ? renderJenkinsConfirm(jenkinsUi.confirm, busy) : ""}`;
  }

  function renderPalette() {
    const q = paletteQuery.trim().toLowerCase();
    const rows = Object.entries(museRegistry)
      .filter(([, item]) => !q || item.title.toLowerCase().includes(q) || item.group.includes(q))
      .map(
        ([id, item]) =>
          `<li><button data-action="palette-go" data-page="${e(id)}">${e(item.group)} / ${e(item.title)}</button></li>`,
      )
      .join("");
    return `<div class="muse-overlay" data-action="palette-close"><div class="muse-palette" role="dialog" aria-label="命令面板"><input id="muse-palette-q" value="${e(paletteQuery)}" placeholder="跳转路由或搜索"><ul>${rows}</ul></div></div>`;
  }

  function renderConfig(snapshot) {
    return renderConfigDrawer(snapshot, configState, {
      connections: snapshot ? renderConnectionSources(snapshot, sessionState.status) : "<p>登录后显示连接状态。</p>",
    });
  }

  function render() {
    if (disposed) return;
    doc.documentElement.dataset.theme = theme;
    const snapshot = sessionState.snapshot;
    let content = snapshot ? "" : renderSession(sessionState);
    if (snapshot) {
      try {
        content = pageContent(snapshot);
      } catch (error) {
        content = `<div class="muse-banner is-error" role="alert">${e(error.message || "页面渲染失败")} <button class="muse-btn" data-action="refresh">重试</button></div>`;
      }
    }
    const active = doc.activeElement;
    const keepPalette = paletteOpen && active?.id === "muse-palette-q";
    const keepQuery = active?.id === "v20-task-query";
    const keepChat = active?.id === "v20-chat-input";
    const caret = keepPalette || keepQuery || keepChat ? active.selectionStart : null;
    root.innerHTML = renderShell(content);
    const bar = root.querySelector("[data-sse-status]");
    if (bar) paintStatus(bar);
    const restoreId = keepPalette ? "muse-palette-q" : keepQuery ? "v20-task-query" : keepChat ? "v20-chat-input" : null;
    if (restoreId) {
      const input = doc.getElementById?.(restoreId);
      input?.focus();
      if (caret != null) input?.setSelectionRange?.(caret, caret);
    }
  }

  function setRoute(next, writeHash = true) {
    route = next;
    openTab(next.page);
    if (next.openConfig) configOpen = true;
    if (next.openMonitor) {
      monitorOpen = true;
      metricsUi.monitorOpen = true;
    }
    if (next.page === "overview") overviewDays = next.days || 7;
    if (next.page === "tasks") {
      taskUi.page = next.pageNo || 1;
      taskUi.view = next.view || "list";
    }
    if (next.page === "approvals") {
      const items = collectApprovals(sessionState.snapshot);
      approvalUi.selectedId =
        next.approvalId ||
        approvalUi.selectedId ||
        items.find((item) => item.status === "pending")?.id ||
        items[0]?.id ||
        null;
    }
    if (writeHash) host.location.hash = museHref(next);
    render();
    if (sessionState.snapshot) void loadRouteData();
  }

  async function submitApproval() {
    if (!modal || busy || !sessionState.snapshot) return;
    busy = true;
    const item = modal.item;
    if (modal.decision === "reject" && !String(modal.comment || "").trim()) {
      modal.error = "拒绝必须填写理由。";
      busy = false;
      return render();
    }
    render();
    try {
      if (item.kind === "protected-path") {
        if (modal.step !== 2) {
          modal.step = 2;
          busy = false;
          return render();
        }
        await api.mutateExisting("protectedPathsApprove", {
          body: decisionBody(item, modal),
        });
      } else {
        await api.mutateExisting("approvalDecide", {
          id: item.id,
          body: decisionBody(item, modal),
        });
      }
      modal = null;
      approvalUi.conflict = null;
      await session.refresh();
    } catch (error) {
      if (error.status === 409) {
        await session.refresh();
        const latest = latestHandler(item, session.state().snapshot);
        approvalUi.conflict = latest;
        modal = null;
      } else if (error.status === 401) {
        modal = null;
      } else {
        approvalUi.conflict = null;
        sessionState = {
          ...sessionState,
          error: { message: error.message || "审批提交失败，请重试。" },
        };
      }
    } finally {
      busy = false;
      render();
    }
  }

  async function mutateTask(action, { id, body, key }) {
    const requestId = writeLock.begin(key);
    if (!requestId) return;
    busy = true;
    render();
    try {
      await api.mutateExisting(action, { id, body: { ...body, requestId } });
      writeLock.succeed(key);
      await session.refresh();
    } catch (error) {
      writeLock.failKeep(key);
      taskUi.error = error.message || "任务写操作失败";
    } finally {
      busy = false;
      render();
    }
  }

  async function click(event) {
    const actionEl = event.target.closest?.("[data-action]");
    if (!actionEl) return;
    const name = actionEl.dataset.action;
    if (actionEl.disabled) return;
    if (name === "jenkins-job") {
      jenkinsUi.jobName = actionEl.dataset.job || "all";
      jenkinsUi.selected = null;
      jenkinsUi.logOpen = false;
      render();
      return loadRouteData();
    }
    if (name === "jenkins-status") {
      jenkinsUi.status = actionEl.dataset.status || "all";
      return render();
    }
    if (name === "jenkins-select") {
      jenkinsUi.selected = {
        jobName: actionEl.dataset.job,
        number: Number(actionEl.dataset.number),
        timestampMs: Number(actionEl.dataset.ts),
      };
      return render();
    }
    if (name === "jenkins-logs" || name === "jenkins-logs-retry" || name === "jenkins-part" || name === "jenkins-log-page") {
      if (name === "jenkins-logs") {
        jenkinsUi.selected = {
          jobName: actionEl.dataset.job,
          number: Number(actionEl.dataset.number),
          timestampMs: Number(actionEl.dataset.ts),
        };
        jenkinsUi.part = "logs";
        jenkinsUi.page = 1;
        jenkinsUi.consoleStart = 0;
        jenkinsUi.stageId = null;
      }
      if (name === "jenkins-part") {
        jenkinsUi.part = actionEl.dataset.part || "logs";
        jenkinsUi.consoleStart = 0;
      }
      if (name === "jenkins-log-page") jenkinsUi.page = Number(actionEl.dataset.page) || 1;
      jenkinsUi.logOpen = true;
      return loadJenkinsLog();
    }
    if (name === "jenkins-stage") {
      jenkinsUi.selected = {
        jobName: actionEl.dataset.job || jenkinsUi.selected?.jobName,
        number: Number(actionEl.dataset.number || jenkinsUi.selected?.number),
        timestampMs: Number(actionEl.dataset.ts || jenkinsUi.selected?.timestampMs),
      };
      jenkinsUi.stageId = actionEl.dataset.stage;
      jenkinsUi.part = "logs";
      jenkinsUi.page = 1;
      jenkinsUi.logOpen = true;
      render();
      return loadJenkinsLog();
    }
    if (name === "jenkins-console-more") {
      jenkinsUi.part = "console";
      jenkinsUi.consoleStart = Number(actionEl.dataset.start) || 0;
      jenkinsUi.logOpen = true;
      return loadJenkinsLog();
    }
    if (name === "jenkins-logs-close") {
      jenkinsUi.logOpen = false;
      return render();
    }
    if (name === "jenkins-logs-keep") return;
    if (name === "jenkins-log-copy") {
      const text = phase3.jenkins?.detail?.value?.data?.text || "";
      try {
        await host.navigator?.clipboard?.writeText?.(text);
        jenkinsUi.notice = "日志已复制。";
        jenkinsUi.noticeError = false;
      } catch {
        jenkinsUi.notice = "复制失败，请手动选择日志。";
        jenkinsUi.noticeError = true;
      }
      return render();
    }
    if (name === "jenkins-import-build") {
      if (!can(sessionState.snapshot, "importCi")) return;
      const sourceId = sessionState.snapshot?.integrations?.jenkins?.sourceId;
      const buildNumber = Number(actionEl.dataset.number);
      const jobName = actionEl.dataset.job;
      const key = `jenkins:${sourceId}:${jobName || ""}:${buildNumber}`;
      const requestId = jenkinsLock.begin(key);
      if (!requestId) return;
      try {
        await importJenkins(api, { sourceId, buildNumber, requestId, jobName });
        jenkinsLock.succeed(key);
        jenkinsUi.notice = "已导入失败构建。";
        jenkinsUi.noticeError = false;
        await session.refresh();
        await loadRouteData();
      } catch (error) {
        jenkinsLock.failKeep(key);
        jenkinsUi.notice = error.message;
        jenkinsUi.noticeError = true;
        render();
      }
      return;
    }
    if (name === "jenkins-trigger-ask") {
      if (!can(sessionState.snapshot, "importCi")) {
        jenkinsUi.notice = readonlyReason(sessionState.snapshot) || "当前会话没有 Jenkins 写权限。";
        jenkinsUi.noticeError = true;
        return render();
      }
      jenkinsUi.confirm = {
        jobName: actionEl.dataset.job,
        buildNumber: actionEl.dataset.number ? Number(actionEl.dataset.number) : null,
        branch: sessionState.snapshot?.integrations?.jenkins?.branch || "",
      };
      return render();
    }
    if (name === "jenkins-trigger-cancel") {
      jenkinsUi.confirm = null;
      return render();
    }
    if (name === "jenkins-trigger-confirm") {
      const modal = jenkinsUi.confirm;
      if (!modal || !can(sessionState.snapshot, "importCi")) return;
      const key = `jenkins-trigger:${modal.jobName}:${modal.buildNumber || "new"}`;
      const requestId = jenkinsLock.begin(key);
      if (!requestId) return;
      busy = true;
      render();
      try {
        const highRisk = classifyJenkinsJob(modal.jobName).key === "prod";
        await triggerJenkins(api, {
          requestId,
          jobName: modal.jobName,
          sourceId: sessionState.snapshot?.integrations?.jenkins?.sourceId,
          confirm: true,
          ...(highRisk ? { confirmHighRisk: true } : {}),
          ...(modal.buildNumber ? { buildNumber: modal.buildNumber } : {}),
        });
        jenkinsLock.succeed(key);
        jenkinsUi.confirm = null;
        jenkinsUi.notice = "已提交 Jenkins 触发。";
        jenkinsUi.noticeError = false;
        await loadRouteData();
      } catch (error) {
        jenkinsLock.failKeep(key);
        jenkinsUi.notice = error.message;
        jenkinsUi.noticeError = true;
      } finally {
        busy = false;
        render();
      }
      return;
    }
    if (name === "refresh" || name === "approval-refresh") {
      approvalUi.conflict = null;
      taskUi.error = null;
      pageError = null;
      metricsUi.conflict = null;
      engineUi.conflict = null;
      metricsUi.draft = null;
      await session.refresh();
      return loadRouteData();
    }
    if (name === "logout") return session.logout();
    if (name === "theme") {
      theme = theme === "light" ? "dark" : "light";
      writePref(host, THEME_KEY, theme);
      return render();
    }
    if (name === "nav-toggle") {
      if (host.matchMedia?.("(max-width: 900px)").matches) navOpen = !navOpen;
      else {
        collapsed = !collapsed;
        writePref(host, SIDE_KEY, collapsed ? "collapsed" : "expanded");
      }
      return render();
    }
    if (name === "palette-open") {
      paletteOpen = true;
      return render();
    }
    if (name === "palette-close" && event.target.dataset.action === "palette-close") {
      paletteOpen = false;
      return render();
    }
    if (name === "palette-go") {
      paletteOpen = false;
      return setRoute(parseMuseRoute(museHref({ page: actionEl.dataset.page })));
    }
    if (name === "config-open") {
      configOpen = true;
      render();
      return loadRouteData();
    }
    if (name === "config-close") {
      configOpen = false;
      configState.rotatedOnce = null;
      return render();
    }
    if (name === "tab-switch")
      return setRoute(parseMuseRoute(museHref({ page: actionEl.dataset.page })));
    if (name === "tab-close") {
      event.preventDefault();
      event.stopPropagation();
      const page = actionEl.dataset.page;
      closedTabs.push({ page });
      tabs = tabs.filter((tab) => tab.page !== page);
      if (!tabs.length) tabs = [{ page: "overview" }];
      persistTabs();
      if (route.page === page)
        return setRoute(parseMuseRoute(museHref({ page: tabs[0].page })));
      return render();
    }
    if (name === "tab-restore") {
      const last = closedTabs.pop();
      if (last) {
        openTab(last.page);
        return setRoute(parseMuseRoute(museHref({ page: last.page })));
      }
      return;
    }
    if (name === "inspector-toggle") {
      inspectorOpen = !inspectorOpen;
      return render();
    }
    if (name === "inspector-tab") {
      inspectorTab = Number(actionEl.dataset.tab) || 0;
      return render();
    }
    if (name === "approval-filter") {
      approvalUi.status = actionEl.dataset.status;
      return render();
    }
    if (name === "approval-reset") {
      approvalUi.status = "全部";
      approvalUi.query = "";
      approvalUi.sla = "全部";
      return render();
    }
    if (name === "approval-select") {
      approvalUi.selectedId = actionEl.dataset.id;
      inspectorOpen = true;
      return render();
    }
    if (name === "approval-ask") {
      const item = collectApprovals(sessionState.snapshot).find(
        (row) => row.id === actionEl.dataset.id,
      );
      if (!item) return;
      modal = { item, decision: actionEl.dataset.decision, comment: "", step: 1 };
      return render();
    }
    if (name === "approval-cancel-modal") {
      if (event.target.closest?.(".muse-modal") && event.target.dataset.action !== "approval-cancel-modal")
        return;
      modal = null;
      return render();
    }
    if (name === "approval-confirm") return submitApproval();
    if (name === "overview-period") {
      overviewDays = Number(actionEl.dataset.days) || 7;
      return setRoute({ ...route, page: "overview", days: overviewDays });
    }
    if (name === "task-view") {
      taskUi.view = actionEl.dataset.view;
      return setRoute({ ...route, view: taskUi.view, pageNo: taskUi.page });
    }
    if (name === "task-scope") {
      taskUi.page = 1;
      return setRoute({ ...route, scope: actionEl.dataset.scope, pageNo: 1, view: taskUi.view });
    }
    if (name === "task-source") {
      taskUi.page = 1;
      return setRoute({ ...route, source: actionEl.dataset.source || "all", pageNo: 1, view: taskUi.view });
    }
    if (name === "task-page") {
      taskUi.page = Number(actionEl.dataset.page) || 1;
      return setRoute({ ...route, pageNo: taskUi.page, view: taskUi.view });
    }
    if (name === "task-reset") {
      taskUi.query = "";
      taskUi.page = 1;
      return setRoute({ ...route, scope: "all", source: "all", pageNo: 1, view: taskUi.view });
    }
    if (name === "task-open") {
      inspectorOpen = true;
      inspectorTab = 0;
      return setRoute({ ...route, taskId: actionEl.dataset.id, view: taskUi.view, pageNo: taskUi.page });
    }
    if (name === "task-select") {
      const id = actionEl.dataset.id;
      const item = sessionState.snapshot?.tasks.find((row) => row.task.id === id);
      if (!item) return;
      if (taskUi.selected.has(id)) taskUi.selected.delete(id);
      else if (taskUi.selected.size < 100) taskUi.selected.set(id, item.revision);
      return render();
    }
    if (name === "task-select-page") {
      const model = tasksPageState(sessionState.snapshot, {
        query: taskUi.query,
        scope: route.scope,
        source: route.source,
        page: taskUi.page,
        day: route.day,
      }).model;
      for (const row of model.items) {
        if (taskUi.selected.size >= 100) break;
        taskUi.selected.set(row.id, row.revision);
      }
      return render();
    }
    if (name === "task-clear-selection") {
      taskUi.selected = new Map();
      return render();
    }
    if (name === "task-create-open") {
      taskUi.createOpen = true;
      return render();
    }
    if (name === "task-create-close") {
      taskUi.createOpen = false;
      return render();
    }
    if (name === "task-bulk-open") {
      taskUi.bulkType = actionEl.dataset.type;
      return render();
    }
    if (name === "task-bulk-close") {
      taskUi.bulkType = null;
      return render();
    }
    if (name === "task-bulk-confirm") {
      const type = taskUi.bulkType;
      const items = [...taskUi.selected.entries()].map(([id, revision]) => ({ id, revision }));
      taskUi.bulkType = null;
      return mutateTask("taskBulk", {
        key: `bulk:${type}:${items.map((item) => item.id).join(",")}`,
        body: { type, items },
      });
    }
    if (name === "task-cancel" || name === "task-retry" || name === "task-verify" || name === "task-reconcile") {
      const item = sessionState.snapshot?.tasks.find((row) => row.task.id === actionEl.dataset.id);
      if (!item) return;
      if (name === "task-retry" && retryBlocked(item)) {
        taskUi.error = "该任务须先完成核对，不能直接重试。";
        return render();
      }
      const action = {
        "task-cancel": "taskCancel",
        "task-retry": "taskRetry",
        "task-verify": "taskVerify",
        "task-reconcile": "taskReconcile",
      }[name];
      const body =
        name === "task-reconcile"
          ? { expectedRevision: item.revision, outcome: "no-changes", note: "已在检查器确认外部结果" }
          : { expectedRevision: item.revision };
      return mutateTask(action, {
        id: item.task.id,
        key: `${action}:${item.task.id}:${item.revision}`,
        body,
      });
    }
    if (name === "metrics-config-toggle") {
      metricsUi.monitorOpen = !metricsUi.monitorOpen;
      return render();
    }
    if (name === "monitoring-check") {
      if (!can(sessionState.snapshot, "updateMonitoring")) return;
      try {
        const result = await checkMonitoring(api);
        metricsUi.check = result.check || result;
        metricsUi.conflict = null;
      } catch (error) {
        metricsUi.check = { status: "error", message: error.message };
      }
      return render();
    }
    if (name === "req-issue") {
      reqUi.issueNumber = Number(actionEl.dataset.number);
      inspectorOpen = true;
      await loadRouteData();
      return;
    }
    if (name === "rule-toggle") {
      if (!can(sessionState.snapshot, "updateRules")) return;
      try {
        await toggleRule(api, actionEl.dataset.id, {
          enabled: actionEl.dataset.enabled === "1",
          expectedConfigRevision: sessionState.snapshot.configRevisions?.rules ?? 0,
        });
        engineUi.conflict = null;
        await session.refresh();
        await loadRouteData();
      } catch (error) {
        if (error.status === 409) engineUi.conflict = "配置已被其他会话更新，请刷新后重试。不会静默覆盖。";
        else pageError = error.message;
        render();
      }
      return;
    }
    if (name === "alert-ack" || name === "alert-resolve") {
      if (!writable()) return;
      try {
        if (name === "alert-ack") await ackAlert({ hub: (...args) => api.hub(...args) }, actionEl.dataset.id);
        else await resolveAlert({ hub: (...args) => api.hub(...args) }, actionEl.dataset.id);
        await loadRouteData();
      } catch (error) {
        pageError = error.message;
        render();
      }
      return;
    }
    if (name === "alert-silence-ask" || name === "alert-escalate-ask") {
      if (!writable()) return;
      healingUi.confirm = { kind: name === "alert-silence-ask" ? "silence" : "escalate", id: actionEl.dataset.id };
      return render();
    }
    if (name === "alert-confirm-cancel") {
      healingUi.confirm = null;
      return render();
    }
    if (name === "alert-confirm-ok") {
      const pending = healingUi.confirm;
      healingUi.confirm = null;
      if (!pending || !writable()) return render();
      try {
        if (pending.kind === "silence")
          await silenceAlert({ hub: (...args) => api.hub(...args) }, { alertId: pending.id, match: pending.id, reason: "操作员确认静默" });
        else await escalateAlert({ hub: (...args) => api.hub(...args) }, pending.id);
        await loadRouteData();
      } catch (error) {
        pageError = error.message;
        render();
      }
      return;
    }
    if (name === "finding-repair") {
      if (!writable() || !can(sessionState.snapshot, "importCi")) return;
      const finding = (phase3.healing.findings?.value?.items ?? []).find((row) => row.id === actionEl.dataset.id);
      if (!finding) return;
      try {
        await repairFinding({ hub: (...args) => api.hub(...args) }, finding.id, {
          sourceId: finding.sourceId,
          sourceFingerprint: finding.sourceFingerprint,
          buildNumber: finding.buildNumber,
        });
        await loadRouteData();
      } catch (error) {
        pageError = error.message;
        render();
      }
      return;
    }
    if (name === "activity-page") {
      activityUi.page = Number(actionEl.dataset.page) || 1;
      return render();
    }
    if (name === "activity-export") {
      const model = activityMuseModel(sessionState.snapshot, activityUi);
      activityUi.exportText = exportActivity(model.all, actionEl.dataset.format);
      return render();
    }
    if (name === "task-export") {
      const rows = tasksPageState(sessionState.snapshot, {
        query: taskUi.query,
        scope: route.scope,
        source: route.source,
        page: 1,
        pageSize: 100,
        day: route.day,
      }).model.all;
      const blob = JSON.stringify(exportSummary(rows), null, 2);
      taskUi.error = null;
      root.dataset.export = blob;
      return render();
    }
    if (name === "room-create" || name === "dm-create") {
      if (!writable()) return;
      const agents = agentsState.agents.length
        ? agentsState.agents
        : (await loadAgentsState(superApi).catch(() => ({ agents: [] }))).agents;
      const body =
        name === "dm-create"
          ? { type: "dm", name: "私聊", memberAgentIds: agents[0] ? [agents[0].id] : [] }
          : { type: "project", name: "协作房间" };
      if (name === "dm-create" && !agents[0]) {
        pageError = "创建私聊前需要至少一台已配对 Agent。";
        return render();
      }
      await callSuper("superagentCreateRoom", body);
      return loadRouteData();
    }
    if (name === "pair-generate") {
      if (!writable()) return;
      const created = await callSuper("superagentPairingCode", {});
      pairing = {
        step: 2,
        code: created.pairingCode,
        expiresAt: created.expiresAt,
        copied: false,
      };
      return render();
    }
    if (name === "pair-copy") {
      pairing = { ...pairing, copied: true, step: 3 };
      try {
        await host.navigator?.clipboard?.writeText?.(`heal-agent pair --code ${pairing.code}`);
      } catch {
        /* Clipboard is optional. */
      }
      pairing.step = 4;
      return render();
    }
    if (name === "runtime-revoke-ask") {
      revokeTarget = actionEl.dataset.id;
      return render();
    }
    if (name === "runtime-revoke-cancel") {
      revokeTarget = null;
      return render();
    }
    if (name === "runtime-revoke-confirm") {
      const id = revokeTarget;
      revokeTarget = null;
      await callSuper("superagentRevokeRuntime", id);
      return loadRouteData();
    }
    if (name === "key-rotate-ask") {
      rotateOpen = true;
      return render();
    }
    if (name === "key-rotate-cancel") {
      rotateOpen = false;
      return render();
    }
    if (name === "key-rotate-confirm") {
      rotateOpen = false;
      if (!writable() || !configState.agentId) return;
      const apiKey = configState.pendingKey;
      if (!apiKey) {
        configState.error = "请先填写新 Key，再确认轮换。";
        return render();
      }
      try {
        await callSuper("superagentRotateKey", configState.agentId, { apiKey });
        configState.pendingKey = "";
        configState.error = null;
        configState.rotatedOnce = apiKey;
        render();
        configState.rotatedOnce = null;
      } catch (error) {
        configState.error = error.message || "密钥轮换失败，请重试。";
        render();
      }
      return;
    }
    if (name === "tests-tab") {
      testsUi.tab = actionEl.dataset.tab;
      return render();
    }
    if (name === "eval-run") {
      if (!writable()) return;
      const requestId = deliveryLock.begin("eval-run");
      if (!requestId) return;
      try {
        await triggerEval({ hub: (...args) => api.hub(...args) }, { requestId, datasetId: "behavior-regression" });
        deliveryLock.succeed("eval-run");
        await loadRouteData();
      } catch (error) {
        deliveryLock.failKeep("eval-run");
        pageError = error.message;
        render();
      }
      return;
    }
    if (name === "delivery-ask") {
      if (!writable()) return;
      const environment = actionEl.dataset.env;
      const action = actionEl.dataset.op;
      deliveryUi.confirm = {
        environment,
        action,
        version: phase4.delivery?.deploy?.environments?.find((row) => row.id === environment)?.version || "未指定版本",
        impact: `${environment} · ${action}`,
      };
      return render();
    }
    if (name === "delivery-cancel") {
      if (event.target.closest?.(".muse-modal") && event.target.dataset.action !== "delivery-cancel") return;
      deliveryUi.confirm = null;
      return render();
    }
    if (name === "delivery-confirm") {
      const pending = deliveryUi.confirm;
      if (!pending || busy || !writable()) return;
      const key = `deploy:${pending.environment}:${pending.action}`;
      const requestId = deliveryLock.begin(key);
      if (!requestId) return;
      busy = true;
      render();
      try {
        await mutateDelivery(
          { hub: (...args) => api.hub(...args) },
          pending.action === "unfreeze" ? "freeze" : pending.action,
          {
            requestId,
            environment: pending.environment,
            action: pending.action,
            version: pending.version,
            impact: pending.impact,
          },
        );
        deliveryLock.succeed(key);
        deliveryUi.confirm = null;
        await loadRouteData();
      } catch (error) {
        deliveryLock.failKeep(key);
        pageError = error.message;
      } finally {
        busy = false;
        render();
      }
      return;
    }
    if (name === "knowledge-create") {
      knowledgeUi.editing = true;
      return render();
    }
    if (name === "knowledge-open") {
      knowledgeUi.selectedId = actionEl.dataset.id;
      inspectorOpen = true;
      return render();
    }
  }

  async function submit(event) {
    const form = event.target;
    if (form.id === "v20-login-form") {
      event.preventDefault();
      const input = form.elements.namedItem("token");
      const token = input.value;
      input.value = "";
      form.reset();
      await session.login(token);
      return;
    }
    if (form.id === "v20-task-create") {
      event.preventDefault();
      const values = formValues(form, ["title", "type", "priority", "branch", "description"]);
      taskUi.createOpen = false;
      return mutateTask("taskCreate", {
        key: `create:${values.title}:${values.type}`,
        body: {
          title: values.title,
          type: values.type,
          priority: values.priority,
          branch: values.branch,
          description: values.description || values.title,
        },
      });
    }
    if (form.id === "v20-chat-form") {
      event.preventDefault();
      const text = String(form.elements?.namedItem?.("text")?.value || chatDraft || "").trim();
      const room = (route.page === "dm" ? dmState : chatState).room;
      if (!text || !room || !writable()) return;
      await callSuper("superagentPostMessage", room.id, { text });
      chatDraft = "";
      await loadRouteData();
      return;
    }
    if (form.id === "v20-monitoring-form") {
      event.preventDefault();
      if (!can(sessionState.snapshot, "updateMonitoring")) return;
      const values = formValues(form, [
        "configRevision",
        "baseUrl",
        "dashboardUid",
        "dashboardSlug",
        "orgId",
        "namespaceVariable",
        "datasourceVariable",
        "datasourceUid",
        "datasourceName",
        "namespaces",
      ]);
      metricsUi.draft = values;
      metricsUi.draftRevision = values.configRevision;
      try {
        await saveMonitoring(api, monitoringBody(values, values.configRevision));
        metricsUi.conflict = null;
        metricsUi.draft = null;
        await session.refresh();
        await loadRouteData();
      } catch (error) {
        if (error.status === 409)
          metricsUi.conflict = "监控配置版本冲突，请一键刷新后再保存。不会静默覆盖。";
        else metricsUi.conflict = error.message;
        render();
      }
      return;
    }
    if (form.id === "v20-rule-sim") {
      event.preventDefault();
      const taskType = form.elements?.namedItem?.("taskType")?.value || "lint-error";
      engineUi.simType = taskType;
      try {
        const result = await simulateRule({ hub: (...args) => api.hub(...args) }, { taskType });
        phase3.engine = { ...phase3.engine, simulation: result };
      } catch (error) {
        phase3.engine = { ...phase3.engine, simulation: { message: error.message } };
      }
      return render();
    }
    if (form.id === "v20-trust-form") {
      event.preventDefault();
      if (!can(sessionState.snapshot, "updateRules")) return;
      try {
        await saveTrust(
          { hub: (...args) => api.hub(...args) },
          {
            enabled: Boolean(form.elements?.namedItem?.("enabled")?.checked),
            expectedConfigRevision: Number(form.elements?.namedItem?.("configRevision")?.value || 0),
          },
        );
        engineUi.conflict = null;
        await loadRouteData();
      } catch (error) {
        engineUi.conflict = error.status === 409 ? "配置已被其他会话更新，请刷新后重试。不会静默覆盖。" : error.message;
        render();
      }
      return;
    }
    if (form.id === "v20-budget-form") {
      event.preventDefault();
      if (!can(sessionState.snapshot, "updateRules")) return;
      const raw = form.elements?.namedItem?.("dailyLimitUsd")?.value;
      try {
        await saveBudget(
          { hub: (...args) => api.hub(...args) },
          {
            dailyLimitUsd: raw === "" ? null : Number(raw),
            expectedConfigRevision: Number(form.elements?.namedItem?.("configRevision")?.value || 0),
          },
        );
        engineUi.conflict = null;
        await loadRouteData();
      } catch (error) {
        engineUi.conflict = error.status === 409 ? "配置已被其他会话更新，请刷新后重试。不会静默覆盖。" : error.message;
        render();
      }
      return;
    }
    if (form.id === "v20-jenkins-import") {
      event.preventDefault();
      if (!can(sessionState.snapshot, "importCi")) return;
      const sourceId = form.elements?.namedItem?.("sourceId")?.value;
      const buildNumber = Number(form.elements?.namedItem?.("buildNumber")?.value);
      const jobName = form.elements?.namedItem?.("jobName")?.value;
      jenkinsUi.buildNumber = String(buildNumber || "");
      const key = `jenkins:${sourceId}:${jobName || ""}:${buildNumber}`;
      const requestId = jenkinsLock.begin(key);
      if (!requestId) return;
      try {
        await importJenkins(api, {
          sourceId,
          buildNumber,
          requestId,
          ...(jobName ? { jobName } : {}),
        });
        jenkinsLock.succeed(key);
        jenkinsUi.notice = "已导入失败构建。";
        jenkinsUi.noticeError = false;
        await session.refresh();
        await loadRouteData();
      } catch (error) {
        jenkinsLock.failKeep(key);
        jenkinsUi.notice = error.message;
        jenkinsUi.noticeError = true;
        pageError = error.message;
        render();
      }
      return;
    }
    if (form.id === "v20-issue-draft") {
      event.preventDefault();
      if (!writable()) return;
      const number = Number(form.elements?.namedItem?.("number")?.value);
      try {
        await api.mutateExisting("issueDraftSave", {
          body: {
            number,
            expectedVersion: Number(form.elements?.namedItem?.("expectedVersion")?.value || 0),
            baseHash: form.elements?.namedItem?.("baseHash")?.value,
            baseUpdatedAt: form.elements?.namedItem?.("baseUpdatedAt")?.value,
            body: form.elements?.namedItem?.("body")?.value,
          },
        });
        await loadRouteData();
      } catch (error) {
        pageError = error.message;
        render();
      }
      return;
    }
    if (form.id === "v20-knowledge-search") {
      event.preventDefault();
      knowledgeUi.query = form.elements?.namedItem?.("query")?.value || "";
      return loadRouteData();
    }
    if (form.id === "v20-knowledge-form") {
      event.preventDefault();
      if (!writable()) return;
      const requestId = deliveryLock.begin("knowledge-save");
      if (!requestId) return;
      try {
        await saveKnowledgeDoc(
          { hub: (...args) => api.hub(...args) },
          {
            requestId,
            title: form.elements?.namedItem?.("title")?.value,
            body: form.elements?.namedItem?.("body")?.value,
            source: form.elements?.namedItem?.("source")?.value,
          },
        );
        deliveryLock.succeed("knowledge-save");
        knowledgeUi.editing = false;
        await loadRouteData();
      } catch (error) {
        deliveryLock.failKeep("knowledge-save");
        pageError = error.message;
        render();
      }
      return;
    }
    if (form.id === "v20-radar-register") {
      event.preventDefault();
      if (!writable()) return;
      try {
        await registerRadar(
          { hub: (...args) => api.hub(...args) },
          {
            sourceUrl: form.elements?.namedItem?.("sourceUrl")?.value,
            reason: form.elements?.namedItem?.("reason")?.value,
          },
        );
        await loadRouteData();
      } catch (error) {
        pageError = error.message;
        render();
      }
      return;
    }
    if (form.id === "v20-activity-filter") {
      event.preventDefault();
      activityUi.query = form.elements?.namedItem?.("query")?.value || "";
      activityUi.pageSize = Number(form.elements?.namedItem?.("pageSize")?.value) || 15;
      activityUi.page = 1;
      return render();
    }
    if (form.id === "v20-config-form") {
      event.preventDefault();
      if (!writable()) {
        configState.error = "当前快照只读，保存与轮换已禁用。";
        return render();
      }
      const values = formValues(form, ["budgetPerRun", "budgetDaily", "apiKey"]);
      if (values.apiKey) configState.pendingKey = values.apiKey;
      try {
        const fresh = await readFullConfig(superApi, configState.agentId);
        await saveMergedConfig(
          superApi,
          configState.agentId,
          fresh,
          {
            budgetPerRun: values.budgetPerRun === "" ? null : Number(values.budgetPerRun),
            budgetDaily: values.budgetDaily === "" ? null : Number(values.budgetDaily),
          },
          configState.loadedAt,
        );
        configState.pendingKey = "";
        await loadSelectedConfig(configState.agentId);
      } catch (error) {
        configState.error = error.message;
      }
      return render();
    }
  }

  function input(event) {
    if (event.target.id === "muse-palette-q") {
      paletteQuery = event.target.value.slice(0, 80);
      render();
    }
    if (event.target.matches?.("[data-approval-comment]") && modal)
      modal.comment = event.target.value.slice(0, 500);
    if (event.target.id === "v20-task-query") {
      taskUi.query = event.target.value.slice(0, 200);
      taskUi.page = 1;
      render();
    }
    if (event.target.id === "v20-chat-input") chatDraft = event.target.value.slice(0, 4000);
    if (event.target.id === "v20-jenkins-query") {
      jenkinsUi.query = event.target.value.slice(0, 120);
      render();
    }
    if (event.target.name === "apiKey") configState.pendingKey = event.target.value;
    if (event.target.name === "agentId") {
      configState.agentId = event.target.value;
      void loadSelectedConfig(event.target.value).then(render);
    }
  }

  function keydown(event) {
    const meta = event.metaKey || event.ctrlKey;
    if (meta && event.key.toLowerCase() === "k") {
      event.preventDefault();
      paletteOpen = !paletteOpen;
      render();
    }
    if (meta && event.key.toLowerCase() === "b") {
      event.preventDefault();
      collapsed = !collapsed;
      writePref(host, SIDE_KEY, collapsed ? "collapsed" : "expanded");
      render();
    }
    if (event.key === "Escape") {
      paletteOpen = false;
      modal = null;
      configOpen = false;
      taskUi.createOpen = false;
      taskUi.bulkType = null;
      revokeTarget = null;
      rotateOpen = false;
      deliveryUi.confirm = null;
      render();
    }
  }

  function pointerdown(event) {
    if (event.target.dataset?.resize !== "sidebar") return;
    const startX = event.clientX;
    const startW = sideWidth;
    const move = (ev) => {
      sideWidth = Math.min(360, Math.max(196, startW + ev.clientX - startX));
      root.querySelector(".muse-app")?.style.setProperty("--side-w", `${sideWidth}px`);
    };
    const up = () => {
      writePref(host, WIDTH_KEY, String(sideWidth));
      host.removeEventListener("pointermove", move);
      host.removeEventListener("pointerup", up);
    };
    host.addEventListener("pointermove", move);
    host.addEventListener("pointerup", up);
  }

  const changed = () => {
    const next = parseMuseRoute(host.location.hash);
    if (isMuseLegacyHash(host.location.hash) || !host.location.hash) {
      const url = museHref(next);
      if (host.history?.replaceState) host.history.replaceState(null, "", url);
      else host.location.hash = url;
    }
    setRoute(next, false);
  };

  root.addEventListener("click", click);
  root.addEventListener("submit", submit);
  root.addEventListener("input", input);
  root.addEventListener("pointerdown", pointerdown);
  host.addEventListener("keydown", keydown);
  host.addEventListener("hashchange", changed);
  route = parseMuseRoute(host.location.hash);
  if (isMuseLegacyHash(host.location.hash) || !host.location.hash) changed();
  else {
    openTab(route.page);
    render();
  }
  const ready = session.start();

  return {
    ready,
    dispose() {
      disposed = true;
      stream.stop();
      session.dispose();
      root.removeEventListener("click", click);
      root.removeEventListener("submit", submit);
      root.removeEventListener("input", input);
      root.removeEventListener("pointerdown", pointerdown);
      host.removeEventListener("keydown", keydown);
      host.removeEventListener("hashchange", changed);
      root.innerHTML = "";
    },
  };
}

if (typeof document !== "undefined" && document.getElementById("v20-app"))
  mountMuse({ root: document.getElementById("v20-app") });
