import assert from "node:assert/strict";
import test from "node:test";
import { setImmediate as nextTurn } from "node:timers/promises";
import { mountConsole } from "../apps/console/public/v20/app/main.js";
import { createV20Client } from "../apps/console/public/v20/api/client.js";
import { deferred, memoryStorage } from "../apps/console/test/helpers/snapshot.mjs";
import {
  bindingFor, buildPair, delivered, facts, generatedAt, observation, project, selection, sibling,
} from "./fixtures/delivery-b-evidence.mjs";
import { deliveryPath, openHub } from "./fixtures/delivery-b-http.mjs";

const snapshotPath = "/api/healing/snapshot";
const loginForm = 'id="v20-login-form"';
const projectShown = (html, p) => html.includes("<span>" + p.id + "</span>");

function events() {
  const callbacks = new Map();
  return {
    addEventListener(type, fn) { callbacks.set(type, fn); },
    removeEventListener(type) { callbacks.delete(type); },
    fire(type, target) { return callbacks.get(type)?.({ target, preventDefault() {} }); },
  };
}

// Real mount, client, session and in-process HTTP handler. Only the DOM and transport
// timing are synthetic. Observe completion of the read actually issued by hashchange.
async function mount(t, h, page) {
  let markup = "", detail, lastRead, intercept;
  const requests = [], shownProjects = new Set();
  const api = createV20Client({ fetch: async (path, init) => {
    assert.equal(init.method, "GET");
    requests.push(path);
    if (!([snapshotPath, deliveryPath].includes(path))) {
      // Settings also asks for two unrelated read-only panels. Keep both offline.
      assert.ok(["runnerRead", "feishuRead"].some((key) => existingOperations[key].path === path));
      return Response.json({ error: { code: "WORKBENCH_UNCONFIGURED", message: "fixture" } }, { status: 503 });
    }
    const read = () => h.get(path);
    const reply = intercept ? await intercept(path, read) : await read();
    return Response.json(reply.body, { status: reply.status, headers: reply.headers });
  } });
  const read = api.read;
  api.read = (options) => (lastRead = read(options));
  const root = {
    ...events(), ownerDocument: { activeElement: null, documentElement: { dataset: {} } },
    contains: (el) => !!detail && el === detail, querySelector: () => null,
    querySelectorAll: (s) => detail && s.includes("data-delivery-id") && (!s.includes("[open]") || detail.open) ? [detail] : [],
    get innerHTML() { return markup; },
    set innerHTML(value) {
      markup = value;
      for (const p of [project, sibling]) if (projectShown(value, p)) shownProjects.add(p.id);
      const row = /<details\b[^>]*data-delivery-id="([^"]+)"([^>]*)>/.exec(value);
      detail = row && { dataset: { deliveryId: row[1] }, open: /\bopen\b/.test(row[2]),
        matches: (s) => s === "details[data-delivery-id]" };
    },
  };
  const host = { ...events(), location: { hash: "#" + page }, localStorage: memoryStorage() };
  const NativeFormData = globalThis.FormData;
  t.mock.method(globalThis, "FormData", class extends NativeFormData {
    constructor(form) { super(); for (const [k, v] of Object.entries(form.fields)) this.append(k, v); }
  });
  const app = mountConsole({ root, host, detailDialog: { ...events(), open: false }, api, storage: memoryStorage() });
  t.after(() => app.dispose());
  await app.ready;
  assert.ok(projectShown(markup, project), "initial cookie restored the fixture project");
  return {
    root, requests, shownProjects, get detail() { return detail; },
    onRequest(fn) { intercept = fn; },
    click(action) {
      return root.fire("click", { closest: (s) => s === "[data-action]" ? { dataset: { action } } : null });
    },
    async go(page) {
      const before = lastRead;
      host.location.hash = "#" + page;
      host.fire("hashchange");
      assert.notEqual(lastRead, before, "route change must start a new view read");
      await lastRead.catch(() => {}); // The controller translates transport errors to UI states.
      await nextTurn();
    },
  };
}

import { existingOperations } from "../packages/contract/src/console-p1.mjs";

for (const reconfigure of [false, true]) {
  test("pending delivery then ordinary page " + (reconfigure ? "rejects a reconfigured project" : "retains the same project"), async (t) => {
    const h = await openHub(t, { tasks: [delivered(), delivered(2, sibling)] });
    const ui = await mount(t, h, "tasks");
    const entered = deferred(), release = deferred(), responses = [];
    ui.onRequest(async (path, read) => {
      if (path === deliveryPath) { entered.resolve(); await release.promise; }
      const r = await read();
      responses.push({ path, status: r.status, project: r.body.project?.id ?? null });
      return r;
    });
    const pending = ui.go("delivery");
    let beforeLateResponse;
    try {
      await entered.promise;
      if (reconfigure) await h.configureProject(sibling);
      await ui.go("tasks");
      beforeLateResponse = ui.root.innerHTML.includes(loginForm);
    } finally { release.resolve(); await pending; }
    assert.deepEqual(ui.requests, [snapshotPath, deliveryPath, snapshotPath]);
    t.diagnostic(JSON.stringify({ responses, beforeLateResponse, renderedProjects: [...ui.shownProjects] }));
    if (reconfigure) {
      assert.ok([401, 403, 409].includes(responses[1].status), "late dedicated read denied the original cookie");
      assert.deepEqual({ promptedBeforeLateReply: beforeLateResponse, promptedAfter: ui.root.innerHTML.includes(loginForm),
        everShowedForeignProject: ui.shownProjects.has(sibling.id) },
      { promptedBeforeLateReply: true, promptedAfter: true, everShowedForeignProject: false });
    } else {
      assert.deepEqual(responses.map((r) => r.status), [200, 200]);
      assert.ok(!beforeLateResponse && projectShown(ui.root.innerHTML, project));
    }
    assert.deepEqual(h.outbound, []);
  });
}

test("only refresh still revokes verified runtime after local filter and disclosure", async (t) => {
  const h = await openHub(t), entry = delivered(), pair = buildPair(bindingFor(entry));
  const good = observation(pair);
  h.input = { ...facts(pair), targets: [selection(pair)], observations: [good] };
  const ui = await mount(t, h, "delivery");
  assert.match(ui.root.innerHTML, /运行已核验/);
  h.input.observations = [{ ...good, ready: false, observedAt: generatedAt }, good];
  const received = deferred(), release = deferred();
  ui.onRequest(async (_path, read) => {
    const reply = await read(); received.resolve(reply); await release.promise; return reply;
  });
  const refresh = ui.click("refresh");
  try {
    const reply = await received.promise;
    assert.equal(reply.status, 200);
    const row = reply.body.tasks[0];
    assert.equal(row.task.id, entry.task.id);
    assert.equal(row.deliveryEvidence.environments[0].runtime.state, "unverified");
    await ui.root.fire("submit", { dataset: { local: "delivery" }, fields: { deliveryQuery: entry.title } });
    assert.equal(ui.detail.dataset.deliveryId, entry.task.id);
    ui.detail.open = true;
    await ui.root.fire("toggle", ui.detail);
    assert.deepEqual(ui.requests, [deliveryPath, deliveryPath]);
  } finally { release.resolve(); await refresh; }
  assert.deepEqual(ui.requests, [deliveryPath, deliveryPath]);
  assert.deepEqual({ oldSuccess: ui.root.innerHTML.includes("运行已核验"), showsUnverified: ui.root.innerHTML.includes("运行未核验"),
    row: ui.detail?.dataset.deliveryId, open: ui.detail?.open }, {
    oldSuccess: false, showsUnverified: true, row: entry.task.id, open: true,
  });
});

test("transient delivery read error preserves the authenticated session", async (t) => {
  const h = await openHub(t), ui = await mount(t, h, "tasks");
  ui.onRequest(async (path, read) => {
    if (path === deliveryPath) throw new TypeError("offline fixture interruption");
    return read();
  });
  await ui.go("delivery");
  assert.deepEqual(ui.requests, [snapshotPath, deliveryPath]);
  assert.equal((await h.get()).status, 200, "same cookie still authorizes delivery");
  assert.equal(ui.root.innerHTML.includes(loginForm), false, "transient read failure must not prompt login");
});

test("unsaved monitoring draft survives a same-project trip through delivery", async (t) => {
  const h = await openHub(t), ui = await mount(t, h, "settings");
  const form = { dataset: { command: "monitoringUpdate" }, fields: { baseUrl: "https://draft.invalid" } };
  assert.match(ui.root.innerHTML, /data-command="monitoringUpdate"/);
  await ui.root.fire("input", { closest: (s) => s === "form[data-command]" ? form : null });
  await ui.click("theme"); // Same-page redraw proves the input event populated the draft.
  const hasDraft = () => ui.root.innerHTML.includes('value="https://draft.invalid"');
  assert.equal(hasDraft(), true, "draft exists before navigation");
  await ui.go("delivery");
  assert.match(ui.root.innerHTML, /data-delivery-id=/);
  await ui.go("settings");
  assert.match(ui.root.innerHTML, /data-command="monitoringUpdate"/);
  assert.equal(hasDraft(), true, "same session, same project, unsaved field");
});
