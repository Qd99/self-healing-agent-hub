import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { mountMuse } from "../public/v20/app/muse-main.js";
import { parseMuseRoute, museHref } from "../public/v20/app/muse-routes.js";
import { inspectorEmptyCopy } from "../public/v20/domains/approvals/index.js";
import { renderTestsPage } from "../public/v20/domains/tests/index.js";
import { renderDeliveryConfirm, renderDeliveryPage } from "../public/v20/domains/delivery/index.js";
import { renderKnowledgeMusePage } from "../public/v20/domains/knowledge/index.js";
import { renderRadarPageMuse } from "../public/v20/domains/radar/index.js";
import { renderSafeMarkdown } from "../public/v20/shared/markdown.js";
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
      return selector === "[data-action]" ? this : selector === ".muse-modal" ? null : null;
    },
  };
}

function harness({ hash = "#tests", api, search = "" } = {}) {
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
  return {
    calls,
    read: async () =>
      snapshot({
        capabilities: {
          trigger: true,
          writable: overrides.writable ?? true,
          testingGovernanceRead: true,
          ...(overrides.capabilities || {}),
        },
        storage: overrides.storage || { status: "ready" },
      }),
    login: async () => snapshot(),
    logout: async () => {},
    clear() {},
    invalidateReads() {},
    mutateExisting: async () => ({ snapshot: snapshot() }),
    readExisting: async (name) => {
      calls.push({ read: name });
      if (overrides.readExisting) return overrides.readExisting(name);
      throw Object.assign(new Error("unconfigured"), { status: 422 });
    },
    superagent: async () => ({ rooms: [], agents: [], runtimes: [] }),
    hub: async (method, ...args) => {
      calls.push({ hub: method, args });
      if (overrides.hub) return overrides.hub(method, ...args);
      if (method === "phase3Get") {
        const path = args[0];
        if (path.startsWith("/evals"))
          return overrides.evals ?? { datasets: [], runs: [], empty: true, note: "尚未执行评测批次" };
        if (path.startsWith("/deploy/environments"))
          return (
            overrides.deploy ?? {
              configured: true,
              environments: [
                { id: "dev", version: null, frozen: false, health: "unknown", sync: "unknown" },
                { id: "sit", version: null, frozen: false, health: "unknown", sync: "unknown" },
                { id: "prod", version: null, frozen: false, health: "unknown", sync: "unknown" },
              ],
              releases: [],
            }
          );
        if (path.startsWith("/knowledge/docs"))
          return overrides.docs ?? { items: [], total: 0, empty: true, note: "暂无知识文档" };
        if (path.startsWith("/topology/services"))
          return overrides.topology ?? { nodes: [], edges: [], empty: true, note: "数据源未上报服务调用关系" };
      }
      if (method === "phase3Send") {
        if (overrides.phase3Send) return overrides.phase3Send(...args);
        return { requestId: args[2]?.requestId, ok: true };
      }
      if (method === "writeAdvanced") return { ok: true };
      throw Object.assign(new Error("missing"), { status: 422 });
    },
  };
}

test("phase 4 inspector empty copy is route-specific", () => {
  for (const page of ["tests", "delivery", "knowledge", "radar"]) {
    const copy = inspectorEmptyCopy(page);
    assert.notEqual(copy, "选择审批单后在此查看详情、历史、变更与文件。");
    assert.doesNotMatch(copy, /选择审批单/);
  }
  assert.match(inspectorEmptyCopy("tests"), /测试/);
  assert.match(inspectorEmptyCopy("delivery"), /发布/);
  assert.match(inspectorEmptyCopy("knowledge"), /知识/);
  assert.match(inspectorEmptyCopy("radar"), /雷达/);
});

test("tests unattended deep link is preserved and eval empty state is honest", async () => {
  const route = parseMuseRoute("#tests?record=unattended&page=2&batchId=batch-1&revision=3");
  assert.equal(route.page, "tests");
  assert.equal(route.record, "unattended");
  assert.equal(route.batchId, "batch-1");
  assert.equal(
    museHref({ page: "tests", record: "unattended", governancePage: 2, batchId: "batch-1", revision: 3 }),
    "#tests?record=unattended&page=2&batchId=batch-1&revision=3",
  );
  const api = baseApi();
  const { app, root } = harness({ hash: "#tests", api });
  await app.ready;
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.match(root.innerHTML, /尚未执行评测批次|AI 评测集|测试/);
  assert.doesNotMatch(root.innerHTML, /98%/);
  assert.doesNotMatch(root.innerHTML, /选择审批单/);
  app.dispose();
});

test("delivery write requires double confirmation for dev sit and prod", async () => {
  const sent = [];
  const api = baseApi({
    phase3Send: (...args) => {
      sent.push(args);
      return { ok: true, requestId: args[2]?.requestId };
    },
  });
  const { app, root } = harness({ hash: "#delivery", api });
  await app.ready;
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.match(root.innerHTML, /data-env="dev"/);
  assert.match(root.innerHTML, /data-env="sit"/);
  assert.match(root.innerHTML, /data-env="prod"/);
  await root.fire("click", action("delivery-ask", { env: "prod", op: "rollback" }));
  assert.match(root.innerHTML, /生产环境高风险确认/);
  assert.match(root.innerHTML, /目标环境/);
  assert.match(root.innerHTML, /prod/);
  assert.match(root.innerHTML, /回滚/);
  assert.equal(sent.length, 0);
  await root.fire("click", action("delivery-cancel"));
  assert.equal(sent.length, 0);
  await root.fire("click", action("delivery-ask", { env: "dev", op: "release" }));
  assert.match(root.innerHTML, /确认发布操作/);
  await root.fire("click", action("delivery-confirm"));
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(sent.length, 1);
  assert.equal(sent[0][2].environment, "dev");
  assert.ok(sent[0][2].requestId);
  app.dispose();
});

test("delivery writes stay disabled when snapshot is read-only", async () => {
  const api = baseApi({ writable: false, storage: { status: "read-only", message: "只读" } });
  const { app, root } = harness({ hash: "#delivery", api });
  await app.ready;
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.match(root.innerHTML, /disabled/);
  app.dispose();
});

test("knowledge and radar live empty states escape XSS and do not invent topology", () => {
  const snap = snapshot({ capabilities: { writable: true } });
  const knowledge = renderKnowledgeMusePage(
    snap,
    { docs: { items: [{ id: "1", title: '<img src=x onerror=alert(1)>', body: "<img src=x onerror=alert(1)>", source: "javascript:alert(1)" }] } },
    { selectedId: "1" },
  );
  assert.match(knowledge, /&lt;img src=x onerror=alert\(1\)&gt;/);
  assert.doesNotMatch(knowledge, /<img src=x onerror=alert\(1\)>/);
  const emptyKnowledge = renderKnowledgeMusePage(snap, { docs: { items: [] } }, {});
  assert.match(emptyKnowledge, /暂无知识文档/);
  const radar = renderRadarPageMuse(snap, { records: { state: "ready", value: { items: [] } }, topology: { empty: true, nodes: [], edges: [] } }, {});
  assert.match(radar, /数据源未上报服务调用关系/);
  assert.doesNotMatch(radar, /hub-api|demo-service/);
  const md = renderSafeMarkdown('<img src=x onerror=alert(1)> [x](javascript:alert(1))');
  assert.doesNotMatch(md, /<img /);
  assert.doesNotMatch(md, /javascript:/);
});

test("canonical index boots Muse live mode and legacy files are gone", async () => {
  const html = await readFile(new URL("../public/index.html", import.meta.url), "utf8");
  assert.match(html, /name="console-default-mode" content="live"/);
  assert.match(html, /v20\/app\/muse-main\.js/);
  assert.doesNotMatch(html, /src="\.\/app\.js"/);
  assert.doesNotMatch(html, /console-v20\.html/);
  const redirect = await readFile(new URL("../public/v20/index.html", import.meta.url), "utf8");
  assert.match(redirect, /location\.replace/);
  assert.match(redirect, /location\.hash/);
  assert.match(redirect, /location\.search/);
});

test("eval and delivery renderers never reuse approval inspector wording", () => {
  const html = renderTestsPage(snapshot(), { evals: { runs: [], empty: true } }, { tab: "eval" });
  assert.match(html, /尚未执行评测批次/);
  const confirm = renderDeliveryConfirm({ environment: "sit", action: "freeze", version: "1", impact: "sit freeze" }, false);
  assert.match(confirm, /目标环境/);
  assert.match(confirm, /sit/);
  const page = renderDeliveryPage(snapshot({ capabilities: { writable: true }, storage: { status: "ready" } }), {
    deploy: {
      configured: true,
      environments: [{ id: "prod", frozen: false, health: "Healthy", sync: "Synced" }],
      releases: [],
    },
  });
  assert.match(page, /生产高风险/);
});
