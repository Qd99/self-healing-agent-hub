import { expandedWidth, railWidth } from "../apps/console/public/navigation.js";
import { createPrototypeShell } from "../apps/console/public/prototype-shell.js";
import { createWorkspace97Controller } from "../apps/console/public/workspace97-controller.js";
import { createAutoloopWorkspace } from "../apps/console/public/autoloop-workspace.js";
import { getApprovalFlow } from "../apps/console/public/approvals.js";
import { firstPendingApprovalId, taskApprovalQueue } from "../apps/console/public/approval-views.js";
import { createApprovalGates } from "../apps/healing-hub/src/console-domain.mjs";
import { projectScope } from "../apps/console/public/v20/shared/project-scope.js";
import { createWorkbenchController } from "../apps/console/public/workbench-controller.js";
import test from "node:test";
import { parseConsoleRoute, consoleHref, linkedView, createFilterHistory } from "../apps/console/public/console-route.js";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { runInNewContext } from "node:vm";
import { createApiClient } from "../apps/console/public/api-client.js";
import { createTaskController } from "../apps/console/public/task-controller.js";
import { createCiController } from "../apps/console/public/ci-controller.js";
import { createJenkinsWorkspaceController } from "../apps/console/public/jenkins-workspace-controller.js";
import { changeDeliverySelection, createDeliveryCanvasController } from "../apps/console/public/v20/app/delivery-canvas-controller.js";
import { paintDeliveryCanvas, rememberDeliveryPopover } from "../apps/console/public/v20/app/delivery-canvas-paint.js";
import { paintConsoleWithPanel } from "../apps/console/public/grafana-frame.js";
import { createTracePipelines } from "../apps/console/public/trace-pipelines.js";
import { canImportJenkinsBuild } from "../apps/console/public/jenkins-workspace-model.js";
import {
  pages,
  renderCreate,
  renderShell,
  renderTaskDetail,
} from "../apps/console/public/views.js";

const appSource = await readFile(
  new URL("../apps/console/public/app.js", import.meta.url),
  "utf8",
);
const deferred = () => {
  let resolve;
  const promise = new Promise((finish) => {
    resolve = finish;
  });
  return { promise, resolve };
};
const json = (body, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
const snapshot = (csrfToken = "current-session") => ({
  apiVersion: 1,
  mode: "live",
  revision: 4,
  csrfToken,
  project: { id: "test-project", repo: "owner/project", defaultBranch: "main" },
  capabilities: { trigger: true, cancel: true, retry: true, approve: true },
  safety: {},
  triggers: {},
  tasks: [],
  rules: [],
  engines: [],
  activity: [],
});

// Execute the application and its event listeners. Only browser rendering and
// network delivery are replaced so request ordering stays under test control.
function harness(fetch, { realTasks = false, realRender = false } = {}) {
  const listeners = new Map();
  let poll;
  const node = () => ({
    open: false,
    innerHTML: "",
    content: "live",
    classList: { add() {}, remove() {}, toggle() {} },
    addEventListener() {},
    querySelector(selector) {
      if (selector === ".delivery-canvas") return null;
      return { focus() {} };
    },
    querySelectorAll() {
      return [];
    },
    contains() {
      return false;
    },
    showModal() {
      this.open = true;
    },
    close() {
      this.open = false;
    },
    focus() {},
  });
  const nodes = new Map(
    ["#app", "#detail-dialog", "#create-dialog", "#bulk-dialog", "#toast"].map(
      (selector) => [selector, node()],
    ),
  );
  const controller = () => ({
    reconcile() {},
    reset() {},
    onNavigate() {},
    afterRender() {},
    handleInput() {
      return false;
    },
    handleSubmit() {
      return false;
    },
    handleChange() {
      return false;
    },
    handleClick() {
      return false;
    },
    handleCompositionEnd() {
      return false;
    },
    handleKeydown() {
      return false;
    },
  });
  const resets = [];
  const scoped = (name) => () => ({ ...controller(), sync() {}, deferRender() { return false; }, reset() { resets.push(name); } });
  const context = {
    createPrototypeShell,
    parseConsoleRoute, consoleHref, linkedView, createFilterHistory,
    toastMessages: [],
    createApiClient: () => createApiClient({ fetch }),
    createTaskController: realTasks ? createTaskController : controller,
    createAdministrationController: controller,
    createCollabController: scoped("Collab"),
    createWorkspace97Controller: realRender ? createWorkspace97Controller : scoped("Workspace97"),
    createRnd98Controller: scoped("Rnd98"),
    createOps99Controller: scoped("Ops99"),
    createKr100Controller: scoped("Kr100"),
    createAutoloopWorkspace: options => createAutoloopWorkspace({ ...options, render() {} }),
    createMonitoringController: controller,
    createDeliveryCanvasController, changeDeliverySelection, paintDeliveryCanvas, rememberDeliveryPopover,
    paintConsoleWithPanel, renderShell, expandedWidth, railWidth,
    createCiController,
    createJenkinsWorkspaceController,
    createTracePipelines,
    canImportJenkinsBuild,
    getApprovalFlow,
    firstPendingApprovalId,
    taskApprovalQueue,
    createWorkbenchController: (options) => createWorkbenchController({ ...options, render() {} }),
    installInteractionFeedback() {},
    pages,
    renderCreate,
    renderTaskDetail,
    document: {
      activeElement: null,
      documentElement: { dataset: {}, style: { setProperty() {} } },
      body: node(),
      querySelector: (selector) => selector === ".af-canvas-scroll" ? null : nodes.get(selector) || node(),
      getElementById: () => null,
      addEventListener(name, listener) {
        listeners.set(name, listener);
      },
    },
    window: {
      matchMedia: () => ({ matches: false, addEventListener() {} }),
      addEventListener() {},
      scrollTo() {},
    },
    location: { hash: "#overview", search: "" },
    history: { pushState() {} },
    localStorage: { getItem: () => null },
    ResizeObserver: class {
      observe() {}
      disconnect() {}
    },
    FormData: class {
      constructor(form) {
        this.values = new Map(Object.entries(form.values));
      }
      get(key) {
        return this.values.get(key);
      }
      [Symbol.iterator]() {
        return this.values[Symbol.iterator]();
      }
    },
    URLSearchParams,
    AbortController,
    setTimeout,
    clearTimeout,
    setInterval(callback) {
      poll = callback;
    },
  };
  const source = appSource
    .replace(/^import[\s\S]*?from ["'][^"']+["'];\n/gm, "")
    .replace(/\nrender\(\);\nloadData\(\);/, "");
  runInNewContext(
    `${source}\n${realRender ? "" : "render = () => {};"} toast = (...args) => toastMessages.push(args);
    globalThis.application = { state, api, loadData, authenticate, setSnapshot, openCreate, openTask, refreshDetail, go, requireAuthentication, restoreFocus };`,
    context,
  );
  return {
    ...context.application,
    resets,
    window: context.window,
    location: context.location,
    listeners,
    createDialog: nodes.get("#create-dialog"),
    detailDialog: nodes.get("#detail-dialog"),
    bulkDialog: nodes.get("#bulk-dialog"),
    document: context.document,
    poll: () => poll(),
    toastMessages: context.toastMessages,
  };
}

test("the task inspector reads durable Worker observations after a Hub restart", async () => {
  const taskId = "93e56dd6-8496-477b-9133-d3066a0469b2";
  const current = snapshot();
  current.tasks.push({
    task: { id: taskId, metadata: {}, payload: {} },
    title: "历史构建",
    status: { status: "failed" },
    trace: [],
    diff: [],
  });
  const row = { task: taskId, source: "worker", agent: "worker", attempt: "older", state: "observed" };
  const items = [
    { ...row, stage: "worker-resource", sequence: 1, observedAt: "2026-11-29T15:09:01.000Z", resource: { rssBytes: 1048576, cpuMs: 10 } },
    { ...row, stage: "model-usage", sequence: 2, observedAt: "2026-11-29T15:09:02.000Z", usage: { input: 21, output: 17, cached: 0, total: 38 } },
    { ...row, stage: "worker-resource", sequence: 3, observedAt: "2026-11-29T15:09:03.000Z", resource: { rssBytes: 2097152, cpuMs: 25 } },
    { ...row, task: "another-task", stage: "model-usage", sequence: 4, observedAt: "2026-11-29T15:09:04.000Z", usage: { total: 123456 } },
  ];
  const requested = [];
  const app = harness(async (path) => {
    requested.push(path);
    return json({ items, durable: true, completeness: "partial", hasMore: false });
  });
  app.setSnapshot(current);
  app.state.traceSelected = taskId;
  app.go("trace");
  assert.deepEqual(requested, [`/api/healing/advanced/trace?workflow=${taskId}`]);
  await new Promise((resolve) => setImmediate(resolve));
  const html = renderShell({ ...app.state, loading: false, traceSpan: "older:model-usage:2" });
  assert.match(html, /合计 Token<\/dt><dd class="mono">38<\/dd>/);
  assert.match(html, /RSS 内存/);
  assert.match(html, /CPU 累计时间/);
  assert.equal((html.match(/class="trace-resource-chart"/g) ?? []).length, 2);
  assert.doesNotMatch(html, /123456/);
});

test("selecting a different run aborts the previous trace history read", async () => {
  const pending = deferred();
  const requests = [];
  const app = harness((path, { signal }) => {
    requests.push({ path, signal });
    if (requests.length === 1) return pending.promise;
    return Promise.resolve(json({ items: [], durable: true, hasMore: false }));
  });
  const current = snapshot();
  current.tasks = ["first", "second"].map((id) => ({
    task: { id, metadata: {}, payload: {} },
    title: id,
    status: { status: "failed" },
    trace: [],
    diff: [],
  }));
  app.setSnapshot(current);
  app.state.traceSelected = "first";
  app.go("trace");
  clickAction(app, "trace-select", "second");
  assert.deepEqual(requests.map(({ path }) => path), [
    "/api/healing/advanced/trace?workflow=first",
    "/api/healing/advanced/trace?workflow=second",
  ]);
  assert.equal(requests[0].signal.aborted, true);
  pending.resolve(json({ error: { code: "AUTH_REQUIRED", message: "stale response" } }, 401));
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(app.state.authRequired, false);
  assert.equal(app.state.traceSelected, "second");
});

test("a refresh started before login cannot restore an unauthorized state", async () => {
  const oldRead = deferred();
  let readSignal;
  const app = harness((path, options) => {
    if (path.endsWith("/snapshot")) {
      readSignal = options.signal;
      return oldRead.promise;
    }
    assert.equal(path, "/api/healing/session");
    return Promise.resolve(
      json({ snapshot: snapshot(), message: "Signed in" }),
    );
  });
  app.state.authRequired = true;
  const refresh = app.loadData();
  await app.authenticate({ values: { token: "operator-token" } });
  oldRead.resolve(
    json({ error: { code: "AUTH_REQUIRED", message: "Old session" } }, 401),
  );
  await refresh;
  assert.equal(app.state.authRequired, false);
  assert.equal(app.state.snapshot.csrfToken, "current-session");
  assert.equal(app.state.refreshing, false);
  assert.equal(readSignal.aborted, true);
});

test("a prior session snapshot cannot replace the new session CSRF token", async () => {
  const oldRead = deferred();
  let sentCsrf;
  const app = harness((path, options) => {
    if (path.endsWith("/snapshot")) return oldRead.promise;
    if (path.endsWith("/session"))
      return Promise.resolve(json({ snapshot: snapshot() }));
    sentCsrf = options.headers["X-Heal-CSRF"];
    return Promise.resolve(
      json({ snapshot: snapshot(), message: "Cancelled" }),
    );
  });
  app.setSnapshot(snapshot("expired-session"));
  const refresh = app.loadData();
  app.state.authRequired = true;
  await app.authenticate({ values: { token: "operator-token" } });
  oldRead.resolve(json(snapshot("expired-session")));
  await refresh;
  await app.api.taskAction("task-id", "cancel", { expectedRevision: 1 });
  assert.equal(app.state.snapshot.csrfToken, "current-session");
  assert.equal(sentCsrf, "current-session");
});

test("snapshot refreshes cannot start while session exchange is pending", async () => {
  const login = deferred();
  let reads = 0;
  const app = harness((path) => {
    if (path.endsWith("/session")) return login.promise;
    reads += 1;
    return Promise.resolve(json(snapshot("old-session")));
  });
  app.state.authRequired = true;
  const authentication = app.authenticate({
    values: { token: "operator-token" },
  });
  await app.loadData();
  login.resolve(json({ snapshot: snapshot() }));
  await authentication;
  assert.equal(reads, 0);
  assert.equal(app.state.authRequired, false);
});

test("pending task creation protects its draft and restores editing after failure", async () => {
  const creation = deferred();
  let sent;
  const app = harness((path, options) => {
    assert.equal(path, "/api/healing/trigger");
    sent = JSON.parse(options.body);
    return creation.promise;
  });
  app.setSnapshot(snapshot());
  app.openCreate();
  const values = {
    title: "Submitted A",
    type: "lint-error",
    priority: "medium",
    branch: "main",
  };
  app.listeners.get("submit")({
    target: { id: "create-form", values },
    preventDefault() {},
  });
  const pendingHtml = renderCreate(app.state);
  for (const event of ["input", "change"])
    app.listeners.get(event)({
      target: { name: "title", value: "Unsubmitted B", closest: () => ({}) },
    });
  const pendingTitle = app.state.createDraft.title;
  creation.resolve(
    json({ error: { code: "REQUEST_FAILED", message: "Try again" } }, 503),
  );
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(sent.title, "Submitted A");
  for (const name of ["title", "type", "priority", "branch"])
    assert.match(
      pendingHtml,
      new RegExp(`<[^>]+name="${name}"[^>]*\\bdisabled\\b`),
    );
  assert.equal(pendingTitle, "Submitted A");
  assert.equal(app.state.createDraft.title, "Submitted A");
  assert.equal(app.state.pendingAction, "");
  assert.equal(app.createDialog.open, true);
  assert.doesNotMatch(
    renderCreate(app.state),
    /<(?:input|select)[^>]*\bdisabled\b/,
  );
});

function reconciliationSnapshot(revision = 9) {
  const value = snapshot();
  value.capabilities.reconcile = true;
  value.tasks = [
    {
      task: {
        id: "task-a",
        payload: { repo: "owner/project", branch: "main" },
        metadata: { createdAt: "2026-11-10T00:00:00Z" },
      },
      revision,
      title: "Repair",
      status: { status: "failed" },
      trace: [],
      diff: [],
      reconciliation: {
        status: "required",
        reason: "执行中断",
        updatedAt: "2026-11-10T00:00:00Z",
      },
    },
  ];
  return value;
}

test("read-only task detail polling accepts new task facts while editing and confirmation workflows pause it", async () => {
  let reads = 0;
  const app = harness(async () => {
    reads += 1;
    const next = reconciliationSnapshot();
    next.revision = 5;
    next.tasks[0].status.message = "New task fact";
    return json(next);
  });
  app.setSnapshot(reconciliationSnapshot());
  app.state.loading = false;
  app.openTask("task-a", "logs");
  app.poll();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(reads, 1);
  assert.equal(app.state.detailTab, "logs");
  assert.equal(app.state.snapshot.tasks[0].status.message, "New task fact");
  assert.match(app.detailDialog.innerHTML, /New task fact/);
  for (const property of [
    "monitoringDirty",
    "approvalComment",
    "pendingAction",
    "reconciliationDraft",
  ]) {
    app.state[property] =
      property === "reconciliationDraft"
        ? { taskId: "task-a", note: "draft" }
        : "editing";
    app.poll();
    app.state[property] = "";
  }
  for (const dialog of [app.createDialog, app.bulkDialog]) {
    dialog.open = true;
    app.poll();
    dialog.open = false;
  }
  app.document.activeElement = { matches: () => true };
  app.poll();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(reads, 1);
});

test("detail refresh preserves the active tab focus and content and horizontal code scroll", () => {
  const app = harness(async () => json(reconciliationSnapshot()));
  app.setSnapshot(reconciliationSnapshot());
  app.openTask("task-a", "logs");
  const active = {
    tagName: "BUTTON",
    dataset: { action: "detail-tab", tab: "logs" },
    getAttribute: () => null,
  };
  app.document.activeElement = active;
  app.detailDialog.contains = (element) => element === active;
  const oldScroll = [
    { scrollTop: 240, scrollLeft: 0 },
    { scrollTop: 0, scrollLeft: 95 },
  ];
  const newScroll = [
    { scrollTop: 0, scrollLeft: 0 },
    { scrollTop: 0, scrollLeft: 0 },
  ];
  let replaced = false,
    focused = false;
  const replacement = {
    ...active,
    focus(options) {
      focused = options.preventScroll;
    },
  };
  Object.defineProperty(app.detailDialog, "innerHTML", {
    get: () => "",
    set() {
      replaced = true;
    },
  });
  app.detailDialog.querySelectorAll = (selector) =>
    selector.includes("data-action")
      ? [replacement]
      : replaced
        ? newScroll
        : oldScroll;
  app.refreshDetail();
  assert.equal(app.state.detailTab, "logs");
  assert.equal(newScroll[0].scrollTop, 240);
  assert.equal(newScroll[1].scrollLeft, 95);
  assert.equal(focused, true);
});

test("receipt disclosure keeps its keyboard focus and open state through detail refresh", () => {
  const app = harness(async () => json(reconciliationSnapshot()));
  const value = reconciliationSnapshot();
  value.tasks[0].resultReceipts = [
    { kind: "cancelled", receivedAt: "2026-11-10T01:00:00Z" },
  ];
  app.setSnapshot(value);
  app.openTask("task-a");
  assert.match(
    app.detailDialog.innerHTML,
    /<summary id="task-receipts-summary">/,
  );
  const active = {
    id: "task-receipts-summary",
    tagName: "SUMMARY",
    dataset: {},
    getAttribute: () => null,
  };
  app.document.activeElement = active;
  app.detailDialog.contains = (element) => element === active;
  for (const open of [true, false]) {
    let replaced = false,
      focused = false;
    const oldDisclosure = { open },
      newDisclosure = { open: false };
    const replacement = {
      ...active,
      focus(options) {
        focused = options.preventScroll;
      },
    };
    Object.defineProperty(app.detailDialog, "innerHTML", {
      configurable: true,
      get: () => "",
      set() {
        replaced = true;
      },
    });
    app.detailDialog.querySelector = (selector) =>
      selector === ".task-receipts"
        ? replaced
          ? newDisclosure
          : oldDisclosure
        : null;
    app.detailDialog.querySelectorAll = (selector) =>
      selector.includes("summary") ? [replacement] : [];
    app.refreshDetail();
    assert.equal(newDisclosure.open, open);
    assert.equal(focused, true);
  }
});

test("reconciliation rejects blank notes, keeps failed drafts, and records only the selected outcome", async () => {
  const response = deferred();
  let sent;
  const app = harness((path, options) => {
    assert.equal(path, "/api/healing/tasks/task-a/reconcile");
    sent = JSON.parse(options.body);
    return response.promise;
  });
  app.setSnapshot(reconciliationSnapshot());
  app.state.loading = false;
  app.openTask("task-a");
  const submit = (values) =>
    app.listeners.get("submit")({
      target: {
        id: "reconciliation-form",
        dataset: { taskId: "task-a" },
        values,
      },
      preventDefault() {},
    });
  submit({ outcome: "no-changes", note: "   " });
  assert.equal(sent, undefined);
  assert.match(app.state.reconciliationError, /说明/);
  submit({ outcome: "changes-recorded", note: " 已检查提交 abcdef0 " });
  assert.equal(sent.outcome, "changes-recorded");
  assert.equal(sent.note, "已检查提交 abcdef0");
  assert.equal(sent.expectedRevision, 9);
  assert.ok(sent.requestId);
  assert.equal(app.state.pendingAction, "reconcile:task-a");
  response.resolve(
    json({ error: { code: "STORE_FULL", message: "存储容量不足" } }, 503),
  );
  await new Promise((resolve) => setImmediate(resolve));
  assert.match(app.state.reconciliationError, /存储容量不足/);
  assert.equal(app.state.reconciliationDraft.note, " 已检查提交 abcdef0 ");
  assert.equal(app.state.pendingAction, "");
});

test("successful reconciliation clears its draft and reports completion", async () => {
  const response = deferred();
  const app = harness(() => response.promise);
  app.setSnapshot(reconciliationSnapshot());
  app.openTask("task-a");
  app.listeners.get("submit")({
    target: {
      id: "reconciliation-form",
      dataset: { taskId: "task-a" },
      values: { outcome: "no-changes", note: "仓库未发生变更" },
    },
    preventDefault() {},
  });
  const next = reconciliationSnapshot(10);
  next.revision = 5;
  next.tasks[0].reconciliation = {
    status: "resolved",
    reason: "执行中断",
    resolution: {
      outcome: "no-changes",
      note: "仓库未发生变更",
      actor: "Operator",
      at: "2026-11-10T01:00:00Z",
    },
  };
  response.resolve(json({ snapshot: next, message: "核对完成" }));
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(app.state.reconciliationDraft, null);
  assert.match(app.state.reconciliationSuccess, /核对/);
  assert.equal(app.state.snapshot.tasks[0].reconciliation.status, "resolved");
  assert.equal(app.toastMessages.at(-1)[0], "核对完成");
  assert.equal(app.toastMessages.at(-1)[1], "success");
});

test("retry clicks cannot bypass a newly required reconciliation", () => {
  let writes = 0;
  const app = harness(() => {
    writes += 1;
    return Promise.resolve(json({}));
  });
  app.setSnapshot(reconciliationSnapshot());
  const button = {
    disabled: false,
    dataset: { action: "task-action", command: "retry", id: "task-a" },
  };
  app.listeners.get("click")({
    target: {
      closest: (selector) => (selector === "[data-action]" ? button : null),
    },
  });
  assert.equal(writes, 0);
  assert.equal(app.state.pendingAction, "");
});

test("a stale reconciliation completion cannot mark newly arrived evidence resolved", async () => {
  const response = deferred();
  const app = harness(() => response.promise);
  app.setSnapshot(reconciliationSnapshot());
  app.openTask("task-a");
  app.listeners.get("submit")({
    target: {
      id: "reconciliation-form",
      dataset: { taskId: "task-a" },
      values: { outcome: "no-changes", note: "仓库未发生变更" },
    },
    preventDefault() {},
  });
  const newer = reconciliationSnapshot(11);
  newer.revision = 6;
  newer.tasks[0].reconciliation.reason = "新收到的提交证据";
  app.setSnapshot(newer);
  const older = reconciliationSnapshot(10);
  older.revision = 5;
  older.tasks[0].reconciliation = { status: "resolved", reason: "执行中断" };
  response.resolve(json({ snapshot: older, message: "核对完成" }));
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(app.state.snapshot.tasks[0].reconciliation.status, "required");
  assert.equal(app.state.reconciliationSuccess, "");
  assert.match(app.state.reconciliationError, /新证据/);
  assert.match(app.toastMessages.at(-1)[0], /新证据/);
  assert.equal(app.toastMessages.at(-1)[1], "warning");
});

function ciSnapshot(revision = 4) {
  const value = reconciliationSnapshot();
  value.revision = revision;
  value.capabilities.importCi = true;
  value.capabilities.verifyResult = true;
  value.integrations = {
    jenkins: {
      configured: true,
      sourceId: "ci",
      sourceFingerprint: "a".repeat(64),
      jobName: "app",
      branch: "main",
    },
    verification: { configured: true, requiredStatusContexts: ["test"] },
  };
  Object.assign(value.tasks[0], {
    proposal: {
      id: "p1",
      version: 2,
      contentHash: "c".repeat(64),
      candidate: { treeSha: "d".repeat(40) },
    },
    result: {
      action: "pr-created",
      success: true,
      changes: { pr: 1, commit: "a".repeat(40) },
    },
  });
  return value;
}
function clickAction(app, action, id, tab) {
  const button = { dataset: { action, id, tab } };
  app.listeners.get("click")({
    target: {
      closest: (selector) => (selector === "[data-action]" ? button : null),
    },
    preventDefault() {},
  });
}
test("CI import uses shared dialog, pending feedback and failed draft recovery", async () => {
  const pending = deferred();
  let received;
  const app = harness((path, options) => {
    received = { path, body: JSON.parse(options.body) };
    return pending.promise;
  });
  app.setSnapshot(ciSnapshot());
  clickAction(app, "ci-import-open");
  assert.equal(app.createDialog.open, true);
  assert.match(app.createDialog.innerHTML, /id="ci-import-form"/);
  app.listeners.get("submit")({
    target: { id: "ci-import-form", values: { buildNumber: "27" } },
    preventDefault() {},
  });
  assert.equal(app.state.pendingAction, "ci-import");
  assert.match(app.createDialog.innerHTML, /aria-busy="true"/);
  assert.equal(received.path, "/api/healing/integrations/jenkins/builds");
  assert.equal(received.body.buildNumber, 27);
  pending.resolve(
    json(
      { error: { code: "UPSTREAM_ERROR", message: "Jenkins 暂不可用" } },
      502,
    ),
  );
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(app.state.ciImportDraft.buildNumber, "27");
  assert.match(app.createDialog.innerHTML, /Jenkins 暂不可用/);
});
test("verification respects new snapshots without clearing reconciliation input", async () => {
  const pending = deferred(),
    app = harness(() => pending.promise);
  app.setSnapshot(ciSnapshot());
  app.openTask("task-a", "evidence");
  app.state.reconciliationDraft = {
    taskId: "task-a",
    note: "keep this note",
    outcome: "changes-recorded",
  };
  clickAction(app, "ci-verify", "task-a");
  assert.equal(app.state.pendingAction, "verify:task-a");
  assert.match(app.detailDialog.innerHTML, /核验中/);
  const newer = ciSnapshot(7);
  newer.tasks[0].verification = { status: "stale", checkedAt: "new" };
  app.setSnapshot(newer);
  const older = ciSnapshot(6);
  older.tasks[0].verification = { status: "passed", checkedAt: "old" };
  pending.resolve(json({ snapshot: older, message: "passed" }));
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(app.state.snapshot.tasks[0].verification.status, "stale");
  assert.equal(app.state.reconciliationDraft.note, "keep this note");
  assert.match(app.detailDialog.innerHTML, /需要重新核验/);
  assert.doesNotMatch(app.detailDialog.innerHTML, /CI 核验通过/);
});
test("CI disclosures remain open through task refresh", () => {
  const app = harness(async () => json(ciSnapshot()));
  app.setSnapshot(ciSnapshot());
  app.openTask("task-a", "evidence");
  const nodes = {
    ".ci-candidate": { open: true },
    ".ci-contexts": { open: true },
  };
  app.detailDialog.querySelector = (selector) => nodes[selector] || null;
  Object.defineProperty(app.detailDialog, "innerHTML", {
    set() {
      Object.values(nodes).forEach((n) => {
        n.open = false;
      });
    },
  });
  app.refreshDetail();
  assert.equal(nodes[".ci-candidate"].open, true);
  assert.equal(nodes[".ci-contexts"].open, true);
});


test("a stale Jenkins build cannot open another pipeline and reports how to recover", () => {
  const app = harness(() => assert.fail("unexpected request"));
  app.state.view = "jenkins";
  app.state.jenkinsWorkspace = { builds: { jobName: "current", items: [{ number: 12 }] } };
  const dataset = { action: "jenkins-open-trace", job: "previous", build: "12" };
  app.listeners.get("click")({
    target: { closest: (s) => s === "[data-action]" ? { dataset } : null },
  });
  assert.equal(app.state.view, "jenkins");
  assert.match(app.toastMessages[0][0], /刷新/);
});

test("release reload is opt-in and unavailable while an action is pending", () => {
  const app = harness(() => assert.fail("unexpected request"));
  let reloads = 0;
  app.location.reload = () => { reloads++; };
  app.state.consoleUpdated = true;
  const click = () => app.listeners.get("click")({
    target: { closest: (s) => s === "[data-action]" ? { dataset: { action: "reload-console" } } : null },
    preventDefault() {},
  });
  app.window.confirm = () => false;
  click();
  assert.equal(reloads, 0);
  app.window.confirm = () => true;
  app.state.pendingAction = "trigger";
  click();
  assert.equal(reloads, 0);
  app.state.pendingAction = "";
  click();
  assert.equal(reloads, 1);
});

test("opening all dashboard history clears stale filters while ordinary sidebar navigation keeps them", () => {
  const app = harness(() => assert.fail("unexpected mutation"), { realTasks: true });
  app.setSnapshot(snapshot());
  Object.assign(app.state.taskFilters, { query: "absent", days: 7, status: "failed" });
  app.go("tasks");
  assert.equal(app.state.taskFilters.days, 7);
  app.go("overview");
  app.listeners.get("click")({
    target: { closest: (selector) => selector === "[data-action]" ?
      { dataset: { action: "navigate", view: "tasks" } } : null },
    preventDefault() {},
  });
  assert.equal(app.state.view, "tasks");
  assert.equal(app.state.taskFilters.days, 0);
  assert.equal(app.state.taskFilters.query, "");
  assert.equal(app.state.taskFilters.status, "all");
  assert.equal(app.state.taskHistoryScope, true);
  Object.assign(app.state.taskFilters, { query: "new search", days: 30 });
  app.go("overview");
  assert.equal(app.state.taskHistoryScope, false);
  app.go("tasks");
  assert.equal(app.state.taskFilters.query, "new search");
  assert.equal(app.state.taskFilters.days, 30);
});

test("Jenkins workspace search, chart filters and paging do not issue mutations", () => {
  const app = harness(() => {
    throw new Error("Jenkins view filtering must not make API requests");
  });
  app.setSnapshot(ciSnapshot());
  app.state.view = "jenkins";
  app.state.jenkinsPage = 4;
  app.listeners.get("input")({ target: { id: "jenkins-search", value: "build 27" } });
  assert.equal(app.state.jenkinsQuery, "build 27");
  assert.equal(app.state.jenkinsPage, 1);
  app.listeners.get("change")({ target: { id: "jenkins-page-size", value: "50" } });
  assert.equal(app.state.jenkinsPageSize, 50);
  const click = (dataset, id = "") => app.listeners.get("click")({
    target: { closest: (selector) => selector === "[data-action]" ? { dataset, id } : null },
    preventDefault() {},
  });
  click({ action: "jenkins-page", page: "3" });
  assert.equal(app.state.jenkinsPage, 3);
  click({ action: "jenkins-status-filter", value: "pending" }, "jenkins-filter-pending");
  assert.equal(app.state.jenkinsStatus, "pending");
  assert.equal(app.state.jenkinsPage, 1);
  click({ action: "jenkins-reset" });
  assert.equal(app.state.jenkinsQuery, "");
  assert.equal(app.state.jenkinsStatus, "all");
  assert.equal(app.state.jenkinsPage, 1);
});

test("Jenkins workspace filters and CI import drafts reset on project changes", () => {
  const app = harness(() => {
    throw new Error("Project projection must not make API requests");
  });
  app.setSnapshot(ciSnapshot());
  app.state.view = "jenkins";
  Object.assign(app.state, {
    jenkinsQuery: "old project",
    jenkinsStatus: "passed",
    jenkinsPage: 9,
    jenkinsPageSize: 50,
    ciImportDraft: { sourceId: "ci", buildNumber: "23" },
  });
  const next = ciSnapshot(9);
  next.project.id = "other-project";
  app.setSnapshot(next);
  assert.equal(app.state.jenkinsQuery, "");
  assert.equal(app.state.jenkinsStatus, "all");
  assert.equal(app.state.jenkinsPage, 1);
  assert.equal(app.state.jenkinsPageSize, 10);
  assert.equal(app.state.ciImportDraft, null);
});

const observedAt = "2026-11-29T01:00:00.000Z";
const bindJenkins = (source = ciSnapshot()) => ({ projectId: source.project.id, sourceFingerprint: source.integrations.jenkins.sourceFingerprint, observedAt });
const buildFeed = (numbers, source = ciSnapshot()) => ({
  ...bindJenkins(source), state: "ready", jobName: source.integrations.jenkins.jobName,
  items: numbers.map((number) => ({ number, timestampMs: number * 1000, building: false, result: "FAILURE", durationMs: 2000,
    stagesState: "ready", stages: [{ id: "5", name: "Prepare", status: "SUCCESS", durationMs: 1000 }, { id: "7", name: "Verify", status: "FAILED", durationMs: 1000 }] })),
});
const settle = () => new Promise((resolve) => setImmediate(resolve));

function deliveryHarness() {
  const reads = [];
  const current = { ...snapshot(), auth: { actor: "fixture", required: true } };
  const app = harness((path, { method, signal }) => {
    const pending = deferred();
    reads.push({ path, method, signal, ...pending });
    return pending.promise;
  }, { realRender: true });
  app.setSnapshot(current);
  app.go("delivery");
  assert.equal(reads.length, 0);
  clickAction(app, "delivery-read");
  assert.equal(reads[0].method, "GET");
  assert.match(reads[0].path, /^\/api\/healing\/workbench\/delivery-environment\?/);
  return { app, current, reads };
}

test("a delivery read belongs to one session even when its replacement keeps the same actor and project", async () => {
  const { app, current, reads } = deliveryHarness();
  app.setSnapshot({ ...current, revision: 5 });
  app.go("delivery");
  assert.equal(reads[0].signal.aborted, false);
  app.setSnapshot({ ...current, revision: 6, csrfToken: "replacement" });
  app.go("delivery");
  reads[0].resolve(json({ error: { code: "AUTH_REQUIRED" } }, 401));
  await settle();
  assert.equal(app.state.authRequired, false);
  assert.equal(reads[0].signal.aborted, true);
  assert.equal(app.state.deliveryCanvas.state, "idle");
  clickAction(app, "delivery-read");
  reads[1].resolve(json({ projectId: current.project.id, repo: current.project.repo, environments: [] }));
  await settle();
  assert.equal(app.state.deliveryCanvas.state, "unconfigured");
});

test("only a Hub delivery 401 expires the session and prevents a late snapshot restoring it", async () => {
  const { app, current, reads } = deliveryHarness();
  reads[0].resolve(json({ error: { code: "ARGO_AUTH_REQUIRED" } }, 502));
  await settle();
  assert.equal(app.state.deliveryCanvas.state, "forbidden");
  assert.equal(app.state.authRequired, false);
  clickAction(app, "delivery-read");
  const poll = app.loadData("live", { background: true });
  assert.equal(reads[2].path, "/api/healing/snapshot");
  reads[1].resolve(json({ error: { code: "AUTH_REQUIRED" } }, 401));
  await settle();
  assert.equal(app.state.authRequired, true);
  reads[2].resolve(json({ ...current, revision: 5 }));
  await poll;
  assert.equal(app.state.authRequired, true);
  assert.equal(app.state.snapshot, null);
  assert.equal(reads[2].signal.aborted, true);
  assert.equal(app.state.deliveryCanvas.state, "unavailable");
});

function jenkinsWorkspaceHarness() {
  const reads = [], details = [], runtimes = [];
  let current = ciSnapshot(), capacityForbidden = false;
  const runtime = (view) => ({ ...bindJenkins(current), view,
    queue: view !== "nodes" ? { state: "no-data", count: 0, items: [] } : null,
    nodes: view === "queue" ? null : current.integrations.jenkins.runtimeCapacity && !capacityForbidden
      ? { state: "ready", busy: 1, total: 2, items: [] }
      : { state: capacityForbidden ? "forbidden" : "unconfigured", busy: null, total: null, items: [] } });
  const app = harness((path, options) => {
    if (path === "/api/healing/snapshot") return Promise.resolve(json(current));
    if (path === "/api/healing/session" && options.method === "POST")
      return Promise.resolve(json({ snapshot: current, message: "Signed in" }));
    if (path === "/api/healing/session" && options.method === "DELETE")
      return Promise.resolve(json({ message: "Signed out" }));
    const [endpoint, query] = path.split("?");
    const params = new URLSearchParams(query);
    assert.equal(options.method, "GET");
    if (endpoint.endsWith("/jenkins-stages")) return Promise.resolve(json({ ...bindJenkins(current), state: "no-build", jobName: "app" }));
    if (endpoint.endsWith("/jenkins-runtime")) {
      const view = params.get("view");
      runtimes.push(view);
      return Promise.resolve(json(runtime(view)));
    }
    const request = { ...deferred(), signal: options.signal, params };
    if (endpoint.endsWith("/jenkins-build-detail")) details.push(request);
    else { assert.equal(endpoint, "/api/healing/workbench/jenkins-builds"); reads.push(request); }
    return request.promise;
  });
  app.setSnapshot(current);
  return { app, reads, details, runtimes, setRemote: (next) => { current = next; }, setCapacityForbidden: () => { capacityForbidden = true; } };
}
const focusedBuild = (app) => app.state.jenkinsWorkspace?.selection?.buildNumber;
function jenkinsAction(app, action, attributes = {}) {
  const button = { dataset: { action, ...attributes } };
  app.listeners.get("click")({ target: { closest: (selector) => selector === "[data-action]" ? button : null }, preventDefault() {} });
}
function detailReply(request, data, fields = {}) {
  const p = request.params;
  request.resolve(json({
    ...bindJenkins(), sourceFingerprint: p.get("source"), state: "ready", buildNumber: Number(p.get("number")),
    timestampMs: Number(p.get("timestampMs")), part: p.get("part"), stageId: p.get("stageId"),
    metadata: p.get("part") === "parameters" ? { jobName: "app", branch: null, commitSha: null } : null, data, ...fields,
  }));
}

test("Jenkins build window loads on entry and manual refresh but not background polling or task filtering", async () => {
  const { app, reads } = jenkinsWorkspaceHarness();
  assert.equal(reads.length, 0);
  app.go("jenkins");
  assert.equal(reads.length, 1);
  reads[0].resolve(json(buildFeed([27])));
  await settle();
  assert.equal(focusedBuild(app), 27);
  app.listeners.get("input")({ target: { id: "jenkins-search", value: "anything" } });
  await app.loadData("live", { background: true });
  assert.equal(reads.length, 1);
  clickAction(app, "refresh");
  await settle();
  assert.equal(reads.length, 2);
  reads[1].resolve(json(buildFeed([28, 27])));
  await settle();
  assert.equal(focusedBuild(app), 27);
});

test("a prior Jenkins page cannot overwrite new data or invalidate the session with a late reply", async () => {
  const { app, reads } = jenkinsWorkspaceHarness();
  app.go("jenkins");
  assert.equal(reads.length, 1);
  app.go("overview");
  assert.equal(reads[0].signal.aborted, true);
  assert.equal(app.state.jenkinsWorkspace, null);
  app.go("jenkins");
  reads[1].resolve(json(buildFeed([28])));
  await settle();
  reads[0].resolve(json({ error: { code: "AUTH_REQUIRED", message: "Old session" } }, 401));
  await settle();
  assert.equal(app.state.authRequired, false);
  assert.equal(focusedBuild(app), 28);
});

test("project or Jenkins source replacement aborts the old window, even with unchanged display labels", async () => {
  for (const edit of [
    (next) => { next.project.defaultBranch = "release"; next.integrations.jenkins.branch = "release"; },
    (next) => { next.integrations.jenkins.sourceFingerprint = "b".repeat(64); },
  ]) {
    const { app, reads, setRemote } = jenkinsWorkspaceHarness();
    app.go("jenkins");
    assert.equal(reads.length, 1);
    const next = ciSnapshot(5);
    edit(next);
    setRemote(next);
    await app.loadData("live", { background: true });
    assert.equal(reads[0].signal.aborted, true);
    assert.equal(reads.length, 2);
    reads[0].resolve(json(buildFeed([27])));
    reads[1].resolve(json(buildFeed([9], next)));
    await settle();
    assert.equal(focusedBuild(app), 9);
  }
});

test("a window from a project or source changed after the last snapshot is not rendered", async () => {
  const { app, reads } = jenkinsWorkspaceHarness();
  for (const wrongScope of [
    { ...buildFeed([7]), sourceFingerprint: "b".repeat(64) },
    { ...buildFeed([8]), projectId: "different-project" },
  ]) {
    app.go("jenkins");
    reads.at(-1).resolve(json(wrongScope));
    await settle();
    assert.equal(app.state.jenkinsWorkspace.builds.state, "source-changed");
    assert.equal(focusedBuild(app), undefined);
    app.go("overview");
  }
});

test("Jenkins window reads are isolated across logout and login", async () => {
  const { app, reads, setRemote } = jenkinsWorkspaceHarness();
  app.go("jenkins");
  assert.equal(reads.length, 1);
  clickAction(app, "session-logout");
  await settle();
  assert.equal(reads[0].signal.aborted, true);
  assert.equal(app.state.authRequired, true);
  assert.equal(app.state.jenkinsWorkspace, null);
  const next = ciSnapshot(6);
  next.csrfToken = "new-session";
  setRemote(next);
  await app.authenticate({ values: { token: "fixture-token" } });
  assert.equal(reads.length, 2);
  reads[1].resolve(json(buildFeed([28], next)));
  reads[0].resolve(json(buildFeed([27])));
  await settle();
  assert.equal(focusedBuild(app), 28);
});

test("a current Jenkins session failure clears the workspace and requests authentication", async () => {
  const { app, reads } = jenkinsWorkspaceHarness();
  app.go("jenkins");
  assert.equal(reads.length, 1);
  reads[0].resolve(json({ error: { code: "AUTH_REQUIRED", message: "Expired" } }, 401));
  await settle();
  assert.equal(app.state.authRequired, true);
  assert.equal(app.state.jenkinsWorkspace, null);
});

test("matrix navigation selects the right run and stage, and an older subtab cannot overwrite a newer one", async () => {
  const { app, reads, details } = jenkinsWorkspaceHarness();
  app.go("jenkins");
  assert.equal(reads.length, 1);
  reads[0].resolve(json(buildFeed([42, 41])));
  await settle();
  const first = details.at(-1);
  assert.equal(first.params.get("number"), "42");
  assert.equal(first.params.get("stageId"), "7");
  jenkinsAction(app, "jenkins-workspace-tab", { tab: "history" });
  jenkinsAction(app, "jenkins-history-cell", { number: "41", timestamp: "41000", stage: "7" });
  assert.equal(app.state.jenkinsWorkspace.tab, "overview");
  assert.equal(focusedBuild(app), 41);
  assert.equal(first.signal.aborted, true);
  detailReply(first, null, { state: "not-collected" });
  jenkinsAction(app, "jenkins-detail-tab", { tab: "report" });
  const report = details.at(-1);
  assert.equal(report.params.has("stageId"), false);
  jenkinsAction(app, "jenkins-detail-tab", { tab: "artifacts" });
  const artifacts = details.at(-1);
  detailReply(artifacts, { names: ["release.tgz"] });
  detailReply(report, { totalCount: 1, failCount: 0, skipCount: 0 });
  await settle();
  assert.equal(report.signal.aborted, true);
  assert.equal(app.state.jenkinsWorkspace.detail.part, "artifacts");
  assert.deepEqual(app.state.jenkinsWorkspace.detail.data.names, ["release.tgz"]);
  jenkinsAction(app, "jenkins-detail-tab", { tab: "parameters" });
  detailReply(details.at(-1), null, { timestampMs: 999 });
  await settle();
  assert.notEqual(app.state.jenkinsWorkspace.detail.state, "ready");
  clickAction(app, "open-task", "task-a");
  for (const tab of ["diff", "evidence", "logs", "trace"]) {
    jenkinsAction(app, "detail-tab", { tab });
    assert.equal(app.state.detailTab, tab);
    assert.equal(focusedBuild(app), 41);
  }
  clickAction(app, "close-detail");
  assert.equal(app.detailDialog.open, false);
});

test("Jenkins permission failure clears capacity in both summary and node caches", async () => {
  const { app, reads, setRemote, setCapacityForbidden } = jenkinsWorkspaceHarness();
  const enabled = ciSnapshot();
  enabled.integrations.jenkins.runtimeCapacity = true;
  setRemote(enabled);
  app.setSnapshot(enabled);
  app.go("jenkins");
  reads[0].resolve(json(buildFeed([42], enabled)));
  await settle();
  assert.equal(app.state.jenkinsWorkspace.runtime.summary.nodes.total, 2);
  jenkinsAction(app, "jenkins-workspace-tab", { tab: "nodes" });
  await settle();
  setCapacityForbidden();
  clickAction(app, "refresh");
  await settle();
  assert.equal(app.state.jenkinsWorkspace.runtime.nodes.nodes.state, "forbidden");
  assert.equal(app.state.jenkinsWorkspace.runtime.summary.nodes.state, "forbidden");
  assert.equal(app.state.jenkinsWorkspace.runtime.summary.nodes.total, null);
  jenkinsAction(app, "jenkins-workspace-tab", { tab: "overview" });
  await settle();
  assert.equal(app.state.jenkinsWorkspace.runtime.summary.nodes.total, null);
});

test("withdrawing capacity permission clears already received node data after snapshot polling", async () => {
  const { app, reads, setRemote } = jenkinsWorkspaceHarness();
  const enabled = ciSnapshot();
  enabled.integrations.jenkins.runtimeCapacity = true;
  setRemote(enabled);
  app.setSnapshot(enabled);
  app.go("jenkins");
  reads[0].resolve(json(buildFeed([42], enabled)));
  await settle();
  jenkinsAction(app, "jenkins-workspace-tab", { tab: "nodes" });
  await settle();
  app.state.jenkinsWorkspace.runtime.nodes.nodes = { state: "ready", total: 2, busy: 1, items: [] };
  const withdrawn = ciSnapshot();
  withdrawn.integrations.jenkins.runtimeCapacity = false;
  setRemote(withdrawn);
  await app.loadData("live", { background: true });
  await settle();
  assert.notEqual(app.state.jenkinsWorkspace.runtime.nodes?.nodes?.state, "ready");
  assert.equal(app.state.jenkinsWorkspace.runtime.nodes?.nodes?.total ?? null, null);
});

test("task drawer restores the triggering control after polling replaced the DOM", () => {
  const app = harness(async () => json(ciSnapshot()));
  app.setSnapshot(ciSnapshot());
  const original = { id: "jenkins-task-task-a", isConnected: false };
  let focused = false;
  app.document.activeElement = original;
  app.openTask("task-a", "trace");
  app.document.getElementById = (id) => id === original.id ? { focus() { focused = true; } } : null;
  app.restoreFocus();
  assert.equal(focused, true);
});

test("classic approval shortcuts keep the selected task through evidence, execution, and trace", async () => {
  const current = ciSnapshot();
  const item = current.tasks[0];
  item.reviewState = "approved";
  item.evidence = { checksPass: ["candidate-check"], checksFail: [] };
  item.result.evidence = { checksPass: ["execution-check"], checksFail: [] };
  const requests = [];
  const app = harness(async (path, { method }) => {
    requests.push({ path, method });
    return json({ items: [] });
  });
  app.setSnapshot(current);
  // The task-specific shortcut opens the original task flow from the new inbox.
  clickAction(app, "select-approval", item.task.id);
  assert.equal(app.state.approvalScope, "tasks");
  const classic = renderShell({ ...app.state, loading: false, presentation: "legacy" });
  const shortcut = classic.match(/<button[^>]*id="af-candidate-evidence"[^>]*data-id="([^"]+)"[^>]*data-tab="([^"]+)"/);
  assert.ok(shortcut);
  assert.equal(shortcut[1], "task-a");
  clickAction(app, "open-task", shortcut[1], shortcut[2]);
  assert.equal(app.state.selectedTask, "task-a");
  assert.equal(app.state.detailTab, "evidence");
  assert.match(app.detailDialog.innerHTML, /候选方案验证证据[\s\S]*candidate-check[\s\S]*执行结果证据[\s\S]*execution-check/);
  clickAction(app, "detail-tab", undefined, "trace");
  assert.match(app.detailDialog.innerHTML, /当前执行记录[\s\S]*租约状态/);
  clickAction(app, "wb-open-trace", "task-a");
  assert.equal(app.state.view, "trace");
  assert.equal(app.state.traceSelected, "task-a");
  assert.equal(app.detailDialog.open, false);
  await settle();
  assert.deepEqual(requests, [{ path: "/api/healing/advanced/trace?workflow=task-a", method: "GET" }]);
});

function requirementsHarness() {
  const requests = [];
  let revision = 4;
  const app = harness(async (path) => {
    requests.push(path);
    if (path === "/api/healing/snapshot") return json({ ...snapshot(), revision: ++revision });
    if (path.includes("/github-issues?")) return json({ items: [{ number: 7, title: "Fixture issue" }] });
    if (path.includes("/github-issue?")) return json({ item: { number: 7, title: "Fixture issue", body: "Body" }, comments: [] });
    if (path.includes("/issue-draft"))return json({draft:null,pending:null});
    if (path.includes("/issue-edit-status"))return json({enabled:false});
    return json({ items: [] });
  });
  app.setSnapshot(snapshot());
  app.state.loading = false;
  app.go("requirements");
  return { app, requests };
}

test("comment search receives the final IME text through the real application listener", async () => {
  const { app, requests } = requirementsHarness();
  await settle();
  const reads = requests.length;
  app.listeners.get("input")({ target: { id: "wb-comment-search", value: "ce" }, isComposing: true });
  app.listeners.get("compositionend")({ target: { id: "wb-comment-search", value: "测试" } });
  assert.equal(app.state.workbench.commentQuery, "测试");
  assert.equal(requests.length, reads);
});

test("pausing GitHub workbench reads leaves the application snapshot polling active", async () => {
  const { app, requests } = requirementsHarness();
  await settle();
  clickAction(app, "wb-github-pause");
  const reads = requests.length;
  app.poll();
  await settle();
  assert.equal(app.state.snapshot.revision, 5);
  assert.deepEqual(requests.slice(reads), ["/api/healing/snapshot"]);
  assert.equal(app.state.workbench.githubPaused, true);
});

test("workspace runtime reads follow the active tab and its filter is distinct from imported tasks", async () => {
  const { app, reads, runtimes } = jenkinsWorkspaceHarness();
  app.go("jenkins");
  assert.equal(reads.length, 1);
  reads[0].resolve(json(buildFeed([42, 41])));
  await settle();
  app.listeners.get("input")({ target: { id: "jenkins-search", value: "old-task" } });
  app.listeners.get("input")({ target: { id: "jenkins-build-search", value: "41" } });
  assert.equal(focusedBuild(app), 41);
  assert.equal(app.state.jenkinsQuery, "old-task");
  jenkinsAction(app, "jenkins-build-reset");
  assert.equal(app.state.jenkinsQuery, "old-task");
  jenkinsAction(app, "jenkins-workspace-tab", { tab: "queue" });
  await settle();
  jenkinsAction(app, "jenkins-workspace-tab", { tab: "nodes" });
  await settle();
  assert.deepEqual(runtimes, ["summary", "queue", "nodes"]);
  assert.equal(reads.length, 1);
});

test("all workspace caches reset before a project, repository or login can be reused", () => {
  const app = harness(() => { throw new Error("unexpected request"); });
  const expected = ["Collab","Kr100","Ops99","Rnd98","Workspace97"];
  const current = snapshot();
  app.setSnapshot(current);
  app.resets.length = 0;
  app.setSnapshot({...current, revision: current.revision+1});
  assert.deepEqual(app.resets, []);
  for (const next of [
    { ...snapshot(), project: { ...current.project, id: "next" }},
    { ...snapshot(), project: { ...current.project, id: "next", repo:"org/other" }},
    { ...snapshot("new-session"),project:{ ...current.project, id:"next",repo:"org/other" }},
  ]) {
    app.setSnapshot(next);
    assert.deepEqual(app.resets.splice(0).sort(), expected);
  }
  app.requireAuthentication(new Error("expired"));
  assert.deepEqual(app.resets.splice(0).sort(),expected);
});

function approvalSnapshot() {
  const value = snapshot();
  const make = (id, project = value.project) => ({
    task: { id, payload: { repo: project.repo }, metadata: { createdAt: "2025-01-01T00:00:00Z" } },
    deliveryBinding: { projectScope: projectScope(project) },
    status: { status: "pending" }, title: "Local " + id, trace: [], diff: [],
    reviewState: "pending",
    approvalFlow: {
      source: "server", schemaVersion: 1, round: 1, status: "pending", history: [],
      gates: createApprovalGates(),
      checks: Object.fromEntries(["plan", "quality", "safety"].map(key => [key, { status: "completed" }])),
    },
  });
  const incomplete = make("incomplete");
  delete incomplete.approvalFlow.checks.quality;
  const future = make("future");
  future.task.metadata.createdAt = "2099-01-01T00:00:00Z";
  const closed = make("closed");
  closed.reviewState = closed.approvalFlow.status = "cancelled";
  const legacy = make("legacy");
  delete legacy.deliveryBinding;
  const otherRepo = make("other-repo", { ...value.project, repo: "fixture/other" });
  delete otherRepo.deliveryBinding;
  value.tasks = [
    make("other-project", { ...value.project, id: "elsewhere" }),
    otherRepo, incomplete, future, closed, make("first"), legacy, make("last"),
  ];
  return value;
}

function approvalApp(value) {
  const requests = [];
  const app = harness(async path => {
    requests.push(path);
    return json({ source: "local-inbox", projectId: value.project.id, repo: value.project.repo, items: [] });
  }, { realTasks: true });
  app.setSnapshot(value);
  app.state.loading = false;
  const page = () => renderShell(app.state);
  function click(pattern) {
    const button = page().match(pattern)?.[0];
    assert.ok(button, String(pattern));
    const dataset = Object.fromEntries([...button.matchAll(/data-(\w+)="([^"]+)"/g)].map(([,k,v]) => [k,v]));
    app.listeners.get("click")({
      target: { closest: selector => selector === "[data-action]" ? { dataset } : null },
      preventDefault() {},
    });
  }
  return { app, click, page, requests };
}

const overviewCount = /<button[^>]*data-view="approvals"[^>]*>\s*<span>待审批<\/span><strong>3<\/strong>/;
for (const [name, entry] of [
  ["count", overviewCount],
  ["all", /<button[^>]*data-view="approvals"[^>]*>全部 3 项待审批/],
  ["mobile", /<button[^>]*data-view="approvals"[^>]*>待审批<\/button>/],
]) {
  test(`overview approval ${name} opens just the counted project queue, sidebar still opens my inbox`, async () => {
    const { app, click, page, requests } = approvalApp(approvalSnapshot());
    const visible = () => [...page().matchAll(/<button[^>]*class="af-request [^>]*data-id="([^"]+)"[^>]*>/g)]
      .filter(([button]) => !button.includes(" hidden")).map(([,id]) => id);
    click(entry);
    assert.equal(app.state.view, "approvals");
    assert.equal(app.state.approvalScope, "tasks");
    assert.deepEqual(visible(), ["first", "legacy", "last"]);
    assert.match(page(), /待处理 <span>3<\/span>/);
    assert.match(page(), /id="approval-decision-form" data-task-id="first"/);
    click(/<button[^>]*data-filter="all"[^>]*>/);
    assert.ok(visible().includes("closed"));
    assert.ok(visible().includes("incomplete"));
    assert.doesNotMatch(page(), /data-id="other-(project|repo)"/);
    click(/<button[^>]*data-filter="pending"[^>]*>/);
    assert.deepEqual(visible(), ["first", "legacy", "last"]);
    assert.match(page(), /id="approval-decision-form" data-task-id="first"/);
    click(/<button[^>]*data-filter="all"[^>]*>/);
    click(/<button[^>]*data-action="select-approval"[^>]*data-id="closed"[^>]*>/);
    app.go("overview");
    click(entry);
    assert.deepEqual(visible(), ["first", "legacy", "last"]);
    assert.match(page(), /id="approval-decision-form" data-task-id="first"/);
    assert.deepEqual(requests, []);
    app.listeners.get("click")({
      target: { closest: selector => selector.includes(".sidebar") ? { getAttribute: () => "#approvals" } : null },
      preventDefault() {},
    });
    await settle();
    assert.equal(app.state.approvalScope, "requirements");
    assert.match(page(), /待我处理的需求/);
    assert.equal(requests.length, 1);
    assert.match(requests[0], /workbench\/requirement-inbox/);
    click(/<button[^>]*data-action="approval-scope" data-value="tasks"[^>]*>/);
    assert.deepEqual(visible(), ["first", "legacy", "last"]);
  });
}

test("approval flow only invites a viewer who can decide and keeps both button permissions", () => {
  const value = approvalSnapshot();
  const { app, page } = approvalApp(value);
  clickAction(app, "select-approval", "first");
  assert.match(page(), /等待你处理/);
  assert.match(page(), /需要你的决定/);
  assert.doesNotMatch(page(), /value="(approve|reject)-gate"[^>]*disabled/);
  app.setSnapshot({ ...value, capabilities: { approve: false } });
  assert.equal(page().match(/等待你处理|需要你的决定/g), null);
  for (const decision of ["approve", "reject"])
    assert.match(page(), new RegExp(`value="${decision}-gate"[^>]*disabled`));
});

test("an approval selection cannot follow an account or project switch even when task IDs repeat", () => {
  for (const change of [{ auth: { actor: "other" } }, { csrfToken: "next-session" }, { project: { ...snapshot().project, id: "next" } }]) {
    const value = approvalSnapshot();
    const { app } = approvalApp(value);
    clickAction(app, "select-approval", "last");
    app.listeners.get("input")({ target: { id: "approval-comment", value: "previous draft" } });
    clickAction(app, "approval-tab", null, "history");
    app.setSnapshot({ ...value, revision: 5 });
    assert.equal(app.state.approvalTab, "history");
    assert.equal(app.state.approvalTaskId, "last");
    assert.equal(app.state.approvalComment, "previous draft");
    app.setSnapshot({ ...value, revision: 6, ...change });
    assert.notEqual(app.state.approvalTaskId, "last");
    assert.equal(app.state.approvalComment, "");
    assert.equal(app.state.approvalTab, "flow");
  }
});

test("overview approvals keep a draft on its own task across node clicks, never on a sibling", () => {
  const { app, click, page } = approvalApp(approvalSnapshot());
  click(overviewCount);
  app.listeners.get("input")({ target: { id: "approval-comment", value: "local note" } });
  click(/<button[^>]*data-action="flow-node"[^>]*data-node-id="quality"[^>]*>/);
  click(/<button[^>]*data-action="flow-node"[^>]*data-node-id="code-review"[^>]*>/);
  assert.equal(page().includes("local note"), true);
  clickAction(app, "select-approval", "last");
  assert.equal(page().includes("local note"), false);
});

test("zero overview approvals never falls back to another project or a gate without checks", () => {
  const value = approvalSnapshot();
  value.tasks = value.tasks.filter(row => ["other-project", "incomplete", "closed"].includes(row.task.id));
  const { click, page, requests } = approvalApp(value);
  click(/<button[^>]*data-view="approvals"[^>]*>\s*<span>待审批<\/span><strong>0<\/strong>/);
  assert.match(page(), /待处理 <span>0<\/span>/);
  assert.equal(page().includes('data-id="other-project"'), false);
  assert.equal(page().includes('id="approval-decision-form"'), false);
  assert.deepEqual(requests, []);
});

for (const previous of ["pending", "all"]) {
  test("overview opens only pending approvals for its project after " + previous, () => {
    const { app, click, page, requests } = approvalApp(approvalSnapshot());
    app.state.approvalFilter = previous;
    app.state.approvalTaskId = "closed";
    app.state.approvalComment = "previous draft";
    click(overviewCount);
    assert.equal(app.state.approvalFilter, "pending");
    const rows = [...page().matchAll(/<button[^>]*class="af-request [^>]*data-id="([^"]+)"[^>]*>/g)]
      .filter(([button]) => !button.includes(" hidden")).map(([, id]) => id);
    assert.deepEqual(rows, ["first", "legacy", "last"]);
    assert.match(page(), /id="approval-decision-form" data-task-id="first"/);
    assert.doesNotMatch(page(), /previous draft|data-id="other-(project|repo)"/);
    assert.deepEqual(requests, []);
  });
}

for (const id of ["other-repo", "last"]) {
  test("approval draft follows only its own task across queue switches: " + id, () => {
    const { app, click, page } = approvalApp(approvalSnapshot());
    app.state.view = "tasks";
    clickAction(app, "select-approval", "first");
    click(new RegExp('<button[^>]*data-action="select-approval"[^>]*data-id="' + id + '"[^>]*>'));
    const note = "ONLY-" + id;
    app.listeners.get("input")({ target: { id: "approval-comment", value: note } });
    app.state.approvalError = "old-error";
    assert.ok(page().includes(note));
    click(/<button[^>]*data-action="approval-scope"[^>]*data-value="requirements"[^>]*>/);
    click(/<button[^>]*data-action="approval-scope"[^>]*data-value="tasks"[^>]*>/);
    const expected = id === "last" ? id : "first";
    assert.equal(page().match(/id="approval-decision-form" data-task-id="([^"]+)"/)?.[1], expected);
    assert.equal(page().includes(note), expected === id);
    assert.equal(app.state.approvalTaskId, expected);
    if (expected !== id) {
      assert.equal(app.state.approvalError, "");
      assert.equal(app.state.approvalComment, "");
    }
  });
}

for (const change of ["removed", "round", "gate"]) {
  test("approval draft cannot cross a new snapshot boundary: " + change, () => {
    const snapshot = approvalSnapshot();
    const { app, click, page } = approvalApp(snapshot);
    click(overviewCount);
    clickAction(app, "select-approval", "last");
    app.listeners.get("input")({ target: { id: "approval-comment", value: "old draft" } });
    const next = structuredClone(snapshot);
    next.revision = 7;
    const flow = next.tasks.find(t => t.task.id === "last").approvalFlow;
    if (change === "removed") next.tasks = next.tasks.filter(t => t.task.id !== "last");
    if (change === "round") flow.round++;
    if (change === "gate") {
      flow.gates[0].status = "approved";
      flow.gates[1].status = "pending";
    }
    app.setSnapshot(next);
    assert.equal(app.state.approvalComment, "");
    assert.doesNotMatch(page(), /old draft/);
  });
}

test("task approval draft never appears on a different task in the requirements shortcut", () => {
  const { app, page } = approvalApp(approvalSnapshot());
  clickAction(app, "select-approval", "last");
  app.listeners.get("input")({ target: { id: "approval-comment", value: "full-page note" } });
  assert.ok(page().includes("full-page note"));
  app.state.workspace97 = { approvalTaskId: "first" };
  app.go("requirements");
  assert.match(page(), /id="approval-decision-form"[^>]*data-task-id="first"/);
  assert.doesNotMatch(page(), /full-page note/);
});

test("a direct route cannot display an approval draft for an unlisted legacy task", () => {
  const { app, page } = approvalApp(approvalSnapshot());
  app.state.view = "tasks";
  clickAction(app, "select-approval", "other-repo");
  app.listeners.get("input")({ target: { id: "approval-comment", value: "legacy opinion" } });
  app.state.approvalProjectOnly = true;
  assert.match(page(), /id="approval-decision-form" data-task-id="first"/);
  assert.doesNotMatch(page(), /legacy opinion/);
});

for (const change of ["same", "scope", "success", "round", "gate", "session", "expired"]) {
  test("approval response belongs to the submitted task and gate: " + change, async () => {
    const value = approvalSnapshot();
    const { app, click, page } = approvalApp(value);
    app.state.view = "tasks";
    clickAction(app, "select-approval", "other-repo");
    const pending = Promise.withResolvers();
    app.api.decideApproval = () => pending.promise;
    app.listeners.get("submit")({
      preventDefault() {},
      target: { id: "approval-decision-form", values: { comment: "old note" },
        dataset: { taskId: "other-repo", nodeId: "code-review", round: "1" } },
      submitter: { value: "reject-gate" },
    });
    assert.equal(app.state.pendingAction, "approval:other-repo");
    const switched = ["scope", "success", "expired"].includes(change);
    if (switched) {
      click(/<button[^>]*data-action="approval-scope"[^>]*data-value="requirements"[^>]*>/);
      click(/<button[^>]*data-action="approval-scope"[^>]*data-value="tasks"[^>]*>/);
      assert.equal(app.state.approvalTaskId, "first");
    } else if (change !== "same") {
      const next = structuredClone(value);
      next.revision++;
      const flow = next.tasks.find(t => t.task.id === "other-repo").approvalFlow;
      if (change === "round") flow.round++;
      if (change === "gate") {
        flow.gates[0].status = "approved";
        flow.gates[1].status = "pending";
      }
      if (change === "session") next.csrfToken = "new-session";
      app.setSnapshot(next);
      if (change === "session") clickAction(app, "select-approval", "other-repo");
    }
    const message = "only the old decision failed";
    if (change === "success") pending.resolve({ snapshot: { ...value, revision: 7 } });
    else pending.reject(Object.assign(new Error(message), { status: change === "expired" ? 401 : 500 }));
    await settle();
    assert.equal(app.state.pendingAction, "");
    if (change === "expired") {
      assert.equal(app.state.authRequired, true);
      return;
    }
    if (change === "success") assert.equal(app.state.snapshot.revision, 7);
    if (switched) assert.equal(app.state.approvalTaskId, "first");
    assert.equal(app.state.approvalError, change === "same" ? message : "");
    assert.equal(page().includes(message), change === "same");
  });
}

test("Autoloop uses the real app lifecycle and a current 401 clears its ledger and session", async () => {
  let reads = 0;
  const value = { source: "autoloop", observedAt: "2027-01-01T14:00:00.000Z", seq: 1,
    totals: { done: 3 }, runs: [], cards: [], agents: [], lines: [], channels: [] };
  const app = harness(async path => {
    if (path === "/api/healing/snapshot") return json(snapshot());
    assert.equal(path, "/api/healing/workbench/autoloop");
    return ++reads === 1 ? json(value) : json({ error: { code: "AUTH_REQUIRED", message: "expired" } }, 401);
  });
  app.setSnapshot(snapshot());
  app.go("autoloop");
  await settle();
  assert.equal(app.state.autoloopWorkspace.state, "ready");
  assert.equal(app.state.autoloopWorkspace.value.totals.done, 3);
  app.go("tasks");
  await settle();
  assert.equal(reads, 1, "other modules never start Autoloop requests");
  app.go("autoloop");
  await settle();
  assert.equal(reads, 1, "returning within one session uses the cached read");
  await app.loadData();
  await settle();
  assert.equal(reads, 2, "manual refresh reaches the existing connector");
  assert.equal(app.state.authRequired, true);
  assert.equal(app.state.snapshot, null);
  assert.equal(app.state.autoloopWorkspace.value, null);
});

for (const outcome of ["success", "failure", "expired", "left-page", "changed-project"]) {
  test("Autoloop refresh feedback waits for the requested read: " + outcome, async () => {
    let reads = 0;
    const pendingRead = deferred();
    const value = { source: "autoloop", observedAt: "2027-01-01T14:00:00.000Z", seq: 1,
      totals: { done: 3 }, runs: [], cards: [], agents: [], lines: [], channels: [] };
    const app = harness(async path => {
      if (path === "/api/healing/snapshot") return json(snapshot());
      assert.equal(path, "/api/healing/workbench/autoloop");
      return ++reads === 1 ? json(value) : pendingRead.promise;
    });
    app.setSnapshot(snapshot());
    app.go("autoloop");
    await settle();
    clickAction(app, "refresh");
    await settle();
    assert.equal(app.state.autoloopWorkspace.state, "loading");
    assert.deepEqual(app.toastMessages, [], "snapshot completion alone must not claim Autoloop success");
    if (outcome === "left-page") app.go("tasks");
    if (outcome === "changed-project") app.setSnapshot({ ...snapshot(), project: { ...snapshot().project, id: "other-project" } });
    const status = outcome === "expired" ? 401 : outcome === "failure" ? 502 : 200;
    pendingRead.resolve(status === 200 ? json({ ...value, seq: 2 })
      : json({ error: { code: status === 401 ? "AUTH_REQUIRED" : "UPSTREAM_UNAVAILABLE", message: "source rejected refresh" } }, status));
    await settle();
    if (["expired", "left-page", "changed-project"].includes(outcome)) {
      assert.deepEqual(app.toastMessages, []);
      if (outcome === "expired") assert.equal(app.state.authRequired, true);
    } else if (outcome === "failure") {
      assert.equal(app.toastMessages.length, 1);
      assert.deepEqual(Array.from(app.toastMessages[0]), ["刷新失败：source rejected refresh", "error"]);
    } else {
      assert.equal(app.state.autoloopWorkspace.value.seq, 2);
      assert.equal(app.toastMessages.length, 1);
      assert.deepEqual(Array.from(app.toastMessages[0]), ["已刷新 Autoloop 工作台", "success"]);
    }
  });
}
