import assert from "node:assert/strict";
import test from "node:test";
import { mountConsole } from "../apps/console/public/v20/app/main.js";
import { memoryStorage, snapshot } from "../apps/console/test/helpers/snapshot.mjs";
import { publicTask } from "../apps/healing-hub/src/console-domain.mjs";
import { createdAt, project, sibling, task } from "./fixtures/delivery-b-evidence.mjs";

function sessionSnapshot(batch, owner, actor) {
  // 21 matches keep page two observable even if an old query survives the switch.
  const tasks = Array.from({ length: 22 }, (_, i) => {
    const entry = task((batch === "morning" ? 100 : 200) + i, owner);
    entry.title = batch + (i ? " match " : " other ") + i;
    return publicTask(entry);
  });
  return snapshot({ project: owner, auth: { required: true, actor }, tasks,
    revision: batch === "morning" ? 1 : 2,
    activity: ["paper", "ink"].map((label) => ({
      at: createdAt, actor, action: "fixture", message: "event " + batch + " " + label,
    })),
  });
}

function events() {
  const listeners = new Map();
  return {
    addEventListener(name, fn) { listeners.set(name, fn); },
    removeEventListener(name) { listeners.delete(name); },
    fire(name, target) { return listeners.get(name)({ target, preventDefault() {} }); },
  };
}

async function mount(t, first) {
  let current = first;
  const root = { ...events(), ownerDocument: { activeElement: null, documentElement: { dataset: {} } },
    contains: () => false, querySelectorAll: () => [], innerHTML: "" };
  const host = { ...events(), location: { hash: "#audit" }, localStorage: memoryStorage() };
  const api = {
    read: async () => {
      if (!current) throw Object.assign(new Error("fixture session ended"), { code: "PROJECT_CHANGED" });
      return current;
    },
    readExisting: async () => null,
    logout: async () => { current = null; },
    login: async () => current,
    clear() {}, invalidateReads() {},
  };
  const NativeFormData = globalThis.FormData;
  globalThis.FormData = class extends NativeFormData {
    constructor(form) { super(); this.append("query", form.query); }
  };
  t.after(() => { globalThis.FormData = NativeFormData; });
  const app = mountConsole({ root, host, detailDialog: { ...events(), open: false }, api, storage: memoryStorage() });
  t.after(() => app.dispose());
  await app.ready;
  return {
    root,
    setSnapshot(next) { current = next; },
    go(page) { host.location.hash = "#" + page; host.fire("hashchange"); },
    click(selector, dataset) {
      return root.fire("click", { closest: (s) => s === selector ? { dataset } : null });
    },
    async login(next) {
      assert.match(root.innerHTML, /id="v20-login-form"/);
      current = next;
      await root.fire("submit", { id: "v20-login-form", elements: { namedItem: () => ({ value: "fixture" }) }, reset() {} });
    },
  };
}

function tasksShown(html) {
  return {
    query: /id="v20-task-query"[^>]*value="([^"]*)"/.exec(html)?.[1],
    page: /第 (\d+) \/ \d+ 页/.exec(html)?.[1],
    titles: [...html.matchAll(/<a class="v-task-name"[^>]*>([^<]+)<\/a>/g)].map((m) => m[1]),
  };
}
function auditShown(html) {
  return {
    query: /name="query" value="([^"]*)"/.exec(html)?.[1],
    messages: [...html.matchAll(/<td>(event [^<]+)<\/td>/g)].map((m) => m[1]),
  };
}

for (const transition of ["relogin", "operator change", "project change", "same identity refresh"]) {
  test("ordinary filters on " + transition, async (t) => {
    const first = sessionSnapshot("morning", project, "Fixture A");
    const next = sessionSnapshot("afternoon", transition === "project change" ? sibling : project,
      transition === "operator change" ? "Fixture B" : "Fixture A");
    const ui = await mount(t, first);
    await ui.root.fire("submit", { dataset: { local: "audit" }, query: "paper" });
    assert.deepEqual(auditShown(ui.root.innerHTML), { query: "paper", messages: ["event morning paper"] });
    ui.go("tasks");
    ui.root.fire("input", { id: "v20-task-query", value: "match" });
    await ui.click("[data-page]", { page: "2" });
    assert.deepEqual(tasksShown(ui.root.innerHTML), { query: "match", page: "2", titles: ["morning match 21"] });

    if (transition === "relogin") {
      await ui.click("[data-action]", { action: "logout" });
      await ui.login(next);
    } else if (transition === "project change") {
      ui.setSnapshot(null);
      await ui.click("[data-action]", { action: "refresh" });
      await ui.login(next);
    } else {
      ui.setSnapshot(next);
      await ui.click("[data-action]", { action: "refresh" });
    }
    const tasks = tasksShown(ui.root.innerHTML);
    ui.go("audit");
    if (transition === "same identity refresh") await ui.click("[data-action]", { action: "refresh" });
    const actual = { tasks, audit: auditShown(ui.root.innerHTML) };
    const expected = transition === "same identity refresh" ? {
      tasks: { query: "match", page: "2", titles: ["afternoon match 21"] },
      audit: { query: "paper", messages: ["event afternoon paper"] },
    } : {
      tasks: { query: "", page: "1", titles: next.tasks.slice(0, 20).map((row) => row.title) },
      audit: { query: "", messages: ["event afternoon paper", "event afternoon ink"] },
    };
    t.diagnostic(JSON.stringify({ expected, actual }));
    assert.deepEqual(actual, expected);
  });
}
