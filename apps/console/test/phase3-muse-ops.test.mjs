import test from "node:test";
import assert from "node:assert/strict";
import { mountMuse } from "../public/v20/app/muse-main.js";
import { parseMuseRoute } from "../public/v20/app/muse-routes.js";
import { inspectorEmptyCopy } from "../public/v20/domains/approvals/index.js";
import { activityMuseModel, exportActivity } from "../public/v20/domains/activity/index.js";
import { waterfallBars } from "../public/v20/domains/trace/index.js";
import { SIM_FALLBACK } from "../public/v20/domains/engine/index.js";
import { memoryStorage, snapshot } from "./helpers/snapshot.mjs";

function eventTarget() {
  const events = new Map();
  return {
    events,
    addEventListener(type, handler) {
      events.set(type, handler);
    },
    removeEventListener(type) {
      events.delete(type);
    },
    fire(type, target, properties = {}) {
      return events.get(type)?.({
        target,
        preventDefault() {},
        stopPropagation() {},
        ...properties,
      });
    },
  };
}

function action(name, extra = {}) {
  return {
    disabled: false,
    dataset: { action: name, ...extra },
    closest(selector) {
      return selector === "[data-action]" ? this : null;
    },
  };
}

function harness({ hash = "#requirements", api, search = "" } = {}) {
  const statusBar = { className: "", innerHTML: "" };
  const doc = {
    activeElement: null,
    documentElement: { dataset: {} },
    getElementById: () => null,
  };
  const root = {
    ...eventTarget(),
    innerHTML: "",
    dataset: {},
    ownerDocument: doc,
    querySelector(selector) {
      if (selector === "[data-sse-status]" && this.innerHTML.includes("data-sse-status"))
        return statusBar;
      return null;
    },
  };
  const host = {
    ...eventTarget(),
    location: { hash, search },
    localStorage: memoryStorage(),
    matchMedia: () => ({ matches: false }),
    history: {
      replaceState(_s, _t, url) {
        host.location.hash = url;
      },
    },
  };
  const app = mountMuse({
    root,
    host,
    api,
    storage: memoryStorage(),
    fetch: async () => ({ ok: false, status: 503, body: null }),
    now: () => Date.parse("2027-01-02T06:00:00.000Z"),
  });
  return { app, root, host };
}

function baseApi(overrides = {}) {
  const calls = [];
  const api = {
    calls,
    read: async () =>
      snapshot({
        capabilities: {
          trigger: true,
          cancel: true,
          retry: true,
          approve: true,
          updateRules: true,
          updateMonitoring: true,
          importCi: overrides.importCi ?? false,
          reconcile: true,
          ...(overrides.capabilities || {}),
        },
        storage: overrides.storage || { status: "ready" },
        tasks: overrides.tasks ?? [],
        engines: [],
        rules: overrides.rules ?? [
          { id: "lint-auto-fix", name: "Lint错误自动修复", enabled: true, match: { taskType: "lint-error" } },
        ],
        configRevisions: overrides.configRevisions || { rules: 1, monitoring: 2 },
        monitoring: overrides.monitoring || { configured: false, namespaces: [] },
        integrations: overrides.integrations || { jenkins: { configured: false } },
        activity: overrides.activity ?? [],
      }),
    login: async () => snapshot(),
    logout: async () => {},
    clear() {},
    invalidateReads() {},
    mutateExisting: async (name, options) => {
      calls.push({ name, options });
      if (overrides.mutate) return overrides.mutate(name, options);
      return { snapshot: snapshot({ tasks: overrides.tasks ?? [] }) };
    },
    readExisting: async (name) => {
      calls.push({ read: name });
      if (overrides.readExisting) return overrides.readExisting(name);
      throw Object.assign(new Error("unconfigured"), { status: 422, code: "WORKBENCH_UNCONFIGURED" });
    },
    superagent: async (method) => {
      calls.push({ method });
      if (method === "superagentPlans") return { plans: overrides.plans ?? [] };
      if (method === "superagentRooms") return { rooms: [] };
      if (method === "superagentAgents") return { agents: [], runtimes: [] };
      return {};
    },
    hub: async (method, ...args) => {
      calls.push({ hub: method, args });
      if (overrides.hub) return overrides.hub(method, ...args);
      if (method === "readWorkbench") {
        if (args[0] === "requirement-inbox") return { items: overrides.inbox ?? [] };
        throw Object.assign(new Error("zentao unconfigured"), { status: 422 });
      }
      if (method === "phase3Get") {
        const path = args[0];
        if (path.startsWith("/metrics/ai"))
          return overrides.ai ?? { empty: true, runCount: 0, costTotal: 0, tokenTotal: 0, agents: [] };
        if (path.startsWith("/alerts/instances"))
          return overrides.alerts ?? { configured: false, items: [], sources: [], connection: "未接入数据源（含配置入口）" };
        if (path.startsWith("/trust-ladder"))
          return { enabled: false, note: "未启用自动放行策略", configRevision: 0, tiers: [] };
        if (path.startsWith("/budget/policy"))
          return { dailyLimitUsd: null, configRevision: 0, note: "未接入真实用量指标，熔断器保持观察，不复制演示状态。" };
        if (path.startsWith("/engine/breakers"))
          return { configured: false, items: [{ id: "daily-budget", name: "日预算熔断", state: "unconfigured", note: "未接入真实指标" }], configRevision: 0 };
        if (path.startsWith("/repair-policy")) return { status: "empty" };
      }
      if (method === "phase3Send") {
        if (overrides.phase3Send) return overrides.phase3Send(...args);
        if (args[0] === "/engine/simulate")
          return { matched: false, message: SIM_FALLBACK, dryRun: true };
        return { message: "ok" };
      }
      if (method === "readAdvanced") throw Object.assign(new Error("trace quality missing"), { status: 422 });
      if (method === "readMonitoringFindings") throw Object.assign(new Error("findings unconfigured"), { status: 422 });
      return {};
    },
  };
  return api;
}

test("legacy hashes land on Phase 3 pages and settings expands monitoring config", async () => {
  assert.equal(parseMuseRoute("#settings").page, "metrics");
  assert.equal(parseMuseRoute("#settings").openMonitor, true);
  assert.equal(parseMuseRoute("#settings").openConfig, true);
  assert.equal(parseMuseRoute("#monitor").page, "metrics");
  assert.equal(parseMuseRoute("#rules").page, "engine");
  assert.equal(parseMuseRoute("#safety").page, "engine");
  assert.equal(parseMuseRoute("#audit").page, "activity");
  assert.equal(parseMuseRoute("#workers").page, "agents");

  const api = baseApi();
  const { app, root, host } = harness({ hash: "#settings", api });
  await app.ready;
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.match(root.innerHTML, /监控配置/);
  assert.match(root.innerHTML, /id="metrics-monitor-config"/);
  assert.doesNotMatch(root.innerHTML, /id="metrics-monitor-config" hidden/);
  assert.match(root.innerHTML, /全局配置/);
  host.location.hash = "#audit";
  await host.fire("hashchange");
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.match(root.innerHTML, /审计时间线/);
  app.dispose();
});

test("phase 3 inspector empty copy is route-specific and never reuses approval wording", () => {
  for (const page of ["requirements", "trace", "metrics", "healing", "engine", "jenkins", "activity"]) {
    const copy = inspectorEmptyCopy(page);
    assert.notEqual(copy, "选择审批单后在此查看详情、历史、变更与文件。");
    assert.match(copy, /选择/);
  }
  assert.match(inspectorEmptyCopy("requirements"), /需求/);
  assert.match(inspectorEmptyCopy("jenkins"), /构建/);
});

test("requirements empty live state escapes XSS and does not invent a sample tree", async () => {
  const api = baseApi({
    inbox: [{ number: 7, title: '<img src=x onerror=alert(1)>', state: "open" }],
    plans: [],
  });
  const { app, root } = harness({ hash: "#requirements", api });
  await app.ready;
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.match(root.innerHTML, /需求收件箱/);
  assert.equal(root.innerHTML.includes("<img src=x onerror=alert(1)>"), false);
  assert.match(root.innerHTML, /&lt;img src=x onerror=alert\(1\)&gt;/);
  assert.match(root.innerHTML, /暂无计划树/);
  assert.doesNotMatch(root.innerHTML, /示例需求/);
  assert.match(root.innerHTML, /选择需求、计划节点或 Issue 草稿后/);
  app.dispose();
});

test("trace never draws fake waterfall bars and distinguishes unconfigured vs historical traces", async () => {
  assert.deepEqual(waterfallBars([]), []);
  const api = baseApi({
    tasks: [
      {
        task: { id: "t1", type: "lint-error", payload: {}, metadata: { createdAt: "2027-01-02T01:00:00.000Z" } },
        title: "历史任务",
        revision: 1,
        status: { status: "completed", progress: 100, message: "done" },
        execution: { phase: "done", cancelRequested: false },
        trace: [{ id: "tr1", title: "diagnose", status: "done" }],
      },
    ],
  });
  api.readExisting = async (name) => {
    if (name === "traceRead") return { items: [], cursor: 0, hasMore: false };
    throw Object.assign(new Error("missing"), { status: 422 });
  };
  const { app, root } = harness({ hash: "#trace", api });
  await app.ready;
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.match(root.innerHTML, /仅展示历史任务回传 Trace/);
  assert.doesNotMatch(root.innerHTML, /class="p3-bar"/);
  assert.match(root.innerHTML, /选择 Span 或历史任务 Trace 后/);
  app.dispose();
});

test("metrics AI zero baseline hides prototype cost and monitoring 409 offers refresh", async () => {
  const api = baseApi();
  api.mutateExisting = async (name, options) => {
    api.calls.push({ name, options });
    if (name === "monitoringUpdate") {
      const error = new Error("conflict");
      error.status = 409;
      throw error;
    }
    return { snapshot: snapshot() };
  };
  const { app, root } = harness({ hash: "#metrics", api });
  await app.ready;
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.match(root.innerHTML, /暂无模型调用遥测/);
  assert.match(root.innerHTML, /\$0\.00/);
  assert.doesNotMatch(root.innerHTML, /\$11\.37/);
  assert.doesNotMatch(root.innerHTML, /未必已连通/);
  assert.match(root.innerHTML, /未配置|待校验 \/ 尚未连通|已连通/);
  await root.fire("click", action("metrics-config-toggle"));
  await root.fire("submit", {
    id: "v20-monitoring-form",
    elements: {
      namedItem(name) {
        return {
          configRevision: { value: "2" },
          baseUrl: { value: "https://grafana.fixture.invalid" },
          dashboardUid: { value: "agent-hub" },
          dashboardSlug: { value: "agent-hub" },
          orgId: { value: "" },
          namespaceVariable: { value: "namespace" },
          datasourceVariable: { value: "datasource" },
          datasourceUid: { value: "fixture-source" },
          datasourceName: { value: "fixture" },
          namespaces: { value: "agent-hub" },
        }[name];
      },
    },
  });
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.match(root.innerHTML, /版本冲突/);
  assert.match(root.innerHTML, /一键刷新/);
  const sent = api.calls.find((call) => call.name === "monitoringUpdate");
  assert.equal(sent.options.body.expectedConfigRevision, 2);
  app.dispose();
});

test("healing silence and escalate require confirm and read-only disables writes", async () => {
  const api = baseApi({
    alerts: {
      configured: true,
      connection: "已接入告警源",
      items: [{ id: "a1", title: '<img src=x onerror=alert(1)>', source: "alerts", status: "firing", summary: "cpu" }],
    },
  });
  const { app, root } = harness({ hash: "#healing", api });
  await app.ready;
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.equal(root.innerHTML.includes("<img src=x onerror=alert(1)>"), false);
  await root.fire("click", action("alert-silence-ask", { id: "a1" }));
  assert.match(root.innerHTML, /确认静默该告警/);
  await root.fire("click", action("alert-confirm-ok"));
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(api.calls.some((call) => call.hub === "phase3Send" && call.args[0] === "/alerts/silences"), true);
  app.dispose();

  const readonly = baseApi({
    storage: { status: "read-only", message: "存储只读" },
    capabilities: { approve: false, updateMonitoring: false },
    alerts: {
      configured: true,
      items: [{ id: "a1", title: "cpu", source: "alerts", status: "firing" }],
    },
  });
  const locked = harness({ hash: "#healing", api: readonly });
  await locked.app.ready;
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.match(locked.root.innerHTML, /data-action="alert-ack"[^>]*disabled/);
  locked.app.dispose();
});

test("engine simulator fallback, 409 refresh, and no fake autoloop breaker", async () => {
  const api = baseApi({ rules: [] });
  const { app, root } = harness({ hash: "#engine", api });
  await app.ready;
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.match(root.innerHTML, /未命中任何规则（fallback 默认策略）|暂无路由规则/);
  assert.doesNotMatch(root.innerHTML, /autoloop 熔断/);
  assert.doesNotMatch(root.innerHTML, /审批。。/);
  assert.match(root.innerHTML, /class="p3-check"/);
  assert.match(root.innerHTML, /未接入真实/);
  await root.fire("submit", {
    id: "v20-rule-sim",
    elements: { namedItem: (name) => (name === "taskType" ? { value: "lint-error" } : null) },
  });
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.match(root.innerHTML, /未命中任何规则（fallback 默认策略）/);
  api.hub = async (method, ...args) => {
    api.calls.push({ hub: method, args });
    if (method === "phase3Send" && args[0] === "/trust-ladder") {
      const error = new Error("conflict");
      error.status = 409;
      throw error;
    }
    if (method === "phase3Get" && args[0].startsWith("/trust-ladder"))
      return { enabled: false, note: "未启用自动放行策略", configRevision: 0 };
    if (method === "phase3Get" && args[0].startsWith("/budget/policy"))
      return { configRevision: 0, note: "未接入真实用量指标" };
    if (method === "phase3Get" && args[0].startsWith("/engine/breakers"))
      return { configured: false, items: [], configRevision: 0 };
    if (method === "phase3Get") return {};
    return { message: "ok" };
  };
  await root.fire("submit", {
    id: "v20-trust-form",
    elements: {
      namedItem(name) {
        return { enabled: { checked: false }, configRevision: { value: "0" } }[name];
      },
    },
  });
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.match(root.innerHTML, /请刷新后重试/);
  assert.match(root.innerHTML, /一键刷新/);
  app.dispose();
});

test("jenkins import locks requestId against double submit and escapes logs", async () => {
  let writes = 0;
  let release;
  const pending = new Promise((resolve) => {
    release = resolve;
  });
  const api = baseApi({
    importCi: true,
    integrations: { jenkins: { configured: true, sourceId: "src-1", jobName: "hub" } },
  });
  api.readExisting = async (name) => {
    if (name === "jenkinsBuildsRead")
      return {
        items: [{ number: 9, result: "FAILURE", stages: [{ name: '<img src=x onerror=alert(1)>', status: "FAILED" }], log: "<script>alert(1)</script>" }],
      };
    throw Object.assign(new Error("missing"), { status: 422 });
  };
  api.mutateExisting = async (name, options) => {
    writes += 1;
    api.calls.push({ name, options });
    await pending;
    return { snapshot: snapshot() };
  };
  const { app, root } = harness({ hash: "#jenkins", api });
  await app.ready;
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.equal(root.innerHTML.includes("<script>alert(1)</script>"), false);
  assert.equal(root.innerHTML.includes("<img src=x onerror=alert(1)>"), false);
  const form = {
    id: "v20-jenkins-import",
    elements: {
      namedItem(name) {
        return { sourceId: { value: "src-1" }, buildNumber: { value: "9" } }[name];
      },
    },
  };
  const first = root.fire("submit", form);
  const second = root.fire("submit", form);
  await Promise.resolve();
  assert.equal(writes, 1);
  const requestId = api.calls.find((call) => call.name === "jenkinsImport").options.body.requestId;
  assert.equal(requestId.length > 8, true);
  release();
  await Promise.all([first, second]);
  app.dispose();
});

test("activity defaults to 15 rows, paginates, exports filters, and escapes audit text", async () => {
  const activity = Array.from({ length: 16 }, (_, index) => ({
    id: `act-${index}`,
    at: `2027-01-02T01:${String(index).padStart(2, "0")}:00.000Z`,
    action: "trigger",
    actor: "管理员",
    message: index === 0 ? '<img src=x onerror=alert(1)>' : `事件 ${index}`,
    level: "info",
  }));
  const model = activityMuseModel(snapshot({ activity }), { pageSize: 15, page: 1 });
  assert.equal(model.pageSize, 15);
  assert.equal(model.items.length, 15);
  assert.equal(model.pages, 2);
  assert.match(exportActivity(model.all, "csv"), /act-0/);
  const api = baseApi({ activity });
  const { app, root } = harness({ hash: "#activity", api });
  await app.ready;
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.match(root.innerHTML, /每页/);
  assert.match(root.innerHTML, /value="15" selected/);
  assert.equal(root.innerHTML.includes("<img src=x onerror=alert(1)>"), false);
  await root.fire("click", action("activity-export", { format: "json" }));
  assert.match(root.innerHTML, /data-activity-export/);
  assert.match(root.innerHTML, /选择活动或审计记录后/);
  app.dispose();
});
